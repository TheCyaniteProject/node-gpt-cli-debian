/**
 * Provides bounded retry handling for side-effect-free provider requests. Retry
 * decisions consume normalized errors and never retry quota or validation errors.
 *
 * @module reliability/retry
 */

function parseResetDuration(raw) {
  if (raw === undefined) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const text = String(raw).trim();
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|s|m)/g)];
  if (!parts.length || parts.map((part) => part[0]).join("") !== text) return undefined;
  return parts.reduce((total, [, amount, unit]) => total + Number(amount) * ({ ms: 1, s: 1000, m: 60000 }[unit]), 0);
}

export function retryDelayFromHeaders(error) {
  const headers = error?.cause?.headers ?? error?.headers ?? {};
  const raw = headers["retry-after"] ?? headers["x-ratelimit-reset-requests"] ?? headers["x-ratelimit-reset-tokens"];
  return parseResetDuration(raw);
}

/** Executes an operation with bounded exponential backoff and jitter. */
export async function withRetry(operation, { maxAttempts = 3, baseDelayMs = 500, maxDelayMs = 8000, maxElapsedMs = 30000, signal, onRetry = () => {}, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), random = Math.random } = {}) {
  const startedAt = Date.now();
  for (let attempt = 1; ; attempt += 1) {
    try { return await operation(attempt); } catch (error) {
      if (!error?.retryable || attempt >= maxAttempts || signal?.aborted) throw error;
      const exponential = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
      const delayMs = retryDelayFromHeaders(error) ?? Math.round(exponential * (0.5 + random() * 0.5));
      if (Date.now() - startedAt + delayMs > maxElapsedMs) throw error;
      onRetry({ attempt, delayMs, error });
      await sleep(delayMs);
    }
  }
}
