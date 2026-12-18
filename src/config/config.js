/**
 * Loads, validates, and safely persists versioned CLI configuration. This module
 * owns configuration precedence but never resolves or stores provider secrets.
 *
 * @module config/config
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONFIG_VERSION = 1;

export const DEFAULT_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  defaultProvider: "openai",
  defaultModel: "gpt-4.1-mini",
  protocol: "auto",
  timeoutMs: 60000,
  deliberate: false,
  history: Object.freeze({ maxTurns: 20, maxTokens: 50000 }),
  retry: Object.freeze({ maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 8000, maxElapsedMs: 30000 }),
  tools: Object.freeze({ preset: "coding", permissionMode: "ask" }),
  providers: Object.freeze({
    openrouter: Object.freeze({ baseUrl: "https://openrouter.ai/api/v1" }),
    lmstudio: Object.freeze({ baseUrl: "http://127.0.0.1:1234/v1" }),
  }),
  models: Object.freeze({}),
});

const PROVIDERS = new Set(["openai", "lmstudio", "openrouter"]);
const PROTOCOLS = new Set(["auto", "responses", "chat-completions", "completions"]);

/** Error raised when persisted or supplied configuration is invalid. */
export class ConfigError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "ConfigError";
    this.category = "configuration";
  }
}

/** Returns the user configuration path without creating any directories. */
export function getUserConfigPath(env = process.env, homeDir = os.homedir()) {
  const base = env.XDG_CONFIG_HOME || path.join(homeDir, ".config");
  return configPath(base, "amnestic", "gpt-cli");
}

function configPath(base, current, legacy) {
  const preferred = path.join(base, current, "config.json");
  const old = path.join(base, legacy, "config.json");
  return !fs.existsSync(preferred) && fs.existsSync(old) ? old : preferred;
}

export function getProjectConfigPath(cwd = process.cwd()) {
  return configPath(cwd, ".amnestic", ".gpt");
}

function readJsonFile(filePath, { optional = true } = {}) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (optional && error?.code === "ENOENT") return {};
    if (error instanceof SyntaxError) {
      throw new ConfigError(`Invalid JSON in configuration file ${filePath}: ${error.message}`, { cause: error });
    }
    throw new ConfigError(`Unable to read configuration file ${filePath}: ${error?.message || error}`, { cause: error });
  }
}

function mergeConfig(base, override) {
  const merged = { ...base, ...override };
  merged.history = { ...(base.history || {}), ...(override.history || {}) };
  merged.retry = { ...(base.retry || {}), ...(override.retry || {}) };
  merged.tools = { ...(base.tools || {}), ...(override.tools || {}) };
  merged.providers = {
    ...(base.providers || {}),
    ...(override.providers || {}),
    openrouter: { ...(base.providers?.openrouter || {}), ...(override.providers?.openrouter || {}) },
    openai: { ...(base.providers?.openai || {}), ...(override.providers?.openai || {}) },
    lmstudio: { ...(base.providers?.lmstudio || {}), ...(override.providers?.lmstudio || {}) },
  };
  merged.models = { ...(base.models || {}), ...(override.models || {}) };
  return merged;
}

function validateHistoryLimit(value, key) {
  if (!Number.isInteger(value) || value < -1) {
    throw new ConfigError(`${key} must be an integer greater than or equal to -1.`);
  }
}

/**
 * Validates and returns a normalized configuration object.
 *
 * @param {object} config merged configuration to validate
 * @returns {object} normalized configuration
 * @throws {ConfigError} when a value violates the public configuration contract
 */
