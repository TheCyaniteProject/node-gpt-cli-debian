/** @module test/client-factory */

import assert from "node:assert/strict";
import test from "node:test";
import { createClientFactory } from "../src/providers/client-factory.js";

test("clients are lazy and LM Studio does not reuse an OpenAI credential", () => {
  const constructed = [];
  class FakeOpenAI {
    constructor(options) { constructed.push(options); }
  }
  const getClient = createClientFactory({
    config: { providers: { lmstudio: { baseUrl: "http://localhost:1234/v1" } } },
    env: { OPENAI_API_KEY: "must-not-leak" },
    OpenAIClass: FakeOpenAI,
  });
  assert.equal(constructed.length, 0);
  getClient("lmstudio");
  assert.equal(constructed.length, 1);
  assert.equal(constructed[0].apiKey, "lm-studio");
  assert.equal(JSON.stringify(constructed[0]).includes("must-not-leak"), false);
});

test("LM Studio sends Authorization only when given its own token", async () => {
  for (const token of [undefined, "local-token"]) {
    const getClient = createClientFactory({
      config: { providers: { lmstudio: { baseUrl: "http://localhost:1234/v1" } } },
      env: { LM_STUDIO_API_KEY: token },
    });
    const client = getClient("lmstudio");
    const { req } = await client.buildRequest({ method: "get", path: "/models" });
    assert.equal(new Headers(req.headers).get("Authorization"), token ? `Bearer ${token}` : null);
  }
});

