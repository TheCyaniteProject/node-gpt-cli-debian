/** @module test/history */

import assert from "node:assert/strict";
import test from "node:test";
import { selectHistory } from "../src/conversation/history.js";

const conversation = [
  { role: "system", content: "instructions" },
  { role: "user", content: "first" },
  { role: "assistant", content: null, tool_calls: [{ id: "1" }] },
  { role: "tool", content: "tool result", tool_call_id: "1" },
  { role: "assistant", content: "first answer" },
  { role: "user", content: "second" },
  { role: "assistant", content: "second answer" },
  { role: "user", content: "current" },
];

test("zero prior turns retains instructions and current request", () => {
  assert.deepEqual(
    selectHistory(conversation, { maxTurns: 0, maxTokens: -1 }).messages,
    [conversation[0], conversation.at(-1)],
  );
});

test("turn limits preserve complete assistant/tool groups", () => {
  const selected = selectHistory(conversation, { maxTurns: 2, maxTokens: -1 });
  assert.deepEqual(selected.messages, conversation);
  const oneTurn = selectHistory(conversation, { maxTurns: 1, maxTokens: -1 });
  assert.deepEqual(oneTurn.messages, [conversation[0], conversation[5], conversation[6], conversation[7]]);
  assert.equal(oneTurn.omittedTurns, 1);
});

test("token limit never splits an oversized prior turn", () => {
  const selected = selectHistory(conversation, { maxTurns: -1, maxTokens: 1 });
  assert.deepEqual(selected.messages, [conversation[0], conversation.at(-1)]);
  assert.equal(selected.omittedTurns, 2);
});

