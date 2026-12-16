/**
 * Lazily constructs provider SDK clients. Credential lookup occurs only when a
 * selected provider is used, allowing LM Studio and local configuration commands
 * to operate without OpenAI credentials.
 *
 * @module providers/client-factory
 */

import { OpenAI } from "openai";

/** Creates a memoized provider-client resolver scoped to one application run. */
export function createClientFactory({ config, env = process.env, OpenAIClass = OpenAI }) {
  const clients = new Map();
  return function getClient(provider) {
    if (clients.has(provider)) return clients.get(provider);
    let client;
    if (provider === "openai") {
      client = new OpenAIClass({
        apiKey: env.OPENAI_API_KEY,
        ...(config.providers?.openai?.baseUrl ? { baseURL: config.providers.openai.baseUrl } : {}),
        ...(env.OPENAI_ORG_ID ? { organization: env.OPENAI_ORG_ID } : {}),
        ...(env.OPENAI_PROJECT_ID ? { project: env.OPENAI_PROJECT_ID } : {}),
      });
    } else if (provider === "lmstudio") {
      client = new OpenAIClass({
        baseURL: config.providers.lmstudio.baseUrl,
        apiKey: env.LM_STUDIO_API_KEY || "lm-studio",
        organization: null,
        project: null,
        // The SDK requires a key at construction even for unauthenticated servers.
        ...(!env.LM_STUDIO_API_KEY ? { defaultHeaders: { Authorization: null } } : {}),
      });
    } else {
      throw new Error(`Unsupported provider '${provider}'.`);
    }
    clients.set(provider, client);
    return client;
  };
}

