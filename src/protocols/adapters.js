/**
 * Implements Responses, Chat Completions, and legacy Completions behind one
 * normalized streaming/event interface. Adapters construct provider payloads but
 * do not select providers, models, history windows, retries, or terminal output.
 *
 * @module protocols/adapters
 */

function samplingOptions(options, tokenField) {
  return {
    ...(Number.isFinite(options.temperature) ? { temperature: options.temperature } : {}),
    ...(Number.isInteger(options.maxTokens) ? { [tokenField]: options.maxTokens } : {}),
  };
}

/** Serializes normalized messages for the legacy text Completions protocol. */
export function serializeCompletionTranscript(messages) {
  const labels = { system: "System", developer: "Developer", user: "User", assistant: "Assistant", tool: "Tool" };
  const sections = messages
    .filter((message) => typeof message?.content === "string" && message.content.trim())
    .map((message) => `${labels[message.role] || "User"}: ${message.content}`);
  return `${sections.join("\n\n")}\n\nAssistant:`;
}

function chatMessages(messages) {
  return messages.map((message) => {
    const result = { role: message.role, content: message.content };
    if (message.tool_calls) result.tool_calls = message.tool_calls;
    if (message.toolCalls) result.tool_calls = message.toolCalls.map((call) => ({
      id: call.id, type: "function", function: { name: call.name, arguments: call.arguments },
    }));
    if (message.tool_call_id) result.tool_call_id = message.tool_call_id;
    if (message.toolCallId) result.tool_call_id = message.toolCallId;
    return result;
  });
}

function responseInput(messages) {
  const items = [];
  for (const message of messages) {
    if (["system", "developer", "user", "assistant"].includes(message?.role)) {
      if (message.content) items.push({ role: message.role, content: String(message.content) });
      for (const call of message.toolCalls || []) {
        items.push({ type: "function_call", call_id: call.id, name: call.name, arguments: call.arguments });
      }
    } else if (message?.role === "tool") {
      items.push({ type: "function_call_output", call_id: message.toolCallId || message.tool_call_id, output: String(message.content || "") });
    }
  }
  return items;
}

function responseTools(tools) {
  return tools.map((tool) => tool?.type === "function" && tool.function ? {
    type: "function", name: tool.function.name, description: tool.function.description,
    parameters: tool.function.parameters,
  } : tool);
}

export const protocolAdapters = Object.freeze({
  "chat-completions": {
    async execute({ client, model, messages, options, stream, signal, emit }) {
      const payload = {
        model,
        messages: chatMessages(messages),
        ...(options.reasoning ? { reasoning_effort: options.reasoning } : {}),
        ...samplingOptions(options, "max_tokens"),
        ...(options.tools?.length ? { tools: options.tools } : {}),
        ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
      };
      const response = await client.chat.completions.create(payload, { signal });
      if (!stream) {
        const choice = response?.choices?.[0];
        const text = choice?.message?.content || "";
        if (text) emit({ type: "text-delta", delta: text });
        const toolCalls = (choice?.message?.tool_calls || []).map((call) => ({
          id: call.id, name: call.function?.name, arguments: call.function?.arguments || "{}",
        }));
        for (const toolCall of toolCalls) emit({ type: "tool-call", toolCall });
        return { text, toolCalls, usage: response?.usage, finishReason: choice?.finish_reason, requestId: response?._request_id };
      }
      let text = "";
      let usage;
      let finishReason;
      const pendingCalls = new Map();
      for await (const chunk of response) {
        const choice = chunk?.choices?.[0];
        const delta = choice?.delta?.content || "";
        if (delta) { text += delta; emit({ type: "text-delta", delta }); }
        for (const call of choice?.delta?.tool_calls || []) {
          const key = call.index ?? call.id;
          const pending = pendingCalls.get(key) || { id: call.id, name: "", arguments: "" };
          pending.id ||= call.id;
          pending.name += call.function?.name || "";
          pending.arguments += call.function?.arguments || "";
          pendingCalls.set(key, pending);
        }
        usage = chunk?.usage || usage;
        finishReason = choice?.finish_reason || finishReason;
      }
      const toolCalls = [...pendingCalls.values()];
      for (const toolCall of toolCalls) emit({ type: "tool-call", toolCall });
      return { text, toolCalls, usage, finishReason };
    },
  },
  completions: {
    async execute({ client, model, messages, options, stream, signal, emit }) {
      const payload = {
        model,
        prompt: serializeCompletionTranscript(messages),
        ...samplingOptions(options, "max_tokens"),
        ...(stream ? { stream: true } : {}),
      };
      const response = await client.completions.create(payload, { signal });
      if (!stream) {
        const choice = response?.choices?.[0];
        const text = choice?.text || "";
        if (text) emit({ type: "text-delta", delta: text });
        return { text, usage: response?.usage, finishReason: choice?.finish_reason, requestId: response?._request_id };
      }
      let text = "";
      let finishReason;
      for await (const chunk of response) {
        const choice = chunk?.choices?.[0];
        const delta = choice?.text || "";
        if (delta) { text += delta; emit({ type: "text-delta", delta }); }
        finishReason = choice?.finish_reason || finishReason;
      }
      return { text, finishReason };
    },
  },
  responses: {
    async execute({ client, model, messages, options, stream, signal, emit }) {
      if (client.runCodex) return client.runCodex({ model, messages, options, stream, signal, emit });
      const payload = {
        model,
        input: responseInput(messages),
        ...(options.reasoning ? { reasoning: { effort: options.reasoning } } : {}),
        ...samplingOptions(options, "max_output_tokens"),
        ...(options.tools?.length ? { tools: responseTools(options.tools) } : {}),
        ...(stream ? { stream: true } : {}),
      };
      const response = await client.responses.create(payload, { signal });
      if (!stream) {
        const text = response?.output_text || "";
        if (text) emit({ type: "text-delta", delta: text });
        const toolCalls = (response?.output || []).filter((item) => item?.type === "function_call").map((item) => ({
          id: item.call_id || item.id, name: item.name, arguments: item.arguments || "{}",
        }));
        for (const toolCall of toolCalls) emit({ type: "tool-call", toolCall });
        return { text, toolCalls, usage: response?.usage, finishReason: response?.status, requestId: response?._request_id || response?.id };
      }
      let text = "";
      let completed;
      const toolCalls = [];
      for await (const event of response) {
        if (event?.type === "response.output_text.delta" && event.delta) {
          text += event.delta;
          emit({ type: "text-delta", delta: event.delta });
        } else if (event?.type === "response.completed") {
          completed = event.response;
        } else if (event?.type === "response.output_item.done" && event.item?.type === "function_call") {
          const toolCall = {
            id: event.item.call_id || event.item.id, name: event.item.name, arguments: event.item.arguments || "{}",
          };
          toolCalls.push(toolCall);
          emit({ type: "tool-call", toolCall });
        }
      }
      return {
        text: text || completed?.output_text || "",
        toolCalls,
        usage: completed?.usage,
        finishReason: completed?.status,
        requestId: completed?._request_id || completed?.id,
      };
    },
  },
});
