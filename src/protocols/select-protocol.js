/**
 * Selects an explicit API protocol from configuration and model capabilities.
 * No endpoint fallback occurs here and cross-provider failover is impossible.
 *
 * @module protocols/select-protocol
 */

export class ProtocolSelectionError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProtocolSelectionError";
    this.category = "unsupported-protocol";
  }
}

/** Selects and explains the protocol used for a model request. */
export function selectProtocol(capabilities, requested = "auto") {
  if (requested === "auto") {
    return Object.freeze({ protocol: capabilities.preferredProtocol, reason: `${capabilities.source} preferred protocol` });
  }
  if (!capabilities.protocols.includes(requested)) {
    throw new ProtocolSelectionError(`Protocol '${requested}' is not supported by this model; supported: ${capabilities.protocols.join(", ")}.`);
  }
  return Object.freeze({ protocol: requested, reason: "explicit configuration" });
}

