/**
 * Defines the model capability record used by protocol and request adapters.
 * Curated knowledge is deliberately conservative and may later be augmented by
 * provider discovery, cached probes, and validated user overrides.
 *
 * @module models/capabilities
 */

const LEGACY_COMPLETION_PREFIXES = ["text-", "davinci", "babbage", "ada", "curie"];

/** Returns a conservative capability record for a resolved model identity. */
export function getModelCapabilities(target, override = {}) {
  const id = target.model.toLowerCase();
  let preferredProtocol = target.provider === "openai" ? "responses" : "chat-completions";
  let protocols = target.provider === "openai"
    ? ["responses", "chat-completions"]
    : ["chat-completions", "responses", "completions"];
  if (target.provider === "openrouter") {
    protocols = ["chat-completions"];
  } else if (id.includes("instruct") || LEGACY_COMPLETION_PREFIXES.some((prefix) => id.startsWith(prefix))) {
    preferredProtocol = "completions";
    protocols = ["completions"];
  }
  return Object.freeze({
    protocols,
    preferredProtocol,
    streaming: true,
    tools: preferredProtocol !== "completions",
    source: target.provider === "openai" ? "curated-default" : "compatibility-default",
    confidence: "low",
    ...override,
  });
}

