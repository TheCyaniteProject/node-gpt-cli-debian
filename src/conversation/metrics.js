import { selectHistory } from "./history.js";

export function contextStats(messages, config, capacity) {
  const { estimatedTokens, omittedTurns } = selectHistory(messages, config.history);
  const window = capacity || config.contextWindow;
  const budget = window || (config.history.maxTokens > 0 ? config.history.maxTokens : null);
  const label = window ? "context" : "history";
  const percent = budget ? Math.round(1000 * estimatedTokens / budget) / 10 : null;
  return {
    estimatedTokens, omittedTurns, budget, label,
    remaining: budget ? Math.max(0, budget - estimatedTokens) : null,
    meter: budget ? label + " ~" + percent + "%" : "~" + estimatedTokens + " tokens",
  };
}

export function recordUsage(stats, result, price) {
  const u = result.usage || {};
  const input = u.input_tokens ?? u.prompt_tokens ?? u.inputTokens;
  const output = u.output_tokens ?? u.completion_tokens ?? u.outputTokens;
  stats.requests++;
  if (!Number.isFinite(input) || !Number.isFinite(output)) stats.missing++;
  if (Number.isFinite(input)) stats.input += input;
  if (Number.isFinite(output)) stats.output += output;
  if (Number.isFinite(u.cost)) stats.cost += u.cost;
  else if (price && Number.isFinite(input) && Number.isFinite(output)) {
    stats.cost += price.prompt * input + price.completion * output;
    stats.estimated = true;
  } else stats.unpriced++;
}

export function emptyUsage() {
  return { requests: 0, input: 0, output: 0, missing: 0, cost: 0, estimated: false, unpriced: 0 };
}

export function usageReport(stats) {
  const cost = stats.requests === stats.unpriced ? "unavailable" :
    (stats.estimated ? "~" : "") + "$" + stats.cost.toFixed(6) + (stats.unpriced ? " (partial)" : "");
  return [
    "Requests " + stats.requests,
    "Tokens  " + stats.input + " input · " + stats.output + " output · " + (stats.input + stats.output) + " total",
    ...(stats.missing ? [stats.missing + " request(s) missing token counts"] : []),
    "Session cost  " + cost,
  ].join("\n");
}
