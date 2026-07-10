/** @module test/session-store */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionError, migrateSession, readSession, writeSession } from "../src/sessions/session-store.js";

test("legacy arrays and objects migrate without losing messages", () => {
  const messages = [{ role: "user", content: "hello" }];
  assert.deepEqual(migrateSession(messages).messages, messages);
  assert.deepEqual(migrateSession({ chatHistory: messages, todoList: ["x"] }).todo, ["x"]);
});

test("session writes are atomic and readable", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gpt-session-"));
  const filePath = path.join(root, "test.gptp");
  writeSession(filePath, { version: 1, messages: [{ role: "user", content: "hello" }], todo: [], settings: {}, metadata: {} });
  assert.equal(readSession(filePath).messages[0].content, "hello");
  assert.deepEqual(fs.readdirSync(root), ["test.gptp"]);
});

test("corrupt sessions produce actionable errors", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gpt-session-bad-"));
  const filePath = path.join(root, "bad.gptp");
  fs.writeFileSync(filePath, "not-json");
  assert.throws(() => readSession(filePath), SessionError);
});

