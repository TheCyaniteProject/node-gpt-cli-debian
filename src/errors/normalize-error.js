/**
 * Converts SDK, provider, network, and cancellation failures into a stable safe
 * error contract. Raw causes remain available only to explicit debug consumers.
 *
 * @module errors/normalize-error
 */

const QUOTA_CODES = new Set([
  "insufficient_quota", "billing_hard_limit_reached", "usage_limit_reached",
  "project_budget_exceeded", "billing_not_active", "credits_exhausted",
]);
const NETWORK_CODES = new Set(["ENOTFOUND", "ECONNREFUSED", "ECONNRESET"]);

/** Normalized application error safe for ordinary terminal and JSON output. */
export class NormalizedError extends Error {
  constructor(details, cause) {
    super(details.summary, { cause });
    this.name = "NormalizedError";
    Object.assign(this, details);
  }
}

/** Converts an arbitrary failure into a normalized provider-aware error. */
export function normalizeError(error, context = {}) {
  if (error instanceof NormalizedError) return error;
  const status = Number.isInteger(error?.status) ? error.status : undefined;
  let code = error?.code || error?.error?.code;
  // SDK connection errors can wrap Node's socket error in a Fetch TypeError.
  for (let cause = error?.cause, depth = 0; cause && !code && depth < 5; cause = cause.cause, depth++) {
    code = cause.code;
  }
  const type = error?.type || error?.error?.type;
  const requestId = error?.request_id || error?.requestId || error?.headers?.["x-request-id"];
  let category = "provider-failure";
  let retryable = false;
  let action = "Retry later or run the provider diagnostic command.";
  if (error?.code === "ETIMEDOUT" || error?.name === "TimeoutError") {
    category = "timeout";
    retryable = true;
    action = "Increase timeoutMs or retry when the provider is responsive.";
  } else if (error?.name === "AbortError") {
    category = "cancellation";
    action = "The request was cancelled.";
  } else if (status === 401 || code === "invalid_api_key") {
    category = "invalid-credentials";
    action = context.provider === "lmstudio"
      ? "If the LM Studio server requires authentication, set LM_STUDIO_API_KEY to its API token."
      : "Check the selected provider credentials and profile.";
  } else if (status === 404 || code === "model_not_found") {
    category = "model-unavailable";
    action = "Check the model ID and list models available to this provider/project.";
  } else if (status === 429 && QUOTA_CODES.has(code)) {
    category = "quota-or-billing";
    action = "Check API project usage limits, budget, credits, and billing status.";
  } else if (status === 429) {
    if (String(code).includes("token")) category = "token-rate-limit";
    else if (String(code).includes("concurrency")) category = "concurrency-limit";
    else category = "request-rate-limit";
    retryable = true;
    action = "Wait for the provider rate-limit reset and retry.";
  } else if (NETWORK_CODES.has(code) || error?.constructor?.name === "APIConnectionError") {
    category = "network";
    retryable = true;
    action = context.provider === "lmstudio"
      ? "Check that the LM Studio API server is running and LM_STUDIO_BASE_URL points to an address reachable from this shell."
      : "Check network connectivity and provider reachability.";
  } else if (status >= 500) {
    category = "provider-server";
    retryable = true;
  }
  const providerLabel = context.provider ? `${context.provider} ` : "";
  const modelLabel = context.model ? ` for model '${context.model}'` : "";
  return new NormalizedError({
    category,
    provider: context.provider,
    model: context.model,
    protocol: context.protocol,
    status,
    code,
    providerErrorType: type,
    requestId,
    retryable,
    summary: `${providerLabel}request${modelLabel} failed: ${String(error?.message || error || "Unknown error")}`,
    action,
  }, error);
}
