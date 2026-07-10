/**
 * Provides abort-aware readline questions so active approvals are dismissed when
 * a conversation request is cancelled.
 *
 * @module repl/ask
 */

/** Asks a readline question and rejects immediately when its signal aborts. */
export function askQuestion(readlineInterface, query, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException("The operation was aborted.", "AbortError"));
      return;
    }
    let settled = false;
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal.reason || new DOMException("The operation was aborted.", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      readlineInterface.question(query, { signal }, (answer) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(answer);
      });
    } catch (error) {
      settled = true;
      cleanup();
      reject(error);
    }
  });
}

