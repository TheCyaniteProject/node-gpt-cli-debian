/** @module test/repl-ask */
import assert from "node:assert/strict";
import test from "node:test";
import { askQuestion } from "../src/repl/ask.js";

test("approval questions reject and dismiss when aborted", async () => {
  let questionSignal;
  const fakeReadline = {
    question(query, options, callback) {
      questionSignal = options.signal;
      options.signal.addEventListener("abort", () => {}, { once: true });
    },
  };
  const controller = new AbortController();
  const pending = askQuestion(fakeReadline, "Approve? ", { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, (error) => error.name === "AbortError");
  assert.equal(questionSignal.aborted, true);
});

test("approval questions resolve normally", async () => {
  const fakeReadline = {
    question(query, options, callback) { callback("yes"); },
  };
  assert.equal(await askQuestion(fakeReadline, "Approve? "), "yes");
});
