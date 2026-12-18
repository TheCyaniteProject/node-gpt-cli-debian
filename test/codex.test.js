import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createCodex } from "../src/providers/codex.js";
import { withCodex } from "../src/providers/codex-rpc.js";
import { createClientFactory } from "../src/providers/client-factory.js";
import { createConversationEngine } from "../src/conversation/engine.js";

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "amnestic-login-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const opened = [], calls = [], events = [], replies = [];
  const rpc = {
    account: { type: "chatgpt" },
    async call(method, params) {
      calls.push({ method, params });
      switch (method) {
        case "account/rateLimits/read": return { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300 } } };
        case "account/read": return { account: this.account };
        case "account/logout": this.account = null; return {};
        case "account/login/start": return {
          type: params.type, loginId: "id", authUrl: "https://auth.openai.com/oauth/authorize?test",
          verificationUrl: "https://auth.openai.com/codex/device", userCode: "TEST-CODE",
        };
        case "model/list": return { data: [{ model: "example" }] };
        case "thread/start": return { thread: { id: "thread" }, modelProvider: "openai" };
        case "thread/inject_items": return {};
        case "turn/start": return { turn: { id: "turn" } };
        default: assert.fail(method);
      }
    },
    reply(id, result) { replies.push({ id, result }); },
    async next() { assert.ok(events.length); return events.shift(); },
  };
  const create = () => createCodex({ home, connect: (_home, _signal, run) => run(rpc), browse: url => opened.push(url) });
  const completed = (success = true, loginId = "id") => events.push({
    method: "account/login/completed", params: { loginId, success },
  });
  return { home, create, rpc, completed, events, opened, calls, replies };
}

test("Code displays only the device challenge and persists login across runs", async t => {
  const f = fixture(t);
  const codex = f.create();
  assert.deepEqual(await codex.logins(), []);
  assert.equal(f.calls.length, 0);
  f.completed(false, "other");
  f.completed();
  let notice;
  await codex.login("Code", value => { notice = value; });
  assert.equal(f.calls[0].params.type, "chatgptDeviceCode");
  assert.match(notice, /https:\/\/auth.openai.com\/codex\/device/);
  assert.match(notice, /TEST-CODE/);
  assert.deepEqual(f.opened, []);
  assert.deepEqual(readdirSync(f.home), ["use-codex"]);
  const next = f.create();
  assert.deepEqual(await next.logins(), ["openai"]);
  assert.equal((await next.models.list()).data[0].id, "example");
  assert.equal((await next.rateLimits()).rateLimits.primary.usedPercent, 12);
  await next.logout();
  assert.deepEqual(await codex.logins(), []);
});

test("Browser login takes precedence over a cached API client until explicit logout", async t => {
  const f = fixture(t);
  const codex = f.create();
  const client = createClientFactory({ config: {}, codex, env: { OPENAI_API_KEY: "fake" }, OpenAIClass: class {} });
  const api = client("openai");
  f.completed();
  await codex.login("Browser", () => {});
  assert.equal(f.calls[0].params.type, "chatgpt");
  assert.deepEqual(f.opened, ["https://auth.openai.com/oauth/authorize?test"]);
  assert.equal(client("openai"), codex);
  f.rpc.account = null;
  assert.deepEqual(await codex.logins(), []);
  await assert.rejects(client("openai").models.list(), /login openai/);
  assert.equal(client("openai"), codex);
  await codex.logout();
  assert.equal(client("openai"), api);
});

test("failed login never changes billing mode", async t => {
  const f = fixture(t);
  f.completed(false);
  const codex = f.create();
  await assert.rejects(codex.login("Code", () => {}), /expired/);
  assert.equal(codex.active(), false);
});

test("Codex turns include history, enforce Amnestic approvals and stream through the engine", async t => {
  const f = fixture(t);
  const codex = f.create();
  const engine = createConversationEngine({ config: { protocol: "auto" }, getClient: () => codex });
  const event = (method, params, id) => f.events.push({ method, id, params: { threadId: "thread", ...params } });
  event("item/tool/call", { callId: "c1", tool: "amnestic_write", arguments: {} }, 4);
  event("item/agentMessage/delta", { delta: "Done" });
  event("turn/completed", { turn: { id: "turn", status: "completed" } });
  const emitted = [];
  const result = await engine.runWithTools({
    model: "oai:codex-default", messages: [{ role: "assistant", content: "prior" }, { role: "user", content: "new" }],
    toolDefinitions: [{ function: { name: "write", description: "write", parameters: {} } }],
    registry: { execute: () => assert.fail("Unauthorized tool") },
    authorize: async () => "deny", onEvent: value => emitted.push(value),
  });
  assert.equal(f.calls.find(c => c.method === "thread/start").params.model, null);
  assert.equal(f.calls.find(c => c.method === "thread/inject_items").params.items[0].content[0].text, "prior");
  assert.equal(f.calls.find(c => c.method === "turn/start").params.input[0].text, "new");
  assert.equal(f.replies[0].result.success, false);
  assert.equal(result.text, "Done");
  assert.equal(result.messages.at(-1).role, "tool");
  assert.ok(emitted.some(e => e.delta === "Done"));
});

test("stdio bridge isolates credentials, preserves early notifications and cancels the server", async t => {
  const f = fixture(t);
  const controller = new AbortController();
  const methods = [];
  function launch(command, args, { env }) {
    assert.equal(command, process.execPath);
    assert.ok(args[0].endsWith(join("@openai", "codex", "bin", "codex.js")));
    assert.deepEqual(args.slice(1, 4), ["app-server", "--listen", "stdio://"]);
    assert.equal(env.CODEX_HOME, f.home);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.CODEX_API_KEY, undefined);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), kill() { this.stdout.end(); },
    });
    child.stdin.on("data", data => {
      const { method, id } = JSON.parse(data);
      methods.push(method);
      if (method === "account/login/start") child.stdout.write('{"method":"early"}\n');
      if (id) child.stdout.write(JSON.stringify({ id, result: { loginId: "id" } }) + "\n");
    });
    return child;
  }
  await assert.rejects(withCodex(f.home, controller.signal, async rpc => {
    await rpc.call("account/login/start");
    assert.equal((await rpc.next()).method, "early");
    controller.abort();
    await rpc.next();
  }, launch), { name: "AbortError" });
  assert.ok(methods.includes("account/login/cancel"));
});

test("the private OAuth runtime works without a codex command on PATH", async t => {
  const { home } = fixture(t);
  const account = await withCodex(home, AbortSignal.timeout(15000),
    rpc => rpc.call("account/read", { refreshToken: false }),
    (command, args, options) => {
      // Use an empty search directory even when npm prepends node_modules/.bin.
      options.env.PATH = home;
      return spawn(command, args, options);
    });
  assert.equal(account.account, null);
});
