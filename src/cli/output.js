/**
 * Renders normalized conversation results and streaming events for human, raw,
 * JSON, and JSONL consumers without mixing status data into answer output.
 *
 * @module cli/output
 */

/** Validates mutually exclusive output mode flags. */
export function resolveOutputMode({ raw = false, json = false, jsonl = false } = {}) {
  const selected = [["raw", raw], ["json", json], ["jsonl", jsonl]].filter(([, enabled]) => enabled);
  if (selected.length > 1) throw new Error("Choose only one of --raw, --json, or --jsonl.");
  return selected[0]?.[0] || "human";
}

/** Creates a UI-independent writer for normalized events and final results. */
export function createOutputWriter({ mode, stdout = process.stdout }) {
  return {
    event(event) {
      if (mode === "jsonl") stdout.write(JSON.stringify(event) + "\n");
      else if ((mode === "human" || mode === "raw") && event.type === "text-delta") stdout.write(event.delta);
    },
    result(result) {
      if (mode === "json") stdout.write(JSON.stringify(result) + "\n");
      else if (mode !== "jsonl") stdout.write(String(result.text || "") + "\n");
    },
  };
}

