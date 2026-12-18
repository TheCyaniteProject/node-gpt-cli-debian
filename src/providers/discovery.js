/**
 * Lists provider models and performs bounded connection diagnostics through an
 * injected SDK client. It returns normalized data and never prints credentials.
 *
 * @module providers/discovery
 */

import { normalizeError } from "../errors/normalize-error.js";

/** Lists normalized model records exposed by a provider's models endpoint. */
export async function listProviderModels({ provider, client, signal }) {
  try {
    const page = await client.models.list({ signal });
    const data = Array.isArray(page?.data) ? page.data : [];
    return data
      .filter((model) => typeof model?.id === "string")
      .map((model) => ({
        id: model.id, ownedBy: model.owned_by, created: model.created,
        ...(model.context_length > 0 ? { contextWindow: Number(model.context_length) } : {}),
        ...(model.pricing?.prompt >= 0 && model.pricing?.completion >= 0 ? {
          pricing: { prompt: Number(model.pricing.prompt), completion: Number(model.pricing.completion) },
        } : {}),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  } catch (error) {
    throw normalizeError(error, { provider });
  }
}

/**
 * Tests reachability and model discovery without sending prompt content.
 * Authentication and network failures are returned as safe structured results.
 */
export async function testProviderConnection({ provider, client, baseUrl, credentialPresent, signal }) {
  const startedAt = Date.now();
  try {
    const models = await listProviderModels({ provider, client, signal });
    return {
      ok: true, provider, baseUrl, credentialPresent,
      reachable: true, modelCount: models.length, models,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false, provider, baseUrl, credentialPresent,
      reachable: !["network", "provider-server"].includes(error.category),
      error: {
        category: error.category, status: error.status, code: error.code,
        summary: error.summary, action: error.action, requestId: error.requestId,
      },
      durationMs: Date.now() - startedAt,
    };
  }
}

