/** @module test/provider-discovery */
import assert from "node:assert/strict";
import test from "node:test";
import { listProviderModels, testProviderConnection } from "../src/providers/discovery.js";

test("provider model discovery normalizes and sorts SDK records", async () => {
  const client = { models: { async list() {
    return { data: [{ id: "z-model", owned_by: "local" }, { id: "a-model", created: 1 }] };
  } } };
  assert.deepEqual(await listProviderModels({ provider: "lmstudio", client }), [
    { id: "a-model", ownedBy: undefined, created: 1 },
    { id: "z-model", ownedBy: "local", created: undefined },
  ]);
});

test("connection diagnostics return safe normalized failures", async () => {
  const client = { models: { async list() {
    const socketError = Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    throw new Error("Connection error.", { cause: new TypeError("fetch failed", { cause: socketError }) });
  } } };
  const result = await testProviderConnection({
    provider: "lmstudio", client, baseUrl: "http://127.0.0.1:1234/v1", credentialPresent: false,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reachable, false);
  assert.equal(result.error.category, "network");
  assert.equal(result.error.code, "ECONNREFUSED");
  assert.equal(JSON.stringify(result).includes("apiKey"), false);
});
