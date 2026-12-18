/**
 * Coordinates resolved models, model capabilities, protocol adapters, normalized
 * events, and provider-aware errors. It is UI-agnostic and is the shared boundary
 * for one-shot, interactive, structured-output, and future fleet execution.
 *
 * @module conversation/engine
 */

import { normalizeError } from "../errors/normalize-error.js";
import { getModelCapabilities } from "../models/capabilities.js";
import { resolveModel } from "../models/resolve-model.js";
import { protocolAdapters } from "../protocols/adapters.js";
import { selectProtocol } from "../protocols/select-protocol.js";
import { withRetry } from "../reliability/retry.js";

/** Creates a conversation engine scoped to an application configuration. */
export function createConversationEngine({ config, getClient, onResult = () => {}, capabilityResolver = getModelCapabilities, adapters = protocolAdapters }) {
  const engine = {
    /** Executes one model turn and emits normalized lifecycle and text events. */
    async run({ model: modelRef, messages, protocol = config.protocol, stream = true, signal, options = {}, onEvent = () => {} }) {
      let context = {};
      const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? config.timeoutMs ?? 60000);
      const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const emit = (event) => onEvent(Object.freeze({ ...event, timestamp: Date.now() }));
      try {
        const target = resolveModel(modelRef, { defaultProvider: config.defaultProvider, aliases: config.models });
        const capabilities = capabilityResolver(target);
        const selection = selectProtocol(capabilities, protocol);
        context = { provider: target.provider, model: target.model, protocol: selection.protocol };
        const adapter = adapters[selection.protocol];
        if (!adapter) throw new Error(`No adapter is registered for protocol '${selection.protocol}'.`);
        emit({ type: "request-start", ...context, protocolReason: selection.reason });
        const startedAt = Date.now();
        let emittedText = false;
        const adapterEmit = (event) => { if (event.type === "text-delta") emittedText = true; emit(event); };
        const result = await withRetry(async () => {
          try {
            return await adapter.execute({
              client: getClient(target.provider), model: target.model, messages, options,
              stream: stream && capabilities.streaming, signal: effectiveSignal, emit: adapterEmit,
            });
          } catch (error) {
            const timedOut = timeoutSignal.aborted && !signal?.aborted;
            const normalized = normalizeError(timedOut ? Object.assign(new Error("Request timed out."), { code: "ETIMEDOUT" }) : error, context);
            if (emittedText) normalized.retryable = false;
            throw normalized;
          }
        }, {
          ...config.retry,
          signal: effectiveSignal,
          onRetry: ({ attempt, delayMs, error }) => emit({ type: "retry", attempt, delayMs, category: error.category }),
        });
        const normalized = Object.freeze({ ...result, ...context, durationMs: Date.now() - startedAt });
        onResult(normalized, target);
        emit({ type: "response-complete", ...normalized });
        return normalized;
      } catch (error) {
        const normalized = normalizeError(error, context);
        emit({ type: "error", error: normalized });
        throw normalized;
      }
    },
    /**
     * Executes a bounded model/tool loop using canonical tool calls independent
     * of the selected provider protocol.
     */
    async runWithTools({ messages, registry, toolDefinitions, maxIterations = 20, maxToolOutputBytes = 262144, authorize = async () => "allow", ...request }) {
      const conversation = [...messages];
      let totalToolOutputBytes = 0;
      async function executeTool(toolCall) {
        let args;
        try { args = JSON.parse(toolCall.arguments || "{}"); }
        catch { args = undefined; }
        let output;
        if (args === undefined) {
          output = "Tool error: malformed JSON arguments.";
        } else {
          const decision = await authorize(toolCall, args);
          if (decision !== "allow") output = "Tool error: permission denied.";
          else {
            try {
              request.onEvent?.({ type: "tool-start", toolCall, timestamp: Date.now() });
              output = await registry.execute(toolCall.name, args, { signal: request.signal });
            } catch (error) {
              if (request.signal?.aborted || error?.name === "AbortError" || error?.code === "ABORT_ERR") throw error;
              output = "Tool error: " + (error?.message || error);
            }
          }
        }
        if (request.signal?.aborted) throw request.signal.reason || new DOMException("The operation was aborted.", "AbortError");
        totalToolOutputBytes += Buffer.byteLength(output);
        if (totalToolOutputBytes > maxToolOutputBytes) throw new Error("Cumulative tool output limit exceeded.");
        conversation.push({ role: "tool", toolCallId: toolCall.id, content: output });
        request.onEvent?.({ type: "tool-result", toolCallId: toolCall.id, output, timestamp: Date.now() });
        return output;
      }
      let serverCalls = 0;
      async function invokeTool(call) {
        if (++serverCalls > maxIterations) throw new Error("Tool iteration limit exceeded.");
        conversation.push({ role: "assistant", content: null, toolCalls: [call] });
        return executeTool(call);
      }
      for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
        const result = await engine.run({
          ...request, messages: conversation,
          options: { ...(request.options || {}), tools: toolDefinitions, invokeTool },
        });
        if (!result.toolCalls?.length) return { ...result, messages: conversation };
        conversation.push({ role: "assistant", content: result.text || null, toolCalls: result.toolCalls });
        for (const toolCall of result.toolCalls) await executeTool(toolCall);
      }
      throw new Error("Tool iteration limit exceeded.");
    },
  };
  return engine;
}
