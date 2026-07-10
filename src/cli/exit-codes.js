/**
 * Maps normalized failure categories onto stable process exit codes.
 *
 * @module cli/exit-codes
 */

export const EXIT_CODES = Object.freeze({
  success: 0, usage: 2, authentication: 3, model: 4, rateLimit: 5,
  quota: 6, network: 7, cancelled: 130, internal: 1,
});

/** Returns the stable exit code associated with a normalized error. */
export function exitCodeForError(error) {
  if (["missing-credentials", "invalid-credentials", "insufficient-authorization"].includes(error?.category)) return EXIT_CODES.authentication;
  if (error?.category === "model-unavailable") return EXIT_CODES.model;
  if (["temporary-rate-limit", "request-rate-limit", "token-rate-limit", "concurrency-limit"].includes(error?.category)) return EXIT_CODES.rateLimit;
  if (error?.category === "quota-or-billing") return EXIT_CODES.quota;
  if (["network", "timeout", "provider-server"].includes(error?.category)) return EXIT_CODES.network;
  if (error?.category === "cancellation") return EXIT_CODES.cancelled;
  if (["configuration", "model-resolution", "unsupported-protocol", "session"].includes(error?.category)) return EXIT_CODES.usage;
  return EXIT_CODES.internal;
}
