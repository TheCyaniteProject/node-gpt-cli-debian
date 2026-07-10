/** @module test/config */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigError, loadConfig, validateConfig, writeUserConfig } from "../src/config/config.js";

test("configuration precedence is environment over project over user", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gpt-config-"));
  const userPath = path.join(root, "user.json");
  const projectPath = path.join(root, "project.json");
  fs.writeFileSync(userPath, JSON.stringify({ defaultModel: "user-model", defaultProvider: "openai" }));
  fs.writeFileSync(projectPath, JSON.stringify({ defaultModel: "project-model" }));
  const config = loadConfig({
    userPath,
    projectPath,
    env: { GPT_DEFAULT_MODEL: "environment-model", GPT_DEFAULT_PROVIDER: "lmstudio" },
  });
  assert.equal(config.defaultModel, "environment-model");
  assert.equal(config.defaultProvider, "lmstudio");
});

test("history limits reject values below unlimited sentinel", () => {
  assert.throws(() => validateConfig({ history: { maxTurns: -2 } }), ConfigError);
});

test("configuration writes are atomic and versioned", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gpt-config-write-"));
  const filePath = path.join(root, "config.json");
  writeUserConfig({ defaultModel: "oai:test-model" }, { filePath });
  const stored = JSON.parse(fs.readFileSync(filePath, "utf8"));
  assert.equal(stored.version, 1);
  assert.equal(stored.defaultModel, "oai:test-model");
  assert.deepEqual(fs.readdirSync(root), ["config.json"]);
});