export function validateConfig(config) {
  const result = mergeConfig(DEFAULT_CONFIG, config || {});
  if (result.version !== CONFIG_VERSION) {
    throw new ConfigError(`Unsupported configuration version ${result.version}; expected ${CONFIG_VERSION}.`);
  }
  if (!PROVIDERS.has(result.defaultProvider)) {
    throw new ConfigError(`defaultProvider must be one of: ${[...PROVIDERS].join(", ")}.`);
  }
  if (typeof result.defaultModel !== "string" || !result.defaultModel.trim()) {
    throw new ConfigError("defaultModel must be a non-empty string.");
  }
  if (!PROTOCOLS.has(result.protocol)) {
    throw new ConfigError(`protocol must be one of: ${[...PROTOCOLS].join(", ")}.`);
  }
  if (!Number.isInteger(result.timeoutMs) || result.timeoutMs < 1000 || result.timeoutMs > 600000) {
    throw new ConfigError("timeoutMs must be an integer between 1000 and 600000.");
  }
  validateHistoryLimit(result.history.maxTurns, "history.maxTurns");
  validateHistoryLimit(result.history.maxTokens, "history.maxTokens");
  for (const [alias, target] of Object.entries(result.models)) {
    if (!alias.trim() || typeof target !== "string" || !target.trim()) {
      throw new ConfigError("Model aliases must have non-empty names and string targets.");
    }
  }
  for (const provider of PROVIDERS) {
    const baseUrl = result.providers?.[provider]?.baseUrl;
    if (baseUrl !== undefined) {
      try {
        const parsed = new URL(baseUrl);
        if (!new Set(["http:", "https:"]).has(parsed.protocol)) throw new Error("unsupported protocol");
      } catch {
        throw new ConfigError(`providers.${provider}.baseUrl must be an HTTP(S) URL.`);
      }
    }
  }
  return result;
}

/**
 * Loads user and optional project configuration. Environment-derived provider
 * settings are applied last; CLI overrides should be merged by the caller.
 */
export function loadConfig({ env = process.env, cwd = process.cwd(), userPath, projectPath } = {}) {
  const resolvedUserPath = userPath || getUserConfigPath(env);
  const resolvedProjectPath = projectPath || getProjectConfigPath(cwd);
  let config = mergeConfig(DEFAULT_CONFIG, readJsonFile(resolvedUserPath));
  config = mergeConfig(config, readJsonFile(resolvedProjectPath));
  const environment = {};
  if (env.LM_STUDIO_BASE_URL) environment.providers = { lmstudio: { baseUrl: env.LM_STUDIO_BASE_URL } };
  if (env.OPENROUTER_BASE_URL) {
    environment.providers ||= {};
    environment.providers.openrouter = { baseUrl: env.OPENROUTER_BASE_URL };
  }
  if (env.GPT_DEFAULT_PROVIDER) environment.defaultProvider = env.GPT_DEFAULT_PROVIDER.toLowerCase();
  if (env.GPT_DEFAULT_MODEL) environment.defaultModel = env.GPT_DEFAULT_MODEL;
  if (env.GPT_PROTOCOL) environment.protocol = env.GPT_PROTOCOL;
  if (env.AMNESTIC_DEFAULT_PROVIDER) environment.defaultProvider = env.AMNESTIC_DEFAULT_PROVIDER.toLowerCase();
  if (env.AMNESTIC_DEFAULT_MODEL) environment.defaultModel = env.AMNESTIC_DEFAULT_MODEL;
  if (env.AMNESTIC_PROTOCOL) environment.protocol = env.AMNESTIC_PROTOCOL;
  return validateConfig(mergeConfig(config, environment));
}

export function readUserConfig() {
  return validateConfig(readJsonFile(getUserConfigPath()));
}

/** Save a user preference without copying project or environment overrides. */
export function saveDefaultModel(defaultModel, filePath = getUserConfigPath()) {
  writeUserConfig({ ...readJsonFile(filePath), defaultModel }, { filePath });
}

/** Atomically writes validated user configuration with restrictive permissions. */
export function writeUserConfig(config, { filePath = getUserConfigPath() } = {}) {
  const validated = validateConfig(config);
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporaryPath, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch { /* Best effort on platforms without POSIX modes. */ }
  } catch (error) {
    try { fs.unlinkSync(temporaryPath); } catch { /* Ignore cleanup failure. */ }
    throw new ConfigError(`Unable to write configuration file ${filePath}: ${error?.message || error}`, { cause: error });
  }
}
