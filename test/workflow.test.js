import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { attachFiles, createUndo, fuzzyFiles, updateCheckout } from "../src/repl/workspace.js";
import { contextStats, emptyUsage, recordUsage, usageReport } from "../src/conversation/metrics.js";

function workspace(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "amnestic-workflow-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("attachments match fuzzy paths, preserve spaces, and stay in the workspace", t => {
  const dir = workspace(t);
  fs.writeFileSync(join(dir, "my test.js"), "example");
  assert.deepEqual(fuzzyFiles(["other", "my test.js"], "mtj"), ['@"my test.js"']);
  assert.match(attachFiles('read @"my test.js"', dir), /File my test.js\nexample/);
  assert.throws(() => attachFiles("read @..", dir), /outside/);
});

test("undo groups multiple edits and refuses to overwrite intervening changes", t => {
  const dir = workspace(t);
  const a = join(dir, "existing"), b = join(dir, "created");
  fs.writeFileSync(a, "original");
  const undo = createUndo(dir);
  undo.begin();
  undo.write(a, "first");
  undo.write(a, "second");
  undo.write(b, "new");
  fs.writeFileSync(b, "external");
  assert.throws(() => undo.undo(), /changed/);
  assert.equal(fs.readFileSync(a, "utf8"), "second");
  fs.writeFileSync(b, "new");
  undo.undo();
  assert.equal(fs.readFileSync(a, "utf8"), "original");
  assert.equal(fs.existsSync(b), false);
});

test("context distinguishes a known model window and usage handles multiple protocols", () => {
  const stats = emptyUsage();
  recordUsage(stats, { usage: { input_tokens: 3, output_tokens: 2 } });
  recordUsage(stats, { usage: { prompt_tokens: 10, completion_tokens: 4, cost: 0.001 } });
  recordUsage(stats, { usage: { inputTokens: 2, outputTokens: 1 } });
  assert.match(usageReport(stats), /15 input · 7 output · 22 total/);
  assert.match(usageReport(stats), /0.001000 \(partial\)/);
  const info = contextStats([{ role: "user", content: "hello" }], { history: {} }, 100);
  assert.equal(info.estimatedTokens + info.remaining, 100);
});

async function interactive(t, dir, inputs) {
  const mock = `
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'alpha', context_length: 4096 }, { id: 'beta' }] });
      const body = JSON.parse(init.body);
      const last = body.messages.at(-1);
      if (body.model === "broken") return Response.json({error:{message:"gone"}}, {status:404});
      const message = {content: body.model + "/" + body.reasoning_effort + "/" + last.content.slice(-24)};
      if (last.content === 'write') {
        message.tool_calls = [{id:"write",type:"function",function:{name:"write_file",arguments:JSON.stringify({filePath:"edited.txt",content:"changed"})}}];
      }
      if (last.content.startsWith("Summarize")) message.content = "summary";
      if (last.content.startsWith("Review this Git diff")) message.content = body.tools ? "tools on" : "reviewed";
      return Response.json({choices:[{message}],usage:{prompt_tokens:10,completion_tokens:2,cost:0.005}});
    };
  `;
  const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(mock),
    fileURLToPath(new URL("../amnestic-cli.js", import.meta.url)), "-I", "--no-stream", "-m", "lms:local"], {
    cwd: dir, env: { ...process.env, XDG_CONFIG_HOME: dir, AMNESTIC_PROTOCOL: "auto", AMNESTIC_DEFAULT_PROVIDER: "lmstudio" },
  });
  t.after(() => child.kill());
  let stdout = "", stderr = "", pending = "";
  child.stdout.on("data", data => {
    stdout += data;
    pending += data;
    if (/(?:› |\[y\/n\]: )$/.test(pending)) {
      pending = "";
      if (inputs.length) child.stdin.write(inputs.shift() + "\n");
      else child.stdin.end();
    }
  });
  child.stderr.on("data", data => stderr += data);
  const [code] = await once(child, "close");
  assert.equal(code, 0, stderr);
  assert.deepEqual(inputs, [], stdout);
  assert.equal(stderr, "");
  return stdout;
}

