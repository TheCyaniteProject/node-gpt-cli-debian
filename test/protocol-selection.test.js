/** @module test/protocol-selection */

import assert from "node:assert/strict";
import test from "node:test";
import { getModelCapabilities } from "../src/models/capabilities.js";
import { ProtocolSelectionError, selectProtocol } from "../src/protocols/select-protocol.js";

test("OpenAI defaults to Responses through an explicit capability record", () => {
  const capabilities = getModelCapabilities({ provider: "openai", model: "gpt-x" });
  assert.equal(selectProtocol(capabilities).protocol, "responses");
});

test("legacy completion models select Completions", () => {
  const capabilities = getModelCapabilities({ provider: "openai", model: "text-davinci-003" });
  assert.equal(selectProtocol(capabilities).protocol, "completions");
  assert.equal(capabilities.tools, false);
});

test("explicit unsupported protocols fail before a provider request", () => {
  const capabilities = getModelCapabilities({ provider: "openai", model: "text-davinci-003" });
  assert.throws(() => selectProtocol(capabilities, "responses"), ProtocolSelectionError);
});

