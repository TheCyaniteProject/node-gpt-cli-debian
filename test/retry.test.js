/** @module test/retry */
import assert from "node:assert/strict";
import test from "node:test";
import { retryDelayFromHeaders, withRetry } from "../src/reliability/retry.js";
import { normalizeError } from "../src/errors/normalize-error.js";

test("retry is bounded and limited to retryable failures", async () => {
  let calls = 0;
  const result = await withRetry(async () => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error("limited"), { retryable: true });
    return "ok";
  }, { maxAttempts: 3, sleep: async () => {}, random: () => 0 });
  assert.equal(result, "ok");
  assert.equal(calls, 3);
});

test("non-retryable failures run once", async () => {
  let calls = 0;
  await assert.rejects(withRetry(async () => { calls += 1; throw new Error("bad"); }, { sleep: async () => {} }));
  assert.equal(calls, 1);
});

test("provider reset headers support duration syntax", () => {
  assert.equal(retryDelayFromHeaders({ headers: { "x-ratelimit-reset-tokens": "1m2.5s" } }), 62500);
  assert.equal(retryDelayFromHeaders({ headers: { "x-ratelimit-reset-requests": "500ms" } }), 500);
  assert.equal(retryDelayFromHeaders({ headers: { "retry-after": "3" } }), 3000);
});

test("429 errors distinguish token, concurrency, and quota failures", () => {
  assert.equal(normalizeError({ status: 429, code: "tokens_per_minute", message: "limited" }).category, "token-rate-limit");
  assert.equal(normalizeError({ status: 429, code: "concurrency_limit", message: "limited" }).category, "concurrency-limit");
  const quota = normalizeError({ status: 429, code: "project_budget_exceeded", message: "budget" });
  assert.equal(quota.category, "quota-or-billing");
  assert.equal(quota.retryable, false);
});
