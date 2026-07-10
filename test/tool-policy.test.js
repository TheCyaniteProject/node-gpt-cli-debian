/** @module test/tool-policy */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaluatePermission, PolicyError, resolveWorkspacePath } from "../src/tools/policy.js";
import { ToolRegistry } from "../src/tools/registry.js";

test("workspace containment rejects traversal and symlink escapes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gpt-root-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "gpt-out-"));
  fs.symlinkSync(outside, path.join(root, "escape"));
  assert.throws(() => resolveWorkspacePath(path.join(root, "escape", "new.txt"), [root]), PolicyError);
  assert.equal(resolveWorkspacePath(path.join(root, "new.txt"), [root]), path.join(root, "new.txt"));
});

test("permission modes enforce risk boundaries", () => {
  assert.equal(evaluatePermission({ mode: "read-only", risk: "inspect" }), "allow");
  assert.equal(evaluatePermission({ mode: "read-only", risk: "workspace-write" }), "deny");
  assert.equal(evaluatePermission({ mode: "workspace-write", risk: "network" }), "ask");
});

test("tool registry validates and caps output", async () => {
  const registry = new ToolRegistry().register({ name: "sample", validate: (v) => v.ok, maxOutputBytes: 4, execute: () => "123456" });
  assert.match(await registry.execute("sample", { ok: true }), /truncated/);
  await assert.rejects(registry.execute("sample", {}), /Invalid arguments/);
});

test("tool registry enforces schemas and timeouts", async () => {
  const registry = new ToolRegistry().register({
    name: "bounded", timeoutMs: 5,
    inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" } } },
    execute: async (input, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  });
  await assert.rejects(registry.execute("bounded", {}), /missing path/);
  await assert.rejects(registry.execute("bounded", { path: "x" }), /timed out/);
});
