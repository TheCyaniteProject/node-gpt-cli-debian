/**
 * Resolves aliases and provider-qualified model names into canonical identities.
 * It contains no provider clients and therefore cannot trigger network access.
 *
 * @module models/resolve-model
 */

export class ModelResolutionError extends Error {
  constructor(message) {
    super(message);
    this.name = "ModelResolutionError";
    this.category = "model-resolution";
  }
}

export const PROVIDER_PREFIXES = Object.freeze({ openai: "oai", lmstudio: "lms", openrouter: "opr" });

const PROVIDER_NAMES = new Map(Object.entries(PROVIDER_PREFIXES)
  .flatMap(([name, prefix]) => [[name, name], [prefix, name]]));

function expandAlias(value, aliases) {
  let current = value;
  const visited = new Set();
  while (Object.hasOwn(aliases, current)) {
    if (visited.has(current)) {
      throw new ModelResolutionError(`Model alias cycle detected: ${[...visited, current].join(" -> ")}.`);
    }
    visited.add(current);
    current = String(aliases[current]).trim();
  }
  return current;
}

/**
 * Resolves a model reference to a canonical provider/model pair.
 * Explicit prefixes always override the configured default provider.
 */
export function resolveModel(modelRef, { defaultProvider = "openai", aliases = {} } = {}) {
  const requested = String(modelRef || "").trim();
  if (!requested) throw new ModelResolutionError("A model ID is required.");
  const expanded = expandAlias(requested, aliases);
  const separator = expanded.indexOf(":");
  let provider = defaultProvider;
  let model = expanded;
  if (separator >= 0) {
    const prefix = expanded.slice(0, separator).toLowerCase();
    if (!PROVIDER_NAMES.has(prefix)) {
      throw new ModelResolutionError(`Unknown provider prefix '${prefix}'. Use openai/oai, lmstudio/lms or openrouter/opr.`);
    }
    provider = PROVIDER_NAMES.get(prefix);
    model = expanded.slice(separator + 1).trim();
  }
  provider = PROVIDER_NAMES.get(String(provider).toLowerCase()) || String(provider).toLowerCase();
  if (!new Set(PROVIDER_NAMES.values()).has(provider)) {
    throw new ModelResolutionError(`Unknown default provider '${defaultProvider}'.`);
  }
  if (!model) throw new ModelResolutionError(`Provider prefix '${expanded.slice(0, separator)}' requires a model ID.`);
  const shortPrefix = PROVIDER_PREFIXES[provider];
  return Object.freeze({ requested, provider, model, qualifiedModel: `${shortPrefix}:${model}` });
}

