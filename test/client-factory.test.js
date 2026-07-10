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

