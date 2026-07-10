/** @module test/adapters */

import assert from "node:assert/strict";
import test from "node:test";
import { protocolAdapters, serializeCompletionTranscript } from "../src/protocols/adapters.js";

const messages = [
  { role: "system", content: "Be concise." },
  { role: "user", content: "Hello" },
];

test("legacy transcript serialization is deterministic", () => {
  assert.equal(serializeCompletionTranscript(messages), "System: Be concise.\n\nUser: Hello\n\nAssistant:");
});

test("Responses adapter sends structured input and normalizes streaming deltas", async () => {
  let payload;
  const client = {
    responses: {
      async create(value) {
        payload = value;
        return (async function* events() {
          yield { type: "response.output_text.delta", delta: "Hel" };
          yield { type: "response.output_text.delta", delta: "lo" };
          yield { type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 2 } } };
        }());
      },
    },
  };
  const events = [];
  const result = await protocolAdapters.responses.execute({
    client, model: "gpt-x", messages, options: {}, stream: true, emit: (event) => events.push(event),
  });
  assert.deepEqual(payload.input, messages);
  assert.equal(payload.stream, true);
  assert.equal(result.text, "Hello");
  assert.equal(result.requestId, "resp_1");
  assert.deepEqual(events.map((event) => event.delta), ["Hel", "lo"]);
});

test("Chat Completions adapter preserves tool metadata", async () => {
  let payload;
  const client = {
    chat: { completions: { async create(value) {
      payload = value;
      return { choices: [{ message: { content: "done" }, finish_reason: "stop" }], usage: { total_tokens: 3 } };
    } } },
  };
  const toolMessages = [
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function" }] },
    { role: "tool", content: "ok", tool_call_id: "call_1" },
  ];
  const result = await protocolAdapters["chat-completions"].execute({
    client, model: "gpt-x", messages: toolMessages, options: {}, stream: false, emit() {},
  });
  assert.deepEqual(payload.messages, toolMessages);
  assert.equal(result.text, "done");
});

test("adapters normalize provider tool calls", async () => {
  const events = [];
  const client = {
    chat: { completions: { async create() {
      return { choices: [{ message: { content: "", tool_calls: [{
        id: "call_1", function: { name: "read_file", arguments: "{\"path\":\"a\"}" },
      }] }, finish_reason: "tool_calls" }] };
    } } },
  };
  const result = await protocolAdapters["chat-completions"].execute({
    client, model: "gpt-x", messages, options: {}, stream: false, emit: (event) => events.push(event),
  });
  assert.deepEqual(result.toolCalls, [{ id: "call_1", name: "read_file", arguments: "{\"path\":\"a\"}" }]);
  assert.equal(events[0].type, "tool-call");
});
