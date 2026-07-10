/** @module test/conversation-engine */

import assert from "node:assert/strict";
import test from "node:test";
import { createConversationEngine } from "../src/conversation/engine.js";

const config = { defaultProvider: "openai", protocol: "auto", models: {} };

test("conversation engine emits normalized lifecycle events", async () => {
  const events = [];
  const engine = createConversationEngine({
    config,
    getClient(provider) { return { provider }; },
    capabilityResolver() {
      return { protocols: ["responses"], preferredProtocol: "responses", streaming: true, source: "test" };
    },
    adapters: {
      responses: {
        async execute({ emit, model, client }) {
          assert.equal(model, "gpt-x");
          assert.equal(client.provider, "openai");
          emit({ type: "text-delta", delta: "answer" });
          return { text: "answer", usage: { total: 1 } };
        },
      },
    },
  });
  const result = await engine.run({
    model: "oai:gpt-x", messages: [{ role: "user", content: "question" }], onEvent: (event) => events.push(event),
  });
  assert.equal(result.text, "answer");
  assert.deepEqual(events.map((event) => event.type), ["request-start", "text-delta", "response-complete"]);
  assert.equal(events[0].protocol, "responses");
});

test("conversation engine normalizes provider errors with context", async () => {
  const engine = createConversationEngine({
    config,
    getClient() { return {}; },
    capabilityResolver() {
      return { protocols: ["responses"], preferredProtocol: "responses", streaming: true, source: "test" };
    },
    adapters: { responses: { async execute() {
      throw Object.assign(new Error("missing"), { status: 404, code: "model_not_found" });
    } } },
  });
  await assert.rejects(
    engine.run({ model: "gpt-missing", messages: [] }),
    (error) => error.category === "model-unavailable" && error.provider === "openai" && error.retryable === false,
  );
});

test("shared tool loop executes canonical calls and returns results to the model", async () => {
  let requests = 0;
  const seenMessages = [];
  const engine = createConversationEngine({
    config,
    getClient() { return {}; },
    capabilityResolver() {
      return { protocols: ["responses"], preferredProtocol: "responses", streaming: true, source: "test" };
    },
    adapters: { responses: { async execute({ messages }) {
      requests += 1;
      seenMessages.push(messages);
      if (requests === 1) return {
        text: "", toolCalls: [{ id: "call_1", name: "lookup", arguments: "{\"value\":2}" }],
      };
      return { text: "The result is 4.", toolCalls: [] };
    } } },
  });
  const registry = { async execute(name, args) {
    assert.equal(name, "lookup");
    return String(args.value * 2);
  } };
  const result = await engine.runWithTools({
    model: "gpt-x", messages: [{ role: "user", content: "double 2" }],
    registry, toolDefinitions: [], stream: false,
  });
  assert.equal(result.text, "The result is 4.");
  assert.equal(requests, 2);
  assert.deepEqual(seenMessages[1].at(-1), { role: "tool", toolCallId: "call_1", content: "4" });
});

test("shared tool loop handles malformed arguments without executing", async () => {
  let requests = 0;
  let executions = 0;
  const engine = createConversationEngine({
    config, getClient() { return {}; },
    capabilityResolver() {
      return { protocols: ["responses"], preferredProtocol: "responses", streaming: true, source: "test" };
    },
    adapters: { responses: { async execute({ messages }) {
      requests += 1;
      if (requests === 1) return { toolCalls: [{ id: "bad", name: "tool", arguments: "{" }] };
      assert.match(messages.at(-1).content, /malformed JSON/);
      return { text: "recovered", toolCalls: [] };
    } } },
  });
  const result = await engine.runWithTools({
    model: "gpt-x", messages: [], toolDefinitions: [],
    registry: { async execute() { executions += 1; } },
  });
  assert.equal(result.text, "recovered");
  assert.equal(executions, 0);
});

test("conversation requests enforce configured timeouts", async () => {
  const engine = createConversationEngine({
    config: { ...config, timeoutMs: 10 },
    getClient() { return {}; },
    capabilityResolver() {
      return { protocols: ["responses"], preferredProtocol: "responses", streaming: true, source: "test" };
    },
    adapters: { responses: { execute({ signal }) {
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    } } },
  });
  await assert.rejects(
    engine.run({ model: "gpt-x", messages: [] }),
    (error) => error.category === "timeout",
  );
});

test("tool-loop cancellation is never converted into tool output", async () => {
  let requests = 0;
  const controller = new AbortController();
  const engine = createConversationEngine({
    config,
    getClient() { return {}; },
    capabilityResolver() {
      return { protocols: ["responses"], preferredProtocol: "responses", streaming: true, source: "test" };
    },
    adapters: { responses: { async execute() {
      requests += 1;
      return { toolCalls: [{ id: "call", name: "approval", arguments: "{}" }] };
    } } },
  });
  await assert.rejects(engine.runWithTools({
    model: "gpt-x", messages: [], signal: controller.signal, toolDefinitions: [],
    registry: { async execute() {
      controller.abort();
      throw controller.signal.reason;
    } },
  }), (error) => error.name === "AbortError");
  assert.equal(requests, 1);
});