test("model selection, usage, compaction, exports and session navigation", { timeout: 15000 }, async t => {
  const dir = workspace(t);
  fs.writeFileSync(join(dir, "note.txt"), "hello world");
  const output = await interactive(t, dir, [
    "/init", "/version", "/models lms", "lms:alpha", "/model alias work lms:alpha", "/model work",
    "/model reasoning high", "/config history.maxTurns 7", "explain @note.txt",
    "/context", "/usage", "/save one", "/fork two", "/rename three", "/compact",
    "/export copy.json", "/export copy.md", "/resume one", "/status", "/exit",
  ]);
  assert.match(output, /alpha\/high/);
  assert.match(output, /remaining of 4096/);
  assert.match(output, /10 input · 2 output/);
  assert.match(output, /session\s+one.gptp/);
  const read = name => fs.readFileSync(join(dir, name), "utf8");
  const config = JSON.parse(read("amnestic/config.json"));
  assert.equal(config.history.maxTurns, 7);
  assert.equal(config.models.work, "lms:alpha");
  assert.ok(!fs.existsSync(join(dir, "two.gptp")));
  assert.match(read("one.gptp"), /hello world/);
  assert.match(read("copy.md"), /hello world/);
  assert.match(read("AGENTS.md"), /Verification/);
  const exported = JSON.parse(read("copy.json"));
  assert.equal(exported.archive.length, 1);
  assert.equal(exported.metadata.forkedFrom, "one.gptp");
  assert.match(exported.messages[0].content, /summary/);
});

test("plan mode denies writes, regular edits can be undone and fallback asks before retrying", { timeout: 15000 }, async t => {
  const dir = workspace(t);
  const output = await interactive(t, dir, [
    "/plan", "/config history.maxTurns 6", "write", "/plan off", "/permissions ask", "write", "y", "/undo", "y",
    "/model fallback lms:backup", "/model lms:broken", "retry this", "y", "/status", "/exit",
  ]);
  assert.match(output, /permission denied/);
  assert.match(output, /Restored 1 file/);
  assert.equal(fs.existsSync(join(dir, "edited.txt")), false);
  assert.match(output, /backup\/undefined/);
  assert.match(output, /model\s+lms:broken/);
});

test("review reads the tracked diff without exposing tools, updater rejects dirty trees", { timeout: 15000 }, async t => {
  const dir = workspace(t);
  const git = (...args) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  fs.writeFileSync(join(dir, "file"), "old");
  git("add", "file");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "baseline");
  fs.writeFileSync(join(dir, "file"), "new");
  await assert.rejects(updateCheckout(dir, () => true), /local changes/);
  const output = await interactive(t, dir, ["/review", "!echo local-output", "/exit"]);
  assert.match(output, /reviewed/);
  assert.match(output, /local-output/);
});

test("/cd updates the workspace, preserves session paths and supports going back", { timeout: 15000 }, async t => {
  const dir = workspace(t);
  const child = join(dir, "sub folder");
  fs.mkdirSync(child);
  fs.writeFileSync(join(child, "note.txt"), "new workspace");
  const output = await interactive(t, dir, [
    "/save original", "/cd sub folder", "/cd", "!pwd", "read @note.txt",
    "/permissions ask", "write", "y", "/cd -", "/init", "/exit",
  ]);
  assert.ok(output.includes("Working directory: " + child));
  assert.ok(output.includes("Working directory: " + dir + "\n"));
  assert.ok(fs.readFileSync(join(dir, "original.gptp"), "utf8").includes("new workspace"));
  assert.equal(fs.existsSync(join(child, "original.gptp")), false);
  assert.equal(fs.readFileSync(join(child, "edited.txt"), "utf8"), "changed");
  assert.ok(fs.existsSync(join(dir, "AGENTS.md")));
});
