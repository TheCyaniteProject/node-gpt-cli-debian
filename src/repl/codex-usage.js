const windows = [[300, "5h"], [10080, "Weekly"]];

export function usageWindows(snapshot) {
  const bucket = snapshot?.rateLimitsByLimitId?.codex ?? snapshot?.rateLimits;
  if (!bucket || (bucket.limitId && bucket.limitId !== "codex")) return [];
  const limits = [bucket.primary, bucket.secondary];
  return windows.flatMap(([minutes, label]) => {
    const limit = limits.find(item => item?.windowDurationMins === minutes);
    if (!Number.isFinite(limit?.usedPercent)) return [];
    return [{ label, remaining: Math.max(0, Math.min(100, 100 - limit.usedPercent)), reset: limit.resetsAt }];
  });
}

export function usageDetails(limits) {
  if (!limits.length) return { usage: "Unavailable" };
  return Object.fromEntries(limits.map(({ label, remaining, reset }) => {
    const time = new Date(reset * 1000);
    const when = Number.isFinite(reset) && Number.isFinite(time.getTime())
      ? " · resets " + time.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
      : "";
    return [label, remaining + "% remaining" + when];
  }));
}

// Deduplicate background reads and discard late responses after account changes.
export function createUsageMonitor(codex, redraw) {
  let limits = [], pending, expires = 0;
  function clear() {
    pending?.controller.abort();
    pending = undefined;
    limits = [];
    expires = 0;
  }
  function refresh(force = false) {
    if (pending) return pending.promise;
    if (!force && Date.now() < expires) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    const promise = codex.rateLimits(signal).then(usageWindows, () => []).then(result => {
      if (controller.signal.aborted) return;
      limits = result;
      expires = Date.now() + 60000;
      pending = undefined;
      redraw();
    });
    pending = { controller, promise };
    return promise;
  }
  function summary() {
    if (!limits.length) return pending ? "Usage loading…" : "Usage unavailable";
    return limits.map(({ label, remaining }) => label + " " + remaining + "%").join(" · ") + " remaining";
  }
  return { refresh, clear, summary, details: () => usageDetails(limits) };
}
