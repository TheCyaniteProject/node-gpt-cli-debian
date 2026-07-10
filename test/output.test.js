/** @module test/output */
import assert from "node:assert/strict";
import test from "node:test";
import { createOutputWriter, resolveOutputMode } from "../src/cli/output.js";
import { exitCodeForError, EXIT_CODES } from "../src/cli/exit-codes.js";

function capture() {
  let value = "";
  return { stream: { write(chunk) { value += chunk; } }, value: () => value };
}

test("output modes are exclusive and JSON is stable", () => {
  assert.throws(() => resolveOutputMode({ raw: true, json: true }), /only one/);
  const output = capture();
  createOutputWriter({ mode: "json", stdout: output.stream }).result({ text: "hello", usage: { total: 1 } });
  assert.deepEqual(JSON.parse(output.value()), { text: "hello", usage: { total: 1 } });
});

test("JSONL renders normalized events one per line", () => {
  const output = capture();
  const writer = createOutputWriter({ mode: "jsonl", stdout: output.stream });
  writer.event({ type: "text-delta", delta: "x" });
  writer.event({ type: "response-complete", text: "x" });
  assert.equal(output.value().trim().split("\n").length, 2);
});

test("normalized errors map to stable exit codes", () => {
  assert.equal(exitCodeForError({ category: "invalid-credentials" }), EXIT_CODES.authentication);
  assert.equal(exitCodeForError({ category: "quota-or-billing" }), EXIT_CODES.quota);
  assert.equal(exitCodeForError({ category: "cancellation" }), 130);
});
