import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDisplay } from "../src/repl/display.js";
import { resolveModel } from "../src/models/resolve-model.js";
import { createClientFactory } from "../src/providers/client-factory.js";

test("OpenRouter keeps vendor and variant, never borrowing OpenAI credentials", () => {
  assert.equal(resolveModel("openrouter:vendor/model:free").qualifiedModel, "opr:vendor/model:free");
  const client = createClientFactory({ config: {}, env: { OPENAI_API_KEY: "other" } });
  assert.throws(() => client("openrouter"), /OPENROUTER_API_KEY/);
});

test("status respects terminal width and NO_COLOR", () => {
  const ui = createDisplay({ columns: 42, isTTY: true }, { NO_COLOR: "" });
  const card = ui.card({ model: "opr:\x1b[31m" + "a".repeat(60) });
  assert.match(card, /Amnestic CLI/);
  assert.doesNotMatch(card, /\x1b/);
  assert.ok(card.split("\n").every(line => line.length === 42));
});

test("exec routes piped prompts to each provider with isolated authentication", async t => {
  const dir = mkdtempSync(join(tmpdir(), "amnestic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Exercise the real SDK request builder without requiring network or local sockets.
  const mock = `
    globalThis.fetch = async (url, init) => {
      const headers = new Headers(init.headers);
      console.error(JSON.stringify([new URL(url).pathname, headers.get("authorization"), JSON.parse(init.body)]));
      return Response.json({ object: "response", choices: [{ message: { content: "ok" } }],
        output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
    };
  `;
  const url = "https://mock.invalid";
  for (const [model, endpoint, auth] of [
    ["opr:vendor/instruct:free", "/router/chat/completions", "Bearer router"],
    ["lms:local", "/local/chat/completions", null],
    ["oai:example", "/openai/responses", "Bearer remote"],
  ]) {
    const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(mock),
      fileURLToPath(new URL("../amnestic-cli.js", import.meta.url)),
      "exec", "--json", "-m", model], {
      cwd: dir, env: { XDG_CONFIG_HOME: dir, OPENAI_API_KEY: "remote", OPENROUTER_API_KEY: "router",
        OPENAI_BASE_URL: url + "/openai", OPENROUTER_BASE_URL: url + "/router", LM_STUDIO_BASE_URL: url + "/local" },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", data => stdout += data);
    child.stderr.on("data", data => stderr += data);
    child.stdin.end("hello");
    const [code] = await once(child, "close");
    assert.equal(code, 0, stderr + stdout);
    assert.equal(JSON.parse(stdout).text, "ok");
    const [path, token, body] = JSON.parse(stderr);
    assert.equal(path, endpoint);
    assert.equal(token, auth);
    assert.equal(body.model, model.slice(4));
    assert.match(JSON.stringify(body.messages || body.input), /hello/);
  }
});

test("interactive streaming prints once, switches models and detaches saved history", { timeout: 10000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "amnestic-repl-"));
  const mock = `
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      if (!body.stream || !body.tools.length) throw Error("Expected a streaming tool request");
      const data = ["first", " reply"].map(content =>
        "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\\n\\n").join("");
      return new Response(data + "data: [DONE]\\n\\n", { headers: { "content-type": "text/event-stream" } });
    };
  `;
  const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(mock),
    fileURLToPath(new URL("../amnestic-cli.js", import.meta.url)),
    "-I", "-s", "sample", "-m", "opr:vendor/model", "hello"], {
    cwd: dir, env: { XDG_CONFIG_HOME: dir, OPENROUTER_API_KEY: "mock" },
  });
  t.after(() => {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  const commands = ["/model lms:local", "/model default opr:vendor/model:free",
    "/model default bad:model", "/model default", "/status", "/new", "/exit"];
  let stdout = "", stderr = "";
  child.stdout.on("data", data => {
    stdout += data;
    if (stdout.endsWith("› ")) child.stdin.write(commands.shift() + "\n");
  });
  child.stderr.on("data", data => stderr += data);
  const [code] = await once(child, "close");
  assert.equal(code, 0, stderr);
  assert.equal(stdout.split("first reply").length, 2, stderr + stdout);
  assert.match(stdout, /Model switched to lms:local/);
  assert.match(stdout, /Default model set to opr:vendor\/model:free/);
  assert.match(stdout, /model\s+lms:local/);
  assert.match(stderr, /Unknown provider prefix/);
  assert.match(stderr, /Usage: \/model default <id>/);
  const config = JSON.parse(readFileSync(join(dir, "amnestic", "config.json"), "utf8"));
  assert.equal(config.defaultModel, "opr:vendor/model:free");
  assert.match(stdout, /session\s+unsaved/);
  const saved = JSON.parse(readFileSync(join(dir, "sample.gptp"), "utf8"));
  assert.equal(saved.metadata.model, "lms:local");
  assert.equal(saved.messages.at(-1).content, "first reply");
});

test("legacy gpt.js forwards subcommands and options to Amnestic", async () => {
  const child = spawn(process.execPath, [
    fileURLToPath(new URL("../gpt.js", import.meta.url)),
    "inspect-request", "--model", "opr:vendor/model:free",
  ]);
  let output = "";
  child.stdout.on("data", data => output += data);
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  assert.equal(JSON.parse(output).qualifiedModel, "opr:vendor/model:free");
});
