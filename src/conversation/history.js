/**
 * Selects model-visible history from complete stored conversation history while
 * preserving user/assistant/tool turn groups. Instructions and the current turn
 * are retained independently of prior-history limits.
 *
 * @module conversation/history
 */

/** Estimates message tokens conservatively without requiring a model tokenizer. */
export function estimateMessageTokens(message) {
  const content = typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
  const metadata = JSON.stringify({ tool_calls: message?.toolCalls ?? message?.tool_calls, tool_call_id: message?.toolCallId ?? message?.tool_call_id });
  return Math.ceil((content.length + metadata.length) / 4) + 4;
}

function groupConversation(messages) {
  const instructions = [];
  const turns = [];
  let current;
  for (const message of messages) {
    if (!current && ["system", "developer"].includes(message?.role)) {
      instructions.push(message);
      continue;
    }
    if (message?.role === "user") {
      current = [message];
      turns.push(current);
    } else if (current) {
      current.push(message);
    } else {
      instructions.push(message);
    }
  }
  return { instructions, turns };
}

/**
 * Returns a valid outbound history window and omission diagnostics.
 * `maxTokens` applies to prior turns; instructions/current input remain included.
 */
export function selectHistory(messages, { maxTurns = -1, maxTokens = -1 } = {}) {
  if (!Number.isInteger(maxTurns) || maxTurns < -1 || !Number.isInteger(maxTokens) || maxTokens < -1) {
    throw new RangeError("History limits must be integers greater than or equal to -1.");
  }
  const { instructions, turns } = groupConversation(messages);
  if (!turns.length) return { messages: [...instructions], omittedTurns: 0, estimatedTokens: instructions.reduce((n, m) => n + estimateMessageTokens(m), 0) };
  const current = turns.at(-1);
  let prior = turns.slice(0, -1);
  if (maxTurns === 0) prior = [];
  else if (maxTurns > 0) prior = prior.slice(-maxTurns);
  if (maxTokens === 0) prior = [];
  else if (maxTokens > 0) {
    let used = 0;
    const selected = [];
    for (let index = prior.length - 1; index >= 0; index -= 1) {
      const turn = prior[index];
      const turnTokens = turn.reduce((total, message) => total + estimateMessageTokens(message), 0);
      if (used + turnTokens > maxTokens) break;
      selected.unshift(turn);
      used += turnTokens;
    }
    prior = selected;
  }
  const selectedMessages = [...instructions, ...prior.flat(), ...current];
  return {
    messages: selectedMessages,
    omittedTurns: Math.max(0, turns.length - 1 - prior.length),
    estimatedTokens: selectedMessages.reduce((total, message) => total + estimateMessageTokens(message), 0),
  };
}

