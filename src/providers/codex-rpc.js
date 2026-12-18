import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const repair = "Reinstall Amnestic with optional dependencies enabled (npm install --include=optional).";

// Resolve lazily so a missing platform binary only affects OAuth requests.
function runtimeLauncher() {
  try {
    return require.resolve("@openai/codex/bin/codex.js");
  } catch (cause) {
    throw new Error(`Amnestic's OpenAI runtime is missing. ${repair}`, { cause });
  }
}

// One private stdio server per operation. Codex owns OAuth, refresh and storage.
export async function withCodex(home, signal, operation, launch = spawn) {
  signal?.throwIfAborted();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const env = { ...process.env, CODEX_HOME: home };
  for (const key of Object.keys(env)) {
    if (/^(OPENAI_|CODEX_API_KEY|OPENROUTER_API_KEY|LM_STUDIO_API_KEY)/.test(key)) delete env[key];
  }
  const child = launch(process.execPath, [runtimeLauncher(), "app-server", "--listen", "stdio://",
    "-c", 'cli_auth_credentials_store="file"', "-c", 'forced_login_method="chatgpt"'], {
    env, cwd: home, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  const inbox = [];
  let failure, nextId = 1, loginId;
  const send = message => child.stdin.write(JSON.stringify(message) + "\n");
  function fail(error) {
    failure = error.code === "ENOENT"
      ? new Error(`Unable to start Amnestic's OpenAI runtime. ${repair}`)
      : new Error(`Amnestic's OpenAI runtime stopped. ${repair}`);
    lines.close();
  }
  child.once("error", fail);
  child.stdin.on("error", fail);
  async function read() {
    const { done, value } = await iterator.next();
    signal?.throwIfAborted();
    if (done) throw failure || new Error(`Amnestic's OpenAI runtime closed unexpectedly on ${process.platform}-${process.arch}. ${repair}`);
    return JSON.parse(value);
  }
  const rpc = {
    async call(method, params = {}) {
      const id = nextId++;
      send({ method, id, params });
      while (true) {
        const msg = await read();
        if (msg.method || msg.id !== id) { inbox.push(msg); continue; }
        if (msg.error) throw new Error(`Codex ${method} failed: ${msg.error.message}`);
        if (method === "account/login/start") loginId = msg.result.loginId;
        return msg.result;
      }
    },
    async next() { return inbox.shift() ?? await read(); },
    reply(id, result) { send({ id, result }); },
    decline(id) { send({ id, error: { code: -32601, message: "Unsupported client request" } }); },
  };
  function abort() {
    if (loginId && child.stdin.writable) {
      send({ method: "account/login/cancel", id: nextId++, params: { loginId } });
    }
    lines.close();
    child.kill();
  }
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await rpc.call("initialize", {
      clientInfo: { name: "amnestic_cli", title: "Amnestic CLI", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized" });
    return await operation(rpc);
  } finally {
    signal?.removeEventListener("abort", abort);
    lines.close();
    child.stdin.end();
    if (!child.killed) child.kill();
  }
}
