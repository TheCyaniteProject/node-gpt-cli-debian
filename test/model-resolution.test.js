/** @module test/model-resolution */

import assert from "node:assert/strict";
import test from "node:test";
import { ModelResolutionError, resolveModel } from "../src/models/resolve-model.js";

test("provider aliases resolve to canonical identities", () => {
  assert.deepEqual(resolveModel("oai:gpt-x"), {
    requested: "oai:gpt-x", provider: "openai", model: "gpt-x", qualifiedModel: "oai:gpt-x",
  });
  assert.equal(resolveModel("lmstudio:qwen").qualifiedModel, "lms:qwen");
});

test("unprefixed models use only the configured default provider", () => {
  const target = resolveModel("qwen", { defaultProvider: "lmstudio" });
  assert.equal(target.provider, "lmstudio");
  assert.equal(target.model, "qwen");
});

test("explicit prefixes override the default without provider failover", () => {
  assert.equal(resolveModel("oai:gpt-x", { defaultProvider: "lmstudio" }).provider, "openai");
  assert.equal(resolveModel("lms:qwen", { defaultProvider: "openai" }).provider, "lmstudio");
});

test("unknown prefixes and alias cycles are actionable errors", () => {
  assert.throws(() => resolveModel("other:model"), /Unknown provider prefix/);
  assert.throws(
    () => resolveModel("fast", { aliases: { fast: "quick", quick: "fast" } }),
    ModelResolutionError,
  );
});

