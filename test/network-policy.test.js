/** @module test/network-policy */
import assert from "node:assert/strict";
import test from "node:test";
import { validateNetworkUrl } from "../src/tools/network-policy.js";

test("network policy rejects unsupported and credential-bearing URLs", async () => {
  await assert.rejects(validateNetworkUrl("file:///etc/passwd"), /HTTP/);
  await assert.rejects(validateNetworkUrl("https://user:pass@example.com"), /Credentials/);
});

test("network policy blocks local, private, link-local, and metadata destinations", async () => {
  await assert.rejects(validateNetworkUrl("http://localhost/test"), /blocked/);
  await assert.rejects(validateNetworkUrl("http://169.254.169.254/latest"), /blocked/);
  await assert.rejects(validateNetworkUrl("http://example.test", {
    lookup: async () => [{ address: "10.0.0.2", family: 4 }],
  }), /Private/);
});

test("network policy accepts public resolved destinations", async () => {
  const url = await validateNetworkUrl("https://example.test/path", {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  assert.equal(url.hostname, "example.test");
});
