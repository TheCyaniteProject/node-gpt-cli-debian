/**
 * Reads, migrates, and atomically writes versioned conversation sessions. This
 * module never selects a session implicitly and never stores provider credentials.
 *
 * @module sessions/session-store
 */

import fs from "node:fs";
import path from "node:path";

export const SESSION_VERSION = 1;

export class SessionError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "SessionError";
    this.category = "session";
  }
}

/** Migrates supported legacy session data into the current schema. */
export function migrateSession(value) {
  if (Array.isArray(value)) {
    return { version: SESSION_VERSION, messages: value, todo: [], settings: {}, metadata: { migratedFrom: "legacy-array" } };
  }
  if (!value || typeof value !== "object") throw new SessionError("Session root must be an object or legacy message array.");
  if (value.version === SESSION_VERSION && Array.isArray(value.messages)) return value;
  if (Array.isArray(value.chatHistory)) {
    return {
      version: SESSION_VERSION,
      messages: value.chatHistory,
      todo: Array.isArray(value.todoList) ? value.todoList : [],
      settings: value.diffPreview ? { diffPreview: value.diffPreview } : {},
      metadata: { migratedFrom: "legacy-object" },
    };
  }
  throw new SessionError(`Unsupported or malformed session schema${value.version ? ` version ${value.version}` : ""}.`);
}

/** Reads and validates a session, returning a migrated in-memory representation. */
export function readSession(filePath) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") throw new SessionError(`Session does not exist: ${filePath}`, { cause: error });
    if (error instanceof SyntaxError) throw new SessionError(`Session is corrupt JSON: ${filePath}: ${error.message}`, { cause: error });
    throw new SessionError(`Unable to read session ${filePath}: ${error?.message || error}`, { cause: error });
  }
  return migrateSession(value);
}

/** Atomically writes a current-schema session with restrictive permissions. */
export function writeSession(filePath, session) {
  const normalized = migrateSession(session);
  const directory = path.dirname(path.resolve(filePath));
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporaryPath, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch { /* Best effort on Windows. */ }
  } catch (error) {
    try { fs.unlinkSync(temporaryPath); } catch { /* Ignore cleanup failure. */ }
    throw new SessionError(`Unable to write session ${filePath}: ${error?.message || error}`, { cause: error });
  }
  return normalized;
}

