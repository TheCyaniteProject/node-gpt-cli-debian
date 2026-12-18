import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createChatEngine } from "../src/conversation/engine.js";
import { DEFAULT_CONFIG } from "../src/config/config.js";

function session(respond, hooks = {}) {
  const create = async payload => ({ choices: [{ message: respond(payload) }] });
  return createChatEngine({
    config: structuredClone(DEFAULT_CONFIG),
    getClient: () => ({ chat: { completions: { create } } }),
    options: { model: "lms:local", stream: false, role: "Be concise" },
    ...hooks,
  });
}

test("chat clients can edit, save and resume independently of terminal state", async t => {
  const dir = mkdtempSync(join(tmpdir(), "amnestic-engine-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events = [];
  const chat = session(({ messages }) => ({ content: messages.at(-1).content }), {
    onEvent: event => events.push(event.type),
  });
  const other = session(() => ({ content: "ok" }));
  const file = join(dir, "chat.gptp");
  await chat.saveSession(file);
  await chat.send("first");
  await chat.send("edited", { retry: true });
  await chat.manageTodo({ action: "create", title: "test" });
  assert.ok(events.includes("text-delta"));
  assert.ok(chat.context("draft").estimatedTokens > 0);
  assert.equal(other.state.totals.requests, 0);
  assert.equal(other.state.todoList.length, 0);
  other.loadSession(file);
  assert.deepEqual(other.state.chatHistory.map(m => m.content), ["Be concise", "edited", "edited"]);
  assert.equal(other.state.totals.requests, 2);
  assert.equal(other.state.todoList[0].title, "test");
  other.reset();
  assert.equal(other.state.sessionFile, undefined);
  assert.equal(chat.state.chatHistory.length, 3);
});

test("tool approval defaults to denial and supports an explicit GUI decision", async () => {
  for (const approved of [false, true]) {
    const events = [];
    const chat = session(({ messages }) => {
      const last = messages.at(-1);
      if (last.role === "tool") return { content: last.content };
      return { tool_calls: [{ id: "read", type: "function", function: {
        name: "read_file", arguments: JSON.stringify({ filePath: "package.json" }),
      } }] };
    }, approved ? { confirm: async ({ message }) => message.includes("package.json") } : {});
    const result = await chat.send("read", { onEvent: event => events.push(event.type) });
    assert.equal(result.text.includes("amnestic-cli"), approved);
    assert.ok(events.includes("tool-result"));
    assert.equal(chat.state.chatHistory.filter(m => m.role === "tool").length, 1);
    assert.equal(chat.approvals.files.read.size, Number(approved));
    chat.setPlan(true);
    assert.equal(chat.approvals.files, undefined);
    assert.equal(chat.setPlan(false), "ask");
  }
});

test("one-shot and review calls omit tools and aborted turns do not add prompts", async () => {
  const chat = session(({ tools }) => ({ content: tools ? "tools" : "plain" }));
  await assert.rejects(chat.send("stop", { signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(chat.state.chatHistory.length, 1);
  assert.equal((await chat.send("once", { oneShot: true })).text, "plain");
  assert.equal((await chat.send("review", { review: true })).text, "plain");
  assert.equal((await chat.send("normal")).text, "tools");
});
