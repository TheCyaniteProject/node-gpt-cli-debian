import test from "node:test";
import assert from "node:assert/strict";
import { createUsageMonitor, usageWindows, usageDetails } from "../src/repl/codex-usage.js";

const fiveHours = { windowDurationMins: 300, usedPercent: 0, resetsAt: 1797639590 };
const week = { windowDurationMins: 10080, usedPercent: 72 };
const snapshot = { rateLimitsByLimitId: { codex: { primary: week, secondary: fiveHours } } };

test("Codex usage identifies windows by duration and includes available reset times", () => {
  const details = usageDetails(usageWindows(snapshot));
  assert.match(details["5h"], /^100% remaining · resets .+/);
  const exhausted = { ...week, usedPercent: 100 };
  assert.equal(usageDetails(usageWindows({ rateLimits: { primary: exhausted } })).Weekly, "0% remaining");
  assert.equal(details.Weekly, "28% remaining");
  assert.deepEqual(usageDetails(usageWindows({ rateLimits: { secondary: week } })), { Weekly: "28% remaining" });
  assert.deepEqual(usageWindows({ rateLimits: { primary: { ...fiveHours, windowDurationMins: 1440 } } }), []);
  assert.deepEqual(usageWindows({ rateLimits: { limitId: "other", primary: fiveHours } }), []);
});

test("background reads coalesce, cache results and handle failed manual refreshes", async () => {
  let reads = 0;
  const monitor = createUsageMonitor({ async rateLimits() {
    if (++reads > 1) throw new Error("offline");
    return snapshot;
  } }, () => {});
  const first = monitor.refresh();
  assert.equal(monitor.refresh(), first);
  await first;
  await monitor.refresh();
  assert.equal(reads, 1);
  assert.equal(monitor.summary(), "5h 100% · Weekly 28% remaining");
  await monitor.refresh(true);
  assert.equal(monitor.summary(), "Usage unavailable");
});

test("late results cannot restore usage after leaving an OAuth model", async () => {
  let finish, signal;
  const monitor = createUsageMonitor({ rateLimits(input) {
    signal = input;
    return new Promise(resolve => { finish = resolve; });
  } }, () => assert.fail("stale read caused a redraw"));
  const pending = monitor.refresh();
  monitor.clear();
  assert.ok(signal.aborted);
  finish(snapshot);
  await pending;
  assert.deepEqual(monitor.details(), { usage: "Unavailable" });
});
