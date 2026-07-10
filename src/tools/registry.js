/**
 * Defines validated, bounded tool contracts independent of provider protocols.
 * Executors are injected so registration does not itself grant capabilities.
 *
 * @module tools/registry
 */

export class ToolRegistry {
  #tools = new Map();
  register(definition) {
    if (!definition?.name || typeof definition.execute !== "function") throw new TypeError("Tools require a name and executor.");
    if (this.#tools.has(definition.name)) throw new TypeError(`Tool '${definition.name}' is already registered.`);
    this.#tools.set(definition.name, Object.freeze({ timeoutMs: 30000, maxOutputBytes: 65536, risk: "inspect", ...definition }));
    return this;
  }
  get(name) { return this.#tools.get(name); }
  list() { return [...this.#tools.values()]; }
  async execute(name, input, context = {}) {
    const tool = this.get(name);
    if (!tool) throw new Error(`Unknown tool '${name}'.`);
    if (tool.validate && !tool.validate(input)) throw new TypeError(`Invalid arguments for tool '${name}'.`);
    validateSchema(tool.inputSchema, input, name);
    const timeoutSignal = AbortSignal.timeout(tool.timeoutMs);
    const signal = context.signal ? AbortSignal.any([context.signal, timeoutSignal]) : timeoutSignal;
    const result = await Promise.race([
      tool.execute(input, { ...context, signal }),
      new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(
        Object.assign(new Error(timeoutSignal.aborted ? `Tool '${name}' timed out.` : `Tool '${name}' cancelled.`), {
          code: timeoutSignal.aborted ? "ETIMEDOUT" : "ABORT_ERR",
        }),
      ), { once: true })),
    ]);
    const text = typeof result === "string" ? result : JSON.stringify(result);
    return Buffer.byteLength(text) > tool.maxOutputBytes ? `${text.slice(0, tool.maxOutputBytes)}\n[truncated]` : text;
  }
}

function validateSchema(schema, input, name) {
  if (!schema) return;
  if (schema.type === "object" && (!input || typeof input !== "object" || Array.isArray(input))) {
    throw new TypeError(`Invalid arguments for tool '${name}': expected object.`);
  }
  for (const key of schema.required || []) {
    if (!Object.hasOwn(input, key)) throw new TypeError(`Invalid arguments for tool '${name}': missing ${key}.`);
  }
  for (const [key, rule] of Object.entries(schema.properties || {})) {
    if (!Object.hasOwn(input, key)) continue;
    const value = input[key];
    const matches = rule.type === "integer" ? Number.isInteger(value)
      : rule.type === "array" ? Array.isArray(value)
      : rule.type === "null" ? value === null
      : typeof value === rule.type;
    if (rule.type && !matches) throw new TypeError(`Invalid arguments for tool '${name}': ${key} must be ${rule.type}.`);
  }
}
