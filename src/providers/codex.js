import { spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { withCodex } from "./codex-rpc.js";

const deviceUrl = "https://auth.openai.com/codex/device";

function openBrowser(url) {
  const [command, ...args] = process.platform === "darwin" ? ["open", url]
    : process.platform === "win32" ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
      : ["xdg-open", url];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  // The manual URL remains on screen even when a desktop opener isn't available.
  child.on("error", () => {});
  child.unref();
}

async function verifyAccount(rpc) {
  const { account } = await rpc.call("account/read", { refreshToken: false });
  if (account?.type !== "chatgpt") {
    throw new Error("Codex sign-in is unavailable. Run /login openai again or /logout openai for API mode.");
  }
}

export function createCodex({
  home = path.resolve(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "amnestic", "codex"),
  connect = withCodex, browse = openBrowser,
} = {}) {
  // This marker records the user's billing choice, even if OAuth later expires.
  const marker = path.join(home, "use-codex");
  const active = () => existsSync(marker);
  const authenticated = (signal, fn) => connect(home, signal, async rpc => {
    await verifyAccount(rpc);
    return fn(rpc);
  });

  async function logins() {
    if (!active()) return [];
    return connect(home, AbortSignal.timeout(15000), async rpc => {
      const { account } = await rpc.call("account/read", { refreshToken: true });
      return account?.type === "chatgpt" ? ["openai"] : [];
    });
  }

  async function login(method, display, signal) {
    const type = method === "Browser" ? "chatgpt" : "chatgptDeviceCode";
    await connect(home, signal, async rpc => {
      const result = await rpc.call("account/login/start", { type });
      if (result.type !== type || !result.loginId) throw new Error("Unexpected Codex login response.");
      if (type === "chatgpt") {
        const url = new URL(result.authUrl);
        if (url.origin !== "https://auth.openai.com") throw new Error("Unexpected OpenAI sign-in address.");
        display("Opening OpenAI in your browser. If it does not open, visit:\n" + url.href);
        browse(url.href);
      } else {
        if (result.verificationUrl !== deviceUrl || !result.userCode) throw new Error("Invalid OpenAI device login response.");
        display(`Visit ${deviceUrl}\nOne-time code: ${result.userCode}\nKeep this code private.`);
      }
      while (true) {
        const { method, params, id } = await rpc.next();
        if (id != null) rpc.decline(id);
        if (method !== "account/login/completed" || params.loginId !== result.loginId) continue;
        if (!params.success) throw new Error("OpenAI login failed or expired. Run /login openai to retry.");
        await verifyAccount(rpc);
        writeFileSync(marker, "chatgpt\n", { mode: 0o600 });
        return;
      }
    });
  }

  async function logout() {
    if (!active() && !existsSync(path.join(home, "auth.json"))) return;
    await connect(home, AbortSignal.timeout(15000), rpc => rpc.call("account/logout"));
    rmSync(marker, { force: true });
  }

  const models = {
    list({ signal } = {}) {
      return authenticated(signal || AbortSignal.timeout(30000), async rpc => {
        let cursor;
        const data = [];
        do {
          const page = await rpc.call("model/list", { cursor, modelProvider: "openai" });
          data.push(...page.data.map(model => ({ id: model.model || model.id })));
          cursor = page.nextCursor;
        } while (cursor);
        return { data };
      });
    },
  };

  async function rateLimits(signal) {
    return authenticated(signal, rpc => rpc.call("account/rateLimits/read", { excludeResetCreditDetails: true }));
  }

  return { active, logins, login, logout, models, rateLimits,
    runCodex: request => authenticated(request.signal, rpc => runTurn(rpc, request)) };
}

function historyItems(messages) {
  const items = [];
  for (const message of messages) {
    if (message.role === "tool") {
      items.push({ type: "function_call_output", call_id: message.toolCallId || message.tool_call_id, output: message.content });
      continue;
    }
    if (message.content) {
      const type = message.role === "assistant" ? "output_text" : "input_text";
      items.push({ type: "message", role: message.role, content: [{ type, text: message.content }] });
    }
    for (const call of message.toolCalls || message.tool_calls || []) {
      const fn = call.function || call;
      items.push({ type: "function_call", call_id: call.id, name: "amnestic_" + fn.name, arguments: fn.arguments });
    }
  }
  return items;
}

async function runTurn(rpc, { model, messages, options, emit, signal }) {
  const tools = new Map((options.tools || []).map(({ function: fn }) => ["amnestic_" + fn.name, fn]));
  const dynamicTools = Array.from(tools, ([name, fn]) => ({
    type: "function", name, description: fn.description, inputSchema: fn.parameters,
  }));
  // Disable native environment access. Local operations must pass Amnestic's policy.
  const { thread, modelProvider } = await rpc.call("thread/start", {
    model: model === "codex-default" ? null : model, modelProvider: "openai",
    ephemeral: true, approvalPolicy: "never", sandbox: "read-only", environments: [],
    config: { web_search: "disabled" }, dynamicTools,
    developerInstructions: "Use only the supplied amnestic_ tools for workspace operations.",
  });
  if (modelProvider !== "openai") throw new Error("Codex did not select the OpenAI provider.");
  const threadId = thread.id;
  const last = messages.at(-1);
  if (last?.role !== "user") throw new Error("Codex needs a user prompt.");
  const items = historyItems(messages.slice(0, -1));
  if (items.length) await rpc.call("thread/inject_items", { threadId, items });
  const { turn } = await rpc.call("turn/start", {
    threadId, ...(options.reasoning ? { effort: options.reasoning } : {}), input: [{ type: "text", text: last.content, text_elements: [] }],
  });
  let text = "", usage, currentItem, contextWindow;
  while (true) {
    const { method, params, id } = await rpc.next();
    if (params?.threadId !== threadId || (params.turnId && params.turnId !== turn.id)) {
      if (id != null) rpc.decline(id);
      continue;
    }
    if (id != null) {
      if (method !== "item/tool/call" || !tools.has(params.tool) || !options.invokeTool) {
        rpc.decline(id);
        continue;
      }
      const call = { id: params.callId, name: tools.get(params.tool).name, arguments: JSON.stringify(params.arguments) };
      emit({ type: "tool-call", toolCall: call });
      signal.throwIfAborted();
      const output = await options.invokeTool(call);
      rpc.reply(id, { success: !output.startsWith("Tool error:"), contentItems: [{ type: "inputText", text: output }] });
    } else if (method === "item/agentMessage/delta") {
      const delta = (currentItem && currentItem !== params.itemId ? "\n" : "") + params.delta;
      currentItem = params.itemId;
      text += delta;
      emit({ type: "text-delta", delta });
    } else if (method === "thread/tokenUsage/updated") {
      usage = params.tokenUsage.total;
      contextWindow = params.tokenUsage.modelContextWindow;
    } else if (method === "turn/completed" && params.turn.id === turn.id) {
      if (params.turn.status !== "completed") throw new Error(params.turn.error?.message || "Codex turn interrupted.");
      return { text, usage, contextWindow, toolCalls: [], finishReason: "completed", requestId: turn.id };
    }
  }
}
