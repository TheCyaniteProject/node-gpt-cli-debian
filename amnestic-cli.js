#! /usr/bin/env node
import { Command, InvalidArgumentError } from "commander";
import fs from "fs";
import readline from "readline";
import path from "path";
import { fileURLToPath } from "url";
import { spawn, spawnSync } from "child_process";
import { DEFAULT_CONFIG, getProjectConfigPath, getUserConfigPath, loadConfig, writeUserConfig } from "./src/config/config.js";
import { PROVIDER_PREFIXES, resolveModel } from "./src/models/resolve-model.js";
import { getModelCapabilities as modelCapabilities } from "./src/models/capabilities.js";
import { selectProtocol } from "./src/protocols/select-protocol.js";
import { createCodex } from "./src/providers/codex.js";
import { createClientFactory } from "./src/providers/client-factory.js";
import { createConversationEngine } from "./src/conversation/engine.js";
import { selectHistory } from "./src/conversation/history.js";
import { readSession, writeSession } from "./src/sessions/session-store.js";
import { listProviderModels, testProviderConnection } from "./src/providers/discovery.js";
import { ToolRegistry } from "./src/tools/registry.js";
import { evaluatePermission } from "./src/tools/policy.js";
import { createOutputWriter, resolveOutputMode } from "./src/cli/output.js";
import { exitCodeForError } from "./src/cli/exit-codes.js";
import { normalizeError } from "./src/errors/normalize-error.js";
import { validateNetworkUrl } from "./src/tools/network-policy.js";
import { askQuestion } from "./src/repl/ask.js";

import { openScreen, useScreen } from "./src/repl/screen.js";
import { createUsageMonitor } from "./src/repl/codex-usage.js";
import { createDisplay } from "./src/repl/display.js";

const program = new Command();
const appConfig = loadConfig();
const codex = createCodex();
const usingCodex = provider => provider === 'openai' && codex.active();
const getModelCapabilities = target => modelCapabilities(target, usingCodex(target.provider)
  ? { protocols: ['responses'], preferredProtocol: 'responses', tools: true, source: 'Codex' }
  : {});
const getProviderClient = createClientFactory({ config: appConfig, codex });
const conversationEngine = createConversationEngine({ config: appConfig, getClient: getProviderClient, capabilityResolver: getModelCapabilities });
let managementCommandHandled = false;
let resumedSessionName;
let defaultCommandPrompt;
let executing = false;

const providerUrl = provider => usingCodex(provider) ? "codex://app-server" : appConfig.providers[provider].baseUrl ||
  process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
const credentials = { openai: 'OPENAI_API_KEY', lmstudio: 'LM_STUDIO_API_KEY', openrouter: 'OPENROUTER_API_KEY' };
const identify = model => resolveModel(model, { defaultProvider: appConfig.defaultProvider, aliases: appConfig.models });

program.command('exec [prompt...]').description('Run a one-shot request using arguments or stdin')
  .action(async words => {
    executing = true;
    if ((!words.length || words.join(' ') === '-') && !process.stdin.isTTY) {
      process.stdin.setEncoding('utf8');
      let input = '';
      for await (const chunk of process.stdin) input += chunk;
      words = [input];
    }
    if (!words.join(' ').trim()) program.error('Provide a prompt or pipe input to amnestic exec.');
    defaultCommandPrompt = words;
  });
program.command('resume <name>').description('Continue a saved session')
  .action(name => { resumedSessionName = name; });

program.command('chat', { isDefault: true })
  .description('Start an interactive chat or send a one-shot prompt')
  .argument('[prompt...]', 'Prompt text')
  .action((words) => { defaultCommandPrompt = words || []; });

function getConfigValue(key) {
  return String(key).split('.').reduce((value, segment) => value?.[segment], appConfig);
}

function assignConfigValue(config, key, rawValue) {
  const segments = String(key).split('.');
  let owner = config;
  for (const segment of segments.slice(0, -1)) {
    owner[segment] = owner[segment] && typeof owner[segment] === 'object' ? owner[segment] : {};
    owner = owner[segment];
  }
  let value = rawValue;
  if (rawValue === 'true') value = true;
  else if (rawValue === 'false') value = false;
  else if (/^-?\d+$/.test(rawValue)) value = Number(rawValue);
  owner[segments.at(-1)] = value;
}

program.command('doctor').description('Check local runtime and configuration health').action(() => {
  managementCommandHandled = true;
  const checks = [
    ['node', Number(process.versions.node.split('.')[0]) >= 20, process.versions.node],
    ['config', true, getUserConfigPath()],
    ['workspace', fs.existsSync(process.cwd()), process.cwd()],
    ['openai credentials', codex.active() || Boolean(process.env.OPENAI_API_KEY), codex.active() ? 'Codex OAuth' : process.env.OPENAI_API_KEY ? 'present' : 'not set'],
    ['openrouter credentials', Boolean(process.env.OPENROUTER_API_KEY), process.env.OPENROUTER_API_KEY ? 'present' : 'not set'],
    ['lmstudio', true, appConfig.providers.lmstudio.baseUrl],
  ];
  for (const [name, ok, detail] of checks) console.log((ok ? 'ok' : 'warn') + '\t' + name + '\t' + detail);
  if (!checks[0][1]) process.exitCode = 2;
});

const inspectRequestCommand = program.command('inspect-request').description('Show a redacted request plan without sending it')
  .option('-m, --model <id>', 'Model or alias', appConfig.defaultModel)
  .option('--protocol <protocol>', 'Protocol override', parseProtocol, appConfig.protocol)
  .action(() => {
    managementCommandHandled = true;
    const commandOptions = { ...inspectRequestCommand.opts(), ...program.opts() };
    const target = resolveModel(commandOptions.model, { defaultProvider: appConfig.defaultProvider, aliases: appConfig.models });
    const capabilities = getModelCapabilities(target);
    const selection = selectProtocol(capabilities, commandOptions.protocol);
    console.log(JSON.stringify({
      provider: target.provider, model: target.model, qualifiedModel: target.qualifiedModel,
      protocol: selection.protocol, protocolReason: selection.reason,
      baseUrlHost: new URL(providerUrl(target.provider)).host,
      history: appConfig.history, tools: appConfig.tools,
    }, null, 2));
  });

const configCommand = program.command('config').description('Inspect user configuration');
configCommand.command('path').action(() => { managementCommandHandled = true; console.log(getUserConfigPath()); });
configCommand.command('get <key>').action((key) => {
  managementCommandHandled = true;
  const value = getConfigValue(key);
  if (value === undefined) { console.error('Unknown configuration key: ' + key); process.exitCode = 2; return; }
  console.log(typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value));
});
configCommand.command('set <key> <value>').action((key, value) => {
  managementCommandHandled = true;
  const next = structuredClone(appConfig);
  assignConfigValue(next, key, value);
  writeUserConfig(next);
  console.log(key + ' updated');
});
configCommand.command('sources').action(() => {
  managementCommandHandled = true;
  const sources = [
    { precedence: 1, source: 'cli', active: process.argv.some((arg) => /^--(model|protocol|deliberate|tools|temperature|max-tokens|session|no-stream)$/.test(arg)) },
    { precedence: 2, source: 'environment', active: ['AMNESTIC_DEFAULT_PROVIDER', 'AMNESTIC_DEFAULT_MODEL', 'AMNESTIC_PROTOCOL', 'OPENROUTER_BASE_URL', 'GPT_DEFAULT_PROVIDER', 'GPT_DEFAULT_MODEL', 'GPT_PROTOCOL', 'LM_STUDIO_BASE_URL'].some((key) => process.env[key] !== undefined) },
    { precedence: 3, source: 'project', path: getProjectConfigPath(), active: fs.existsSync(getProjectConfigPath()) },
    { precedence: 4, source: 'user', path: getUserConfigPath(), active: fs.existsSync(getUserConfigPath()) },
    { precedence: 5, source: 'defaults', active: true },
  ];
  console.log(JSON.stringify(sources, null, 2));
});

const providersCommand = program.command('providers').description('Inspect configured providers');
providersCommand.command('list').action(() => {
  managementCommandHandled = true;
  for (const provider of Object.keys(credentials)) {
    const prefix = PROVIDER_PREFIXES[provider];
    console.log([provider, prefix + ':', appConfig.defaultProvider === provider ? 'default' : 'configured', providerUrl(provider)].join('\t'));
  }
});
providersCommand.command('test <provider>').action(async (providerName) => {
  managementCommandHandled = true;
  const target = resolveModel(String(providerName).toLowerCase() + ':diagnostic', { defaultProvider: appConfig.defaultProvider });
  const provider = target.provider;
  const result = await testProviderConnection({
    provider,
    client: getProviderClient(provider),
    baseUrl: providerUrl(provider),
    credentialPresent: usingCodex(provider) || Boolean(process.env[credentials[provider]]),
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
});

const modelsCommand = program.command('models').description('Inspect configured models');
modelsCommand.command('info <model>').action((model) => {
  managementCommandHandled = true;
  const target = resolveModel(model, { defaultProvider: appConfig.defaultProvider, aliases: appConfig.models });
  console.log(JSON.stringify({ ...target, capabilities: getModelCapabilities(target) }, null, 2));
});
const modelsListCommand = modelsCommand.command('list').option('--provider <provider>', 'Provider to query', appConfig.defaultProvider);
modelsListCommand.action(async () => {
  managementCommandHandled = true;
  const providerName = modelsListCommand.opts().provider;
  const target = resolveModel(String(providerName).toLowerCase() + ':discovery', { defaultProvider: appConfig.defaultProvider });
  const models = await listProviderModels({ provider: target.provider, client: getProviderClient(target.provider) });
  for (const model of models) console.log(model.id);
});

const sessionsCommand = program.command('sessions').description('Inspect stored sessions');
sessionsCommand.command('list').action(() => {
  managementCommandHandled = true;
  const sessions = fs.readdirSync(process.cwd()).filter((name) => name.toLowerCase().endsWith('.gptp')).sort();
  console.log(sessions.length ? sessions.join('\n') : 'No sessions found.');
});
sessionsCommand.command('show <name>').action((name) => {
  managementCommandHandled = true;
  try {
    const filePath = path.resolve(ensureGptpExt(name));
    console.log(JSON.stringify(readSession(filePath), null, 2));
  } catch (error) {
    console.error('Session error: ' + (error?.message || error));
    process.exitCode = 2;
  }
});
sessionsCommand.command('export <name> <file>').action((name, outputFile) => {
  managementCommandHandled = true;
  try {
    const session = readSession(path.resolve(ensureGptpExt(name)));
    fs.writeFileSync(path.resolve(outputFile), JSON.stringify(session, null, 2) + '\n', { mode: 0o600 });
    console.log('Session exported to ' + path.resolve(outputFile));
  } catch (error) {
    console.error('Session export failed: ' + (error?.message || error));
    process.exitCode = 2;
  }
});
sessionsCommand.command('delete <name>').option('--force', 'Confirm deletion').action((name, commandOptions) => {
  managementCommandHandled = true;
  if (!commandOptions.force) {
    console.error('Refusing to delete without --force.');
    process.exitCode = 2;
    return;
  }
  const filePath = path.resolve(ensureGptpExt(name));
  if (!fs.existsSync(filePath)) {
    console.error('Session does not exist: ' + filePath);
    process.exitCode = 2;
    return;
  }
  fs.unlinkSync(filePath);
  console.log('Session deleted: ' + ensureGptpExt(name));
});
sessionsCommand.command('rename <name> <newName>').action((name, newName) => {
  managementCommandHandled = true;
  const source = path.resolve(ensureGptpExt(name));
  const destination = path.resolve(ensureGptpExt(newName));
  if (!fs.existsSync(source)) {
    console.error('Session does not exist: ' + source);
    process.exitCode = 2;
    return;
  }
  if (fs.existsSync(destination)) {
    console.error('Destination session already exists: ' + destination);
    process.exitCode = 2;
    return;
  }
  fs.renameSync(source, destination);
  console.log('Session renamed to ' + ensureGptpExt(newName));
});
sessionsCommand.command('resume <name>').action((name) => {
  resumedSessionName = name;
});
sessionsCommand.command('fork <name> <newName>').action((name, newName) => {
  managementCommandHandled = true;
  const source = path.resolve(ensureGptpExt(name));
  const destination = path.resolve(ensureGptpExt(newName));
  if (fs.existsSync(destination)) {
    console.error('Destination session already exists: ' + destination);
    process.exitCode = 2;
    return;
  }
  try {
    const session = readSession(source);
    writeSession(destination, {
      ...session,
      metadata: {
        ...(session.metadata || {}),
        forkedFrom: path.basename(source),
        forkedAt: new Date().toISOString(),
      },
    });
    console.log('Session forked to ' + ensureGptpExt(newName));
  } catch (error) {
    console.error('Session fork failed: ' + (error?.message || error));
    process.exitCode = 2;
  }
});

function resolveModelTarget(modelId) {
  const target = resolveModel(modelId, {
    defaultProvider: appConfig.defaultProvider,
    aliases: appConfig.models,
  });
  return { ...target, displayModel: target.qualifiedModel, client: getProviderClient(target.provider) };
}

function isLmStudioModel(modelId) {
  return resolveModel(modelId, {
    defaultProvider: appConfig.defaultProvider,
    aliases: appConfig.models,
  }).provider === 'lmstudio';
}

// Configuration helpers for default model persistence
function getConfigDir() {
  return path.dirname(getUserConfigPath());
}

function getConfigPath() {
  return getUserConfigPath();
}

function readConfig() {
  return loadConfig();
}

function writeConfig(cfg) {
  try {
    writeUserConfig(cfg, { filePath: getConfigPath() });
    return true;
  } catch (e) {
    console.error("Failed to write config:", e?.message || e);
    return false;
  }
}

function getDefaultModel() {
  if (usingCodex(appConfig.defaultProvider) && appConfig.defaultModel === DEFAULT_CONFIG.defaultModel) return 'oai:codex-default';
  return appConfig.defaultModel;
}

function getDefaultFallbackReasoning() {
  return appConfig.deliberate === true || appConfig.fallbackReasoning === true;
}

function parseTrueFalse(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new Error('Expected true or false.');
}

function parseOnOff(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'on') return true;
  if (v === 'off') return false;
  throw new Error('Expected on or off.');
}

function parseProtocol(value) {
  const protocol = String(value || '').trim().toLowerCase();
  if (['auto', 'responses', 'chat-completions', 'completions'].includes(protocol)) return protocol;
  throw new InvalidArgumentError('Expected auto, responses, chat-completions, or completions.');
}

await program
  .name('amnestic')
  .description('Amnestic CLI · OpenAI, LM Studio and OpenRouter')
  .option('-i, --in <filepath>', 'Input file passed with prompt')
  .option('-o, --out <filepath>', 'Response output (will still print)')
  .option('-r, --role <message>', 'Add system message before the prompt')
  .option('-d, --dev', 'Append prompt with dev rules for output')
  .option('-m, --model <id>', 'Model or alias (oai:ID, lms:ID, opr:vendor/ID)', getDefaultModel())
  .option('--protocol <protocol>', 'API protocol: auto, responses, chat-completions, or completions', parseProtocol, appConfig.protocol)
  .option('--set-default-model <id>', 'Set and save the default model, then exit')
  .option('--deliberate', 'Use an additional planning request before answering', getDefaultFallbackReasoning())
  .option('--tools <true/false>', 'Enable or disable tool-calling in interactive chat', parseTrueFalse, true)
  .option('-t, --temperature <number>', 'Sampling temperature (0-2)', (v) => parseFloat(v))
  .option('--max-tokens <number>', 'Max output tokens', (v) => parseInt(v, 10))
  .option('-q, --quiet', 'Will not print response')
  .option('--raw', 'Print answer text only')
  .option('--json', 'Print one structured result object')
  .option('--jsonl', 'Print normalized streaming events')
  .option('-s, --session <project>', 'Save/load chat history to project file')
  .option('-I, --interactive', 'Start interactive chat REPL')
  .option('--update', 'Run ./installer/update.sh and exit')
  .option('--no-alt-screen', 'Keep interactive chat in the terminal scrollback')
  .option('--no-stream', 'Disable streaming output')
  .parseAsync().catch(error => program.error(error.message));

const options = program.opts();
if (!executing && !options.session && defaultCommandPrompt?.length === 1 && /\.gptp$/i.test(defaultCommandPrompt[0])) {
  [resumedSessionName] = defaultCommandPrompt;
}
const prompt = resumedSessionName ? undefined : defaultCommandPrompt?.join(' ');
let outputMode;
try {
  outputMode = resolveOutputMode(options);
} catch (error) {
  console.error('Usage error: ' + error.message);
  process.exit(2);
}

let fileData = "";
if (options.in) {
  try {
    fileData = fs.readFileSync(options.in, 'utf8');
  } catch (e) {
    console.log(e);
    process.exit(1);
  }
}

let chatHistory = [];
let todoList = [];
let debugEnabled = false;
let logging = { enabled: false, file: path.join(process.cwd(), 'amnestic-tools.log') };
let diffPreview = { enabled: true, thresholdLines: 0, maxLines: 400 };
const modelEndpointOverrides = new Map();
const endpointSwitchNotified = new Set();

// Resolve project directory from current file location
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function runUpdateAndExit() {
  const scriptPath = path.join(__dirname, 'installer', 'update.sh');
  if (!fs.existsSync(scriptPath)) {
    console.error(`Update script not found at ${scriptPath}`);
    process.exit(1);
  }

  const shell = process.platform === 'win32' ? 'bash' : 'bash';
  const proc = spawn(shell, [scriptPath], { cwd: __dirname, stdio: 'inherit' });
  proc.on('error', (err) => {
    console.error(`Failed to launch update script: ${err?.message || err}`);
    process.exit(1);
  });
  proc.on('close', (code) => {
    process.exit(code ?? 0);
  });
}

// Determine session file: enforce .gptp extension and auto-detect in CWD
function ensureGptpExt(name) {
  return /\.gptp$/i.test(name) ? name : name + '.gptp';
}

function findCwdSessionFile() {
  try {
    const files = fs.readdirSync(process.cwd()).filter(f => f.toLowerCase().endsWith('.gptp'));
    if (files.length === 1) return files[0];
    if (files.length > 1) {
      console.error(`Multiple sessions found; none was selected. Use --session <name>.`);
    }
  } catch (_) {}
  return undefined;
}

let sessionFile = undefined;
if (resumedSessionName) {
  sessionFile = ensureGptpExt(resumedSessionName);
} else if (options.session) {
  sessionFile = ensureGptpExt(options.session);
} else if (!executing && !managementCommandHandled) {
  const auto = findCwdSessionFile();
  if (auto) {
    sessionFile = auto;
    console.error(`Using session: ${sessionFile}`);
  }
}

if (sessionFile && (resumedSessionName || fs.existsSync(sessionFile))) {
  try {
    const parsed = readSession(sessionFile);
    const { model, provider, protocol } = parsed.metadata || {};
    if (program.getOptionValueSource('model') === 'default' && typeof model === 'string' && model.trim()) {
      options.model = resolveModel(model, {
        defaultProvider: provider || appConfig.defaultProvider,
        aliases: appConfig.models,
      }).qualifiedModel;
    }
    if (program.getOptionValueSource('protocol') === 'default' &&
        ['auto', 'responses', 'chat-completions', 'completions'].includes(protocol)) {
      options.protocol = protocol;
    }
    chatHistory = parsed.messages;
    todoList = parsed.todo;
    if (parsed.settings?.diffPreview && typeof parsed.settings.diffPreview === 'object') {
      const storedDiff = parsed.settings.diffPreview;
        diffPreview = {
          enabled: typeof storedDiff.enabled === 'boolean' ? storedDiff.enabled : diffPreview.enabled,
          thresholdLines: Number.isInteger(storedDiff.thresholdLines) ? storedDiff.thresholdLines : diffPreview.thresholdLines,
          maxLines: Number.isInteger(storedDiff.maxLines) ? storedDiff.maxLines : diffPreview.maxLines,
        };
    }
  } catch (e) {
    console.error(`Unable to load session: ${e?.message || e}`);
    process.exitCode = 1;
    if (resumedSessionName) process.exit(1);
    sessionFile = undefined;
  }
}

async function saveSession() {
  if (sessionFile) {
    const target = resolveModel(options.model, { defaultProvider: appConfig.defaultProvider, aliases: appConfig.models });
    writeSession(sessionFile, {
      version: 1,
      messages: chatHistory,
      todo: todoList,
      settings: { diffPreview },
      metadata: {
        provider: target.provider,
        model: target.qualifiedModel,
        protocol: options.protocol,
        updatedAt: new Date().toISOString(),
      },
    });
  }
}

// Simple terminal spinner for waiting states
function createSpinner(text = 'Working', screen) {
  if (screen) return { start() { return this; }, stop() {} };
  const frames = Array.from('⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏');
  let i = 0;
  let timer = null;
  let lastLen = 0;
  const enabled = process.stdout.isTTY && !options.quiet && outputMode === 'human';
  function draw(frame) {
    const msg = text ? `${text} ${frame}` : frame;
    // Clear entire line to avoid leftover characters and races
    process.stdout.write(`\x1b[2K\r${msg}`);
    lastLen = msg.length;
  }
  return {
    start(interval = 120) {
      if (!enabled || timer) return this;
      draw(frames[0]);
      timer = setInterval(() => {
        i = (i + 1) % frames.length;
        draw(frames[i]);
      }, interval);
      return this;
    },
    stop(clearLine = true) {
      if (!enabled || !timer) return;
      clearInterval(timer);
      timer = null;
      if (clearLine) {
        // Erase entire line and return cursor to start
        process.stdout.write(`\x1b[2K\r`);
        lastLen = 0;
      }
    }
  };
}

function buildUserContent(text) {
  const base = (options.in ? fileData + "\n" : "") + text;
  return base + (options.dev ? "\nDon't respond with anything other than code. Don't include any markdown." : "");
}

function isReasoningModel(model) {
  const m = String(model || '').toLowerCase();
  if (!m) return false;
  if (/\bo[134](?:\b|[-_])/i.test(m)) return true;
  if (m.startsWith('gpt-5')) return true;
  if (m.includes('reason')) return true;
  return false;
}

function formatAssistantOutputForConsole(text, reasoningNotes = '', includeReasoning = true) {
  return String(text || '');
}

function printReasoningAsSoonAsReady(reasoningNotes = '') {
  const notes = String(reasoningNotes || '').trim();
  return false;
}

function getFallbackReasoningStateLabel() {
  if (!options.deliberate) return 'off';
  return isReasoningModel(options.model) ? 'on (inactive for reasoning model)' : 'on';
}

function decodeHtmlEntities(input) {
  return String(input || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    });
}

function stripHtml(input) {
  return decodeHtmlEntities(String(input || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function htmlToTextBlob(html) {
  const clean = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(clean).replace(/\s+/g, ' ').trim();
}

function extractHtmlTitle(html) {
  const m = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? stripHtml(m[1]).trim() : '';
}

async function fetchUrlContent(url, { timeoutMs = 10000, maxChars = 12000, includeHtml = false } = {}) {
  const target = String(url || '').trim();
  try { await validateNetworkUrl(target); }
  catch (error) { return { ok: false, error: error.message, url: target }; }

  const timeout = Math.min(Math.max(Number(timeoutMs) || 10000, 1000), 30000);
  const limit = Math.min(Math.max(Number(maxChars) || 12000, 500), 200000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const headers = { 'accept-language': 'en-US,en;q=0.9', 'user-agent': 'amnestic-cli/1.0' };

  try {
    const res = await fetch(target, { signal: controller.signal, headers, redirect: 'follow' });
    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    const finalUrl = res.url || target;
    await validateNetworkUrl(finalUrl);

    if (!res.ok) {
      return {
        ok: false,
        error: `HTTP ${res.status}`,
        status: res.status,
        url: target,
        finalUrl,
        contentType,
      };
    }

    const isTextLike =
      contentType.includes('text/') ||
      contentType.includes('application/json') ||
      contentType.includes('application/xml') ||
      contentType.includes('application/xhtml') ||
      contentType.includes('application/javascript');

    if (!isTextLike) {
      return {
        ok: false,
        error: `Unsupported content type: ${contentType || 'unknown'}`,
        status: res.status,
        url: target,
        finalUrl,
        contentType,
      };
    }

    const raw = await res.text();
    const isHtml = contentType.includes('text/html') || contentType.includes('application/xhtml');
    const textContent = isHtml ? htmlToTextBlob(raw) : raw.replace(/\s+/g, ' ').trim();
    const content = textContent.slice(0, limit);
    const title = isHtml ? extractHtmlTitle(raw) : '';

    const out = {
      ok: true,
      url: target,
      finalUrl,
      status: res.status,
      contentType,
      title,
      content,
      contentChars: content.length,
      truncated: textContent.length > content.length,
    };

    if (includeHtml && isHtml) {
      out.html = raw.slice(0, Math.min(limit * 2, 300000));
      out.htmlTruncated = raw.length > out.html.length;
    }
    return out;
  } catch (e) {
    return { ok: false, error: e?.message || String(e), url: target };
  } finally {
    clearTimeout(timer);
  }
}

function resolveDuckDuckGoHref(href) {
  const raw = String(href || '').trim();
  if (!raw) return '';
  if (raw.startsWith('/l/?')) {
    try {
      const u = new URL(`https://duckduckgo.com${raw}`);
      const target = u.searchParams.get('uddg');
      if (target) return decodeURIComponent(target);
    } catch (_) {}
  }
  if (raw.startsWith('//')) return `https:${raw}`;
  if (raw.startsWith('/')) return `https://duckduckgo.com${raw}`;
  return raw;
}

async function runWebSearch(query, { maxResults = 5, timeoutMs = 10000, maxPages = 3, maxContentChars = 3000 } = {}) {
  const q = String(query || '').trim();
  const max = Math.min(Math.max(Number(maxResults) || 5, 1), 10);
  const timeout = Math.min(Math.max(Number(timeoutMs) || 10000, 1000), 30000);
  const pagesToFetch = Math.min(Math.max(Number(maxPages) || 3, 0), 5);
  const contentLimit = Math.min(Math.max(Number(maxContentChars) || 3000, 500), 12000);
  if (!q) return { query: q, results: [], error: 'Missing query.' };

  const seen = new Set();
  const results = [];
  const addResult = (item) => {
    if (!item || !item.url) return;
    const key = item.url.trim();
    if (!key || seen.has(key) || results.length >= max) return;
    seen.add(key);
    results.push(item);
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const headers = { 'accept-language': 'en-US,en;q=0.9', 'user-agent': 'amnestic-cli/1.0' };

  const fetchResultContent = async (url) => {
    const res = await fetchUrlContent(url, { timeoutMs: timeout, maxChars: contentLimit, includeHtml: false });
    return res?.ok ? String(res.content || '') : '';
  };

  try {
    const apiUrl = new URL('https://api.duckduckgo.com/');
    apiUrl.searchParams.set('q', q);
    apiUrl.searchParams.set('format', 'json');
    apiUrl.searchParams.set('no_redirect', '1');
    apiUrl.searchParams.set('no_html', '1');
    apiUrl.searchParams.set('skip_disambig', '1');

    try {
      const r = await fetch(apiUrl, { signal: controller.signal, headers });
      if (r.ok) {
        const data = await r.json();
        if (data?.AbstractURL && data?.AbstractText) {
          addResult({
            title: data.Heading || 'DuckDuckGo Instant Answer',
            url: data.AbstractURL,
            snippet: String(data.AbstractText).trim(),
            source: 'instant_answer'
          });
        }

        const ingestTopics = (topics) => {
          if (!Array.isArray(topics) || results.length >= max) return;
          for (const t of topics) {
            if (results.length >= max) break;
            if (Array.isArray(t?.Topics)) {
              ingestTopics(t.Topics);
            } else if (t?.FirstURL && t?.Text) {
              addResult({
                title: String(t.Text).split(' - ')[0].trim() || t.FirstURL,
                url: String(t.FirstURL),
                snippet: String(t.Text).trim(),
                source: 'related_topic'
              });
            }
          }
        };

        ingestTopics(data?.RelatedTopics);
      }
    } catch (_) {
      // Continue with HTML fallback.
    }

    if (results.length < max) {
      const htmlUrl = `https://duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
      const r = await fetch(htmlUrl, { signal: controller.signal, headers });
      if (r.ok) {
        const html = await r.text();
        const anchorRe = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
        let m;
        while ((m = anchorRe.exec(html)) && results.length < max) {
          const url = resolveDuckDuckGoHref(m[1]);
          if (!url || seen.has(url)) continue;

          const title = stripHtml(m[2]);
          const tail = html.slice(m.index, m.index + 1200);
          const snippetMatch = tail.match(/class="result__snippet"[^>]*>([\s\S]*?)<\//);
          const snippet = snippetMatch ? stripHtml(snippetMatch[1]) : '';

          addResult({
            title: title || url,
            url,
            snippet,
            source: 'web'
          });
        }
      }
    }

    if (pagesToFetch > 0 && results.length > 0) {
      const targets = results.slice(0, pagesToFetch);
      await Promise.all(targets.map(async (item) => {
        item.content = await fetchResultContent(item.url);
      }));
    }

    const contentBlob = results.map((item, i) => {
      const lines = [
        `[${i + 1}] ${item.title || ''}`,
        `URL: ${item.url || ''}`,
        `Snippet: ${item.snippet || ''}`,
      ];
      if (item.content) lines.push(`Content: ${item.content}`);
      return lines.join('\n');
    }).join('\n\n---\n\n');

    return {
      query: q,
      engine: 'duckduckgo',
      results,
      count: results.length,
      contentBlob,
      contentBlobChars: contentBlob.length,
    };
  } catch (e) {
    return { query: q, engine: 'duckduckgo', results, count: results.length, error: e?.message || String(e) };
  } finally {
    clearTimeout(timer);
  }
}

function toChatMessages() {
  // Preserve tool call metadata for Chat Completions API
  return chatHistory.map((m) => {
    const base = { role: m.role, content: m.content };
    if (m.role === 'assistant' && m.tool_calls) {
      base.tool_calls = m.tool_calls;
    }
    if (m.role === 'tool' && m.tool_call_id) {
      base.tool_call_id = m.tool_call_id;
    }
    if (m.role === 'assistant' && m.toolCalls) base.toolCalls = m.toolCalls;
    if (m.role === 'tool' && m.toolCallId) base.toolCallId = m.toolCallId;
    return base;
  });
}

function inferEndpointFromModel(model) {
  const target = resolveModel(model, {
    defaultProvider: appConfig.defaultProvider,
    aliases: appConfig.models,
  });
  const capabilities = getModelCapabilities(target);
  const selection = selectProtocol(capabilities, options.protocol);
  if (selection.protocol === 'chat-completions') return 'chat';
  return selection.protocol;
}

function getEndpointForModel(model) {
  if (identify(model).provider !== 'openai') return inferEndpointFromModel(model);
  return modelEndpointOverrides.get(model) || inferEndpointFromModel(model);
}

function rememberEndpointForModel(model, endpoint, reason) {
  if (isLmStudioModel(model)) return;
  modelEndpointOverrides.set(model, endpoint);
  const key = `${model}|${endpoint}`;
  if (!endpointSwitchNotified.has(key)) {
    endpointSwitchNotified.add(key);
    if (!options.quiet) {
      const endpointPath = endpoint === 'chat' ? 'chat/completions' : (endpoint === 'completions' ? 'completions' : 'responses');
      console.error(`[Auto-detected endpoint] model=${model} -> /v1/${endpointPath} (${reason})`);
    }
  }
}

function shouldFallbackToCompletions(err) {
  const msg = String(err?.message || '').toLowerCase();
  return err?.status === 404 && msg.includes('not a chat model') && msg.includes('v1/chat/completions');
}

function shouldFallbackToChat(err) {
  const msg = String(err?.message || '').toLowerCase();
  return err?.status === 404 && msg.includes('v1/completions') && msg.includes('not supported');
}

function shouldFallbackToResponses(err) {
  const msg = String(err?.message || '').toLowerCase();
  const genericServerFailure = err?.status === 500 && msg.includes('server had an error while processing your request');
  const unsupportedCompletions = err?.status === 404 && msg.includes('v1/completions') && msg.includes('not supported');
  return genericServerFailure || unsupportedCompletions;
}

function buildCompletionPrompt(messages) {
  const lines = [];
  for (const m of messages) {
    if (typeof m?.content !== 'string' || !m.content.trim()) continue;
    let role = 'User';
    if (m.role === 'system') role = 'System';
    else if (m.role === 'assistant') role = 'Assistant';
    else if (m.role === 'tool') role = 'Tool';
    lines.push(`${role}: ${m.content}`);
  }
  return `${lines.join('\n\n')}\n\nAssistant:`;
}

function requestSamplingOptions() {
  return {
    temperature: typeof options.temperature === 'number' && !Number.isNaN(options.temperature) ? options.temperature : undefined,
    max_tokens: typeof options.maxTokens === 'number' && !Number.isNaN(options.maxTokens) ? options.maxTokens : undefined,
  };
}

async function requestChatCompletion({ model, messages, stream = false, tools, requestOptions }) {
  const target = resolveModelTarget(model);
  return await target.client.chat.completions.create({
    model: target.model,
    messages,
    tools,
    ...requestSamplingOptions(),
    ...(stream ? { stream: true } : {}),
  }, requestOptions);
}

async function requestTextCompletion({ model, messages, stream = false, requestOptions }) {
  const target = resolveModelTarget(model);
  return await target.client.completions.create({
    model: target.model,
    prompt: buildCompletionPrompt(messages),
    ...requestSamplingOptions(),
    ...(stream ? { stream: true } : {}),
  }, requestOptions);
}

async function requestResponseApi({ model, messages, input, tools, previousResponseId, requestOptions }) {
  const target = resolveModelTarget(model);
  const responseTools = Array.isArray(tools)
    ? tools.map((tool) => {
        if (tool?.type === 'function' && tool?.function?.name) {
          return {
            type: 'function',
            name: tool.function.name,
            description: tool.function.description,
            parameters: tool.function.parameters,
          };
        }
        return tool;
      })
    : undefined;

  const payload = {
    model: target.model,
    input: input !== undefined ? input : messages
      .filter((message) => ['system', 'developer', 'user', 'assistant'].includes(message?.role))
      .map((message) => ({ role: message.role, content: String(message.content || '') })),
    temperature: typeof options.temperature === 'number' && !Number.isNaN(options.temperature) ? options.temperature : undefined,
    max_output_tokens: typeof options.maxTokens === 'number' && !Number.isNaN(options.maxTokens) ? options.maxTokens : undefined,
    ...(Array.isArray(responseTools) && responseTools.length ? { tools: responseTools } : {}),
    ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
  };
  return await target.client.responses.create(payload, requestOptions);
}

function shouldUseTwoPassFallbackReasoning(model) {
  return options.deliberate && !isReasoningModel(model);
}

function injectSystemMessage(messages, message) {
  if (!message) return messages;
  const next = Array.isArray(messages) ? [...messages] : [];
  let insertAt = 0;
  while (insertAt < next.length && next[insertAt]?.role === 'system') insertAt += 1;
  next.splice(insertAt, 0, message);
  return next;
}

async function requestPlainModelText({ model, messages, requestOptions }) {
  let endpoint = getEndpointForModel(model);

  while (true) {
    try {
      if (endpoint === 'chat') {
        const completion = await requestChatCompletion({ model, messages, stream: false, requestOptions });
        return { text: (completion?.choices?.[0]?.message?.content || '').trim(), endpoint };
      }
      if (endpoint === 'completions') {
        const completion = await requestTextCompletion({ model, messages, stream: false, requestOptions });
        return { text: (completion?.choices?.[0]?.text || '').trim(), endpoint };
      }
      const response = await requestResponseApi({ model, messages, requestOptions });
      return { text: (response?.output_text || '').trim(), endpoint };
    } catch (err) {
      if (options.protocol === 'auto' && identify(model).provider === 'openai' && endpoint === 'chat' && shouldFallbackToCompletions(err)) {
        rememberEndpointForModel(model, 'completions', 'chat endpoint rejected this model');
        endpoint = 'completions';
        continue;
      }
      if (options.protocol === 'auto' && identify(model).provider === 'openai' && endpoint === 'completions' && shouldFallbackToChat(err)) {
        rememberEndpointForModel(model, 'chat', 'completions endpoint rejected this model');
        endpoint = 'chat';
        continue;
      }
      if (options.protocol === 'auto' && identify(model).provider === 'openai' && endpoint === 'completions' && shouldFallbackToResponses(err)) {
        rememberEndpointForModel(model, 'responses', 'completions endpoint failed; using responses API');
        endpoint = 'responses';
        continue;
      }
      throw err;
    }
  }
}

async function maybeGenerateFallbackReasoningMessage({ model, messages, requestOptions }) {
  if (!shouldUseTwoPassFallbackReasoning(model)) return { message: null, notes: '' };

  const reasoningPrompt = {
    role: 'system',
    content: [
      'Think step by step about the user request.',
      'Return short reasoning notes only. Do not answer the user directly.',
    ].join('\n'),
  };

  const reasoningMessages = injectSystemMessage(messages, reasoningPrompt);
  const reasoningResult = await conversationEngine.run({
    model,
    messages: reasoningMessages,
    protocol: options.protocol,
    stream: false,
    signal: requestOptions?.signal,
    options: { temperature: options.temperature, maxTokens: options.maxTokens },
  });
  const reasoningNotes = reasoningResult.text;
  const notes = String(reasoningNotes || '').trim();
  if (!notes) return { message: null, notes: '' };

  return {
    message: {
      role: 'system',
      content: `Use these reasoning notes to answer the user.\n\n${notes}`,
    },
    notes,
  };
}

function getResponseToolCalls(response) {
  const outputItems = Array.isArray(response?.output) ? response.output : [];
  return outputItems.filter((item) => item?.type === 'function_call' && typeof item?.name === 'string');
}

async function legacyChatOnce(userInput) {
  if (options.role && !chatHistory.some(m => m.role === 'system')) {
    chatHistory.push({ role: 'system', content: options.role });
  }

  // Add the prompt to chat history
  chatHistory.push({ role: 'user', content: buildUserContent(userInput) });

  try {
    const model = options.model;
    const historyWindow = selectHistory(toChatMessages(), appConfig.history);
    const baseMessages = historyWindow.messages;
    const fallbackReasoning = await maybeGenerateFallbackReasoningMessage({
      model,
      messages: baseMessages,
    });
    const fallbackReasoningMessage = fallbackReasoning?.message || null;
    const fallbackReasoningNotes = fallbackReasoning?.notes || '';
    const reasoningPrintedEarly = printReasoningAsSoonAsReady(fallbackReasoningNotes);
    const messages = injectSystemMessage(baseMessages, fallbackReasoningMessage);
    let endpoint = getEndpointForModel(model);

    const streamingEnabled = options.stream && !options.dev && !options.showReasoning; // disable streaming when formatting visible reasoning output
    if (streamingEnabled) {
      // Stream tokens as they arrive
      const spinner = createSpinner().start();
      let stream;
      let response;
      try {
        if (endpoint === 'chat') {
          stream = await requestChatCompletion({ model, messages, stream: true });
        } else if (endpoint === 'completions') {
          stream = await requestTextCompletion({ model, messages, stream: true });
        } else {
          // Responses API path currently uses non-streaming output in this CLI.
          response = await requestResponseApi({ model, messages });
        }
      } catch (err) {
        if (options.protocol === 'auto' && identify(model).provider === 'openai' && endpoint === 'chat' && shouldFallbackToCompletions(err)) {
          rememberEndpointForModel(model, 'completions', 'chat endpoint rejected this model');
          endpoint = 'completions';
          try {
            stream = await requestTextCompletion({ model, messages, stream: true });
          } catch (e2) {
            if (shouldFallbackToResponses(e2)) {
              rememberEndpointForModel(model, 'responses', 'completions endpoint failed; using responses API');
              endpoint = 'responses';
              response = await requestResponseApi({ model, messages });
            } else {
              throw e2;
            }
          }
        } else if (options.protocol === 'auto' && identify(model).provider === 'openai' && endpoint === 'completions' && shouldFallbackToChat(err)) {
          rememberEndpointForModel(model, 'chat', 'completions endpoint rejected this model');
          endpoint = 'chat';
          stream = await requestChatCompletion({ model, messages, stream: true });
        } else if (options.protocol === 'auto' && identify(model).provider === 'openai' && endpoint === 'completions' && shouldFallbackToResponses(err)) {
          rememberEndpointForModel(model, 'responses', 'completions endpoint failed; using responses API');
          endpoint = 'responses';
          response = await requestResponseApi({ model, messages });
        } else {
          throw err;
        }
      }

      if (endpoint === 'responses') {
        spinner.stop();
        let reply = (response?.output_text || '').trim();
        if (options.dev) {
          reply = reply
            .replace(/^```[a-zA-Z0-9_-]*\s*\n?/, '')
            .replace(/\n?```$/, '');
        }
        if (!options.quiet) console.log(formatAssistantOutputForConsole(reply, fallbackReasoningNotes, !reasoningPrintedEarly));
        chatHistory.push({ role: 'assistant', content: reply });
        await saveSession();
        if (options.out) fs.writeFileSync(options.out, reply);
        return;
      }

      let reply = '';
      let gotFirst = false;
      for await (const part of stream) {
        const delta = endpoint === 'chat'
          ? (part.choices?.[0]?.delta?.content || '')
          : (part.choices?.[0]?.text || '');
        if (!gotFirst && delta) {
          // Ensure spinner is cleared before first token prints
          spinner.stop();
          process.stdout.write('\x1b[2K\r');
          gotFirst = true;
        }
        reply += delta;
        if (!options.quiet && delta) process.stdout.write(delta);
      }
      // Ensure spinner is stopped. Do not clear if we already printed tokens.
      spinner.stop(!gotFirst);
      if (!options.quiet) process.stdout.write('\n');

      // Save the assistant's reply to chat history
      chatHistory.push({ role: 'assistant', content: reply.trim() });
      await saveSession();
      if (options.out) fs.writeFileSync(options.out, reply.trim());
    } else {
      // Non-streaming path
      const spinner = createSpinner().start();
      let completion;
      let response;
      try {
        if (endpoint === 'chat') {
          completion = await requestChatCompletion({ model, messages, stream: false });
        } else if (endpoint === 'completions') {
          completion = await requestTextCompletion({ model, messages, stream: false });
        } else {
          response = await requestResponseApi({ model, messages });
        }
      } catch (err) {
        if (options.protocol === 'auto' && identify(model).provider === 'openai' && endpoint === 'chat' && shouldFallbackToCompletions(err)) {
          rememberEndpointForModel(model, 'completions', 'chat endpoint rejected this model');
          endpoint = 'completions';
          try {
            completion = await requestTextCompletion({ model, messages, stream: false });
          } catch (e2) {
            if (shouldFallbackToResponses(e2)) {
              rememberEndpointForModel(model, 'responses', 'completions endpoint failed; using responses API');
              endpoint = 'responses';
              response = await requestResponseApi({ model, messages });
            } else {
              throw e2;
            }
          }
        } else if (options.protocol === 'auto' && identify(model).provider === 'openai' && endpoint === 'completions' && shouldFallbackToChat(err)) {
          rememberEndpointForModel(model, 'chat', 'completions endpoint rejected this model');
          endpoint = 'chat';
          completion = await requestChatCompletion({ model, messages, stream: false });
        } else if (options.protocol === 'auto' && identify(model).provider === 'openai' && endpoint === 'completions' && shouldFallbackToResponses(err)) {
          rememberEndpointForModel(model, 'responses', 'completions endpoint failed; using responses API');
          endpoint = 'responses';
          response = await requestResponseApi({ model, messages });
        } else {
          throw err;
        }
      }
      spinner.stop();
      let reply = endpoint === 'chat'
        ? (completion.choices?.[0]?.message?.content || '').trim()
        : (endpoint === 'completions' ? (completion.choices?.[0]?.text || '').trim() : (response?.output_text || '').trim());

      // If dev mode, strip code fences for script-friendly output
      if (options.dev) {
        reply = reply
          .replace(/^```[a-zA-Z0-9_-]*\s*\n?/, '')
          .replace(/\n?```$/, '');
      }

      if (!options.quiet) console.log(formatAssistantOutputForConsole(reply, fallbackReasoningNotes, !reasoningPrintedEarly));
      chatHistory.push({ role: 'assistant', content: reply });
      await saveSession();
      if (options.out) fs.writeFileSync(options.out, reply);
    }
  } catch (err) {
    console.error('Error:', err?.message || err);
    process.exitCode = 1;
  }
}

async function chatOnce(userInput, screen) {
  const stdout = screen || process.stdout;
  const console = screen?.console || globalThis.console;
  const controller = new AbortController();
  screen?.setCancel(() => controller.abort());
  if (options.role && !chatHistory.some((message) => message.role === 'system')) {
    chatHistory.push({ role: 'system', content: options.role });
  }
  chatHistory.push({ role: 'user', content: buildUserContent(userInput) });

  const spinner = createSpinner("Working", screen).start();
  const outputWriter = createOutputWriter({ mode: outputMode, stdout });
  let printedDelta = false;
  try {
    const baseMessages = toChatMessages();
    const fallbackReasoning = await maybeGenerateFallbackReasoningMessage({
      model: options.model,
      messages: baseMessages,
      requestOptions: { signal: controller.signal },
    });
    const fallbackReasoningNotes = fallbackReasoning?.notes || '';
    const reasoningPrintedEarly = printReasoningAsSoonAsReady(fallbackReasoningNotes);
    const messages = injectSystemMessage(baseMessages, fallbackReasoning?.message || null);
    const streamingEnabled = options.stream && !options.dev && outputMode !== 'json';
    const result = await conversationEngine.run({
      model: options.model,
      messages,
      protocol: options.protocol,
      stream: streamingEnabled,
      signal: controller.signal,
      options: {
        temperature: options.temperature,
        maxTokens: options.maxTokens,
      },
      onEvent(event) {
        if (options.quiet) return;
        if (event.type === 'text-delta' && streamingEnabled && !printedDelta && outputMode !== 'jsonl') {
          spinner.stop();
          printedDelta = true;
        }
        if (streamingEnabled) outputWriter.event(event);
      },
    });
    spinner.stop(!printedDelta);
    let reply = String(result.text || '').trim();
    if (options.dev) {
      reply = reply.replace(/^```[a-zA-Z0-9_-]*\s*\n?/, '').replace(/\n?```$/, '');
    }
    if (!options.quiet) {
      if (outputMode === 'json') outputWriter.result({ ...result, text: reply });
      else if (!streamingEnabled) outputWriter.result({ ...result, text: reply });
      else if (outputMode !== 'jsonl') stdout.write('\n');
    }
    chatHistory.push({ role: 'assistant', content: reply });
    await saveSession();
    if (options.out) fs.writeFileSync(options.out, reply);
  } catch (error) {
    spinner.stop();
    if (printedDelta && screen) stdout.write('\n');
    if (controller.signal.aborted) { console.log('[Cancelled]'); return; }
    console.error(`Error [${error.category || 'internal'}]: ${error.message || error}`);
    if (error.action) console.error(error.action);
    process.exitCode = exitCodeForError(error);
  } finally {
    screen?.setCancel(null);
  }
}

function interactiveModelLabel() {
  const target = identify(options.model);
  return target.qualifiedModel + (usingCodex(target.provider) ? ' · Codex' : '');
}

async function startInteractive() {
  const showCodexUsage = () => usingCodex(identify(options.model).provider);
  const usage = createUsageMonitor(codex, () => screen?.redraw());
  const status = () => ({
    model: interactiveModelLabel(),
    usage: showCodexUsage() ? usage.summary() : null,
    tools: options.tools ? appConfig.tools.permissionMode : 'off',
    directory: process.cwd(),
    session: sessionFile,
  });
  const screen = useScreen(options, outputMode) ? openScreen({ complete: completer, status }) : null;
  if (screen && showCodexUsage()) usage.refresh();
  const timer = screen && setInterval(() => {
    if (showCodexUsage()) usage.refresh(true);
    else usage.clear();
  }, 60000);
  try {
    await interactiveLoop(screen, completer, usage, showCodexUsage);
  } finally {
    clearInterval(timer);
    usage.clear();
    screen?.close();
  }

  function pathCompleter(fragment) {
    try {
      const base = fragment.endsWith('/') ? fragment : path.dirname(fragment);
      const dir = base === '.' || base === '' || base === '/' ? process.cwd() : path.resolve(process.cwd(), base);
      const prefix = fragment.endsWith('/') ? '' : path.basename(fragment);
      const entries = fs.readdirSync(dir, { withFileTypes: true }).map(e => e.name + (e.isDirectory() ? '/' : ''));
      return entries
        .filter(name => name.toLowerCase().startsWith(prefix.toLowerCase()))
        .map(name => (base && base !== '.' && base !== '/' ? path.join(base, name) : name));
    } catch (_) {
      return [];
    }
  }

  function completer(line) {
    const commands = [
      '/login','/logout','/status','/new','/models','/help','/exit','/save','/todo','/perms','/log','/debug','/model','/retry','/edit','/reset','/restart','/clear','/diff'
    ];
    const todoSubs = ['list','add','update','complete','delete'];
    const permsSubs = ['list','clear'];
    const logSubs = ['on','off','set'];
    const debugSubs = ['on','off'];
    const modelSubs = ['oai:', 'lms:', 'opr:', ...Object.keys(appConfig.models), 'set','temp','maxtokens','deliberate','tools','systemmsg','systemclear'];
    const diffSubs = ['on','off','threshold','maxlines'];

    const auth = line.match(/^\/log(?:in|out)\s+(\S*)$/);
    if (auth) {
      const fragment = auth[1];
      return ['openai'.startsWith(fragment) ? ['openai'] : [], fragment];
    }

    // File path completions for /save and /log set
    if (line.startsWith('/save ')) {
      const frag = line.slice(6);
      const hits = pathCompleter(frag);
      return [hits.length ? hits : [], line];
    }
    if (line.startsWith('/log set ')) {
      const frag = line.slice(9);
      const hits = pathCompleter(frag);
      return [hits.length ? hits : [], line];
    }

    if (line.startsWith('/todo ')) {
      const after = line.slice(6);
      const hits = todoSubs.filter(s => s.startsWith(after));
      return [hits.length ? hits.map(h => `/todo ${h}`) : [], line];
    }
    if (line.startsWith('/perms ')) {
      const after = line.slice(7);
      const hits = permsSubs.filter(s => s.startsWith(after));
      return [hits.length ? hits.map(h => `/perms ${h}`) : [], line];
    }
    if (line.startsWith('/log ')) {
      const after = line.slice(5);
      const hits = logSubs.filter(s => s.startsWith(after));
      return [hits.length ? hits.map(h => `/log ${h}`) : [], line];
    }
    if (line.startsWith('/debug ')) {
      const after = line.slice(7);
      const hits = debugSubs.filter(s => s.startsWith(after));
      return [hits.length ? hits.map(h => `/debug ${h}`) : [], line];
    }
    if (line.startsWith('/model ')) {
      const after = line.slice(7);
      const hits = modelSubs.filter(s => s.startsWith(after));
      return [hits.length ? hits.map(h => `/model ${h}`) : [], line];
    }
    if (line.startsWith('/diff ')) {
      const after = line.slice(6);
      const hits = diffSubs.filter(s => s.startsWith(after));
      return [hits.length ? hits.map(h => `/diff ${h}`) : [], line];
    }

    const hits = commands.filter(c => c.startsWith(line));
    return [hits.length ? hits : [], line];
  }

}

async function chooseLoginMethod(ask) {
  while (true) {
    const value = (await ask('OpenAI sign-in  [1] Browser  [2] Code  [q] Cancel › ')).trim().toLowerCase();
    if (['1', 'browser'].includes(value)) return 'Browser';
    if (['2', 'code'].includes(value)) return 'Code';
    if (['q', 'cancel', ''].includes(value)) return null;
  }
}

async function interactiveLoop(screen, completer, usage, showCodexUsage) {
  if (options.role) chatHistory.push({ role: 'system', content: options.role });
  const ui = createDisplay();
  const console = screen?.console || globalThis.console;
  const stdout = screen || process.stdout;
  function showStatus() {
    const target = identify(options.model);
    console.log(ui.card({
      model: target.qualifiedModel,
      directory: process.cwd(),
      session: sessionFile || 'unsaved',
      ...(target.provider === 'openai' ? { auth: codex.active() ? 'Codex OAuth' : 'API key' } : {}),
      ...(showCodexUsage() ? usage.details() : {}),
      protocol: selectProtocol(getModelCapabilities(target), options.protocol).protocol,
      tools: options.tools ? appConfig.tools.permissionMode : 'off',
      turns: chatHistory.filter(m => m.role === 'user').length,
    }));
  }
  if (screen) {
    if (!chatHistory.some(message => message.role === 'user')) {
      console.log('What would you like to work on?\n');
      console.log('  /model    Switch models or providers');
      console.log('  /login    List OAuth logins');
      console.log('  /status   Inspect the current session');
      console.log('  /diff     Review tracked changes\n');
    }
    for (const message of chatHistory) {
      if (message.role === 'user') console.log('› ' + message.content);
      if (message.role === 'assistant' && message.content) console.log('• ' + message.content);
    }
  } else {
    if (showCodexUsage()) await usage.refresh();
    showStatus();
    console.log(ui.dim('  /model to switch  ·  /help for commands  ·  Tab to complete'));
  }
  const rl = screen || readline.createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY), completer });
  const ask = screen?.ask || ((q, askOptions) => askQuestion(rl, q, askOptions));

  // Lazy-load diff library for preview; disable preview if unavailable
  let createTwoFilesPatchFn = null;
  try {
    const mod = await import('diff');
    createTwoFilesPatchFn = mod.createTwoFilesPatch;
  } catch (_) {
    // Best-effort: if missing, keep running without preview
    diffPreview.enabled = false;
  }

  // Define tool specifications for function calling
  const toolDefinitions = [
    {
      type: 'function',
      function: {
        name: 'fetch_url',
        description: 'Fetch a URL and return parsed text content for model consumption.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Absolute http(s) URL to fetch.' },
            timeoutMs: { type: 'number', description: 'Optional network timeout in milliseconds (1000-30000).', minimum: 1000, maximum: 30000 },
            maxChars: { type: 'number', description: 'Maximum content characters to return (500-200000).', minimum: 500, maximum: 200000 },
            includeHtml: { type: 'boolean', description: 'Include raw HTML in addition to parsed content.' }
          },
          required: ['url']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'web_search',
        description: 'Search the web and return recent results with title, URL, and snippet.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query to look up on the web.' },
            maxResults: { type: 'number', description: 'Maximum number of results to return (1-10).', minimum: 1, maximum: 10 },
            timeoutMs: { type: 'number', description: 'Optional network timeout in milliseconds (1000-30000).', minimum: 1000, maximum: 30000 },
            maxPages: { type: 'number', description: 'How many top result pages to fetch for content extraction (0-5).', minimum: 0, maximum: 5 },
            maxContentChars: { type: 'number', description: 'Max extracted content characters per fetched page (500-12000).', minimum: 500, maximum: 12000 }
          },
          required: ['query']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'run_command',
        description: 'Run a shell command in the project directory and return stdout/stderr/exitCode. Note: This is non-interactive; commands/scripts that require additional user input (prompts) will not work.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'The bash command to execute.' },
            timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds.', minimum: 100, maximum: 600000 }
          },
          required: ['command']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'run_javascript',
        description: 'Run a JavaScript code snippet with Node.js and return stdout/stderr/exitCode.',
        parameters: {
          type: 'object',
          properties: {
            code: { type: 'string', description: 'The JavaScript code to execute.' },
            timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds.', minimum: 100, maximum: 600000 }
          },
          required: ['code']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'search_files',
        description: 'Search for files by name substring within the current workspace directory.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Case-insensitive substring to match in file paths.' },
            maxResults: { type: 'number', description: 'Maximum number of results to return.', minimum: 1, maximum: 500 }
          },
          required: ['query']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'path_exists',
        description: 'Check if a file or directory exists and whether it is a directory.',
        parameters: {
          type: 'object',
          properties: {
            targetPath: { type: 'string', description: 'Path to check, relative or absolute.' }
          },
          required: ['targetPath']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'read_dir',
        description: 'Get the immediate contents of a directory.',
        parameters: {
          type: 'object',
          properties: {
            dirPath: { type: 'string', description: 'Directory path.' },
            includeTypes: { type: 'boolean', description: 'Include entry types (file/dir).' }
          },
          required: ['dirPath']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a text file and return its contents (truncated to 200KB).',
        parameters: {
          type: 'object',
          properties: {
            filePath: { type: 'string', description: 'Path to the file.' },
            maxBytes: { type: 'number', description: 'Optional max bytes to read (<= 200000).' }
          },
          required: ['filePath']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'write_file',
        description: 'Create or overwrite a text file with provided content.',
        parameters: {
          type: 'object',
          properties: {
            filePath: { type: 'string', description: 'Path to the file to write.' },
            content: { type: 'string', description: 'Full file content to write.' }
          },
          required: ['filePath', 'content']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'patch_file',
        description: 'Apply structured text edits to a file (line or regex based). Operations: replace_range, insert_at, replace_regex, append, prepend.',
        parameters: {
          type: 'object',
          properties: {
            filePath: { type: 'string', description: 'Path to the file to modify.' },
            operations: {
              type: 'array',
              description: 'Ordered list of patch operations to apply.',
              items: {
                type: 'object',
                properties: {
                  op: { type: 'string', enum: ['replace_range', 'insert_at', 'replace_regex', 'append', 'prepend'] },
                  // replace_range
                  startLine: { type: 'number', description: '1-based start line for replace_range.' },
                  endLine: { type: 'number', description: '1-based end line (inclusive) for replace_range.' },
                  newContent: { type: 'string', description: 'New content for replace/insert/append/prepend.' },
                  // insert_at
                  line: { type: 'number', description: '1-based line for insert_at.' },
                  position: { type: 'string', enum: ['before', 'after'], description: 'Insert before/after the given line.' },
                  // replace_regex
                  pattern: { type: 'string', description: 'Regex pattern string (no delimiters).'},
                  flags: { type: 'string', description: 'Regex flags, e.g., gmi.' },
                },
                required: ['op']
              }
            }
          },
          required: ['filePath', 'operations']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'get_git_history',
        description: 'Fetch git commit history for the current repository (cwd) with optional filters.',
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: 'Maximum number of commits to return.', minimum: 1, maximum: 200 },
            ref: { type: 'string', description: 'Optional git revision/range (for example: HEAD, main, HEAD~20..HEAD).' },
            filePath: { type: 'string', description: 'Optional file path to limit commit history to a single file.' }
          },
          required: []
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'manage_todo',
        description: 'Create, update, list, or delete todo items for this interactive session.',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['create', 'list', 'update', 'delete', 'complete'], description: 'The action to perform.' },
            id: { type: 'number', description: 'Todo ID for update/delete/complete.' },
            title: { type: 'string', description: 'Short title for create/update.' },
            description: { type: 'string', description: 'Detailed notes.' }
          },
          required: ['action']
        }
      }
    }
  ];

  function logLine(line) {
    if (!logging.enabled) return;
    try {
      fs.appendFileSync(logging.file, `[${new Date().toISOString()}] ${line}\n`);
    } catch (_) {}
  }

  function colorizePatch(patch) {
    const reset = '\x1b[0m';
    const green = '\x1b[32m';
    const red = '\x1b[31m';
    const cyan = '\x1b[36m';
    const dim = '\x1b[2m';
    return patch.split('\n').map(line => {
      if (line.startsWith('+++') || line.startsWith('---')) return dim + line + reset;
      if (line.startsWith('@@')) return cyan + line + reset;
      if (line.startsWith('+') && !line.startsWith('+++')) return green + line + reset;
      if (line.startsWith('-') && !line.startsWith('---')) return red + line + reset;
      return line;
    }).join('\n');
  }

  async function maybePreviewAndConfirmDiff(filePath, before, after) {
    // Estimate changed lines
    const A = String(before ?? '').split('\n');
    const B = String(after ?? '').split('\n');
    const maxLen = Math.max(A.length, B.length);
    let changed = 0;
    for (let i = 0; i < maxLen; i++) if (A[i] !== B[i]) changed++;

    if (!diffPreview.enabled || changed < diffPreview.thresholdLines || !createTwoFilesPatchFn) {
      return { proceed: true, changed };
    }
    const patch = createTwoFilesPatchFn(filePath, filePath, String(before ?? ''), String(after ?? ''), '', '');
    const lines = patch.split('\n');
    const head = lines.slice(0, diffPreview.maxLines);
    const truncated = lines.length > diffPreview.maxLines;
    const preview = colorizePatch(head.join('\n')) + (truncated ? `\n[Diff truncated to ${diffPreview.maxLines} line(s)]` : '');
    console.log(preview);
    const ok = await askYesNo(`Apply these changes to ${filePath}?`);
    if (!ok) {
      console.log('[Change aborted]');
      logLine(`DIFF_ABORT path=${filePath} changedLines=${changed}`);
      return { proceed: false, changed };
    }
    logLine(`DIFF_APPLY path=${filePath} changedLines=${changed}`);
    return { proceed: true, changed };
  }

  async function askYesNo(promptText) {
    const signal = runModelWithTools._controller?.signal;
    while (true) {
      const ans = (await ask(`${promptText} [y/n]: `, { signal })).trim().toLowerCase();
      if (ans === 'y' || ans === 'yes') return true;
      if (ans === 'n' || ans === 'no') return false;
    }
  }

  async function summarizeJavaScriptForPermission(code) {
    const source = String(code || '');
    const trimmed = source.trim();
    if (!trimmed) return 'No JavaScript code content was provided.';

    return `JavaScript snippet with ${source.split('\n').length} line(s) is requesting execution in Node.js.`;
  }

  async function askApproveDenyShow(promptText, showContent, summaryText) {
    while (true) {
      if (summaryText) console.log(`[Summary] ${summaryText}`);
      const ans = (await ask(`${promptText} [y/n/show]: `, { signal: runModelWithTools._controller?.signal })).trim().toLowerCase();
      if (ans === 'y' || ans === 'yes') return true;
      if (ans === 'n' || ans === 'no') return false;
      if (ans === 'show' || ans === 's') {
        console.log('[Showing full JavaScript code]');
        console.log(`{\n${String(showContent || '')}\n}`);
      }
    }
  }

  // Tool runners with optional permission prompts
  async function runLocalTool(toolName, args) {
    // In-session permission cache: commands always require consent; files can reuse
    const permissionCache = runLocalTool._permCache || (runLocalTool._permCache = { read: new Set(), write: new Set() });
    function hasPerm(kind, absPath) { return (permissionCache[kind] && permissionCache[kind].has(absPath)) || false; }
    function grantPerm(kind, absPath) { if (permissionCache[kind]) permissionCache[kind].add(absPath); }
    function countChangedLines(a, b) {
      const A = String(a ?? '').split('\n');
      const B = String(b ?? '').split('\n');
      const maxLen = Math.max(A.length, B.length);
      let changed = 0;
      for (let i = 0; i < maxLen; i++) {
        const la = A[i];
        const lb = B[i];
        if (la !== lb) changed++;
      }
      return changed;
    }
    try {
      switch (toolName) {
        case 'fetch_url': {
          const url = String(args?.url || '').trim();
          if (!url) return JSON.stringify({ error: 'Missing url.' });
          const ok = await askYesNo(`ChatGPT would like to access the web (fetch URL): ${url}`);
          if (!ok) return JSON.stringify({ error: 'Permission denied by user.' });
          const timeoutMs = Math.min(Math.max(Number(args?.timeoutMs) || 10000, 1000), 30000);
          const maxChars = Math.min(Math.max(Number(args?.maxChars) || 12000, 500), 200000);
          const includeHtml = !!args?.includeHtml;
          if (debugEnabled) console.log(`[Tool call] fetch_url ${JSON.stringify({ url, timeoutMs, maxChars, includeHtml })}`);
          logLine(`CALL fetch_url args=${JSON.stringify({ url, timeoutMs, maxChars, includeHtml })}`);
          const out = await fetchUrlContent(url, { timeoutMs, maxChars, includeHtml });
          const chars = out?.ok ? (out.contentChars || 0) : 0;
          console.log(`[Fetch URL] ${out?.ok ? 'ok' : 'failed'} ${url}${out?.ok ? ` (${chars} chars)` : ''}`);
          logLine(`RESULT fetch_url ok=${out?.ok ? 'yes' : 'no'} chars=${chars} error=${out?.error ? 'yes' : 'no'}`);
          return JSON.stringify(out);
        }
        case 'web_search': {
          const q = String(args?.query || '').trim();
          if (!q) return JSON.stringify({ error: 'Missing query.' });
          const netConsent = runLocalTool._netConsent === true;
          if (!netConsent) {
            const ok = await askYesNo(`ChatGPT would like to access the web (search): ${q}`);
            if (!ok) return JSON.stringify({ error: 'Permission denied by user.' });
            runLocalTool._netConsent = true;
          }
          const maxResults = Math.min(Math.max(Number(args?.maxResults) || 5, 1), 10);
          const timeoutMs = Math.min(Math.max(Number(args?.timeoutMs) || 10000, 1000), 30000);
          const maxPages = Math.min(Math.max(Number(args?.maxPages) || 3, 0), 5);
          const maxContentChars = Math.min(Math.max(Number(args?.maxContentChars) || 3000, 500), 12000);
          if (debugEnabled) console.log(`[Tool call] web_search ${JSON.stringify({ query: q, maxResults, timeoutMs, maxPages, maxContentChars })}`);
          logLine(`CALL web_search args=${JSON.stringify({ query: q, maxResults, timeoutMs, maxPages, maxContentChars })}`);
          const out = await runWebSearch(q, { maxResults, timeoutMs, maxPages, maxContentChars });
          console.log(`[Web search] ${out.count || 0} result(s) for "${q}"`);
          logLine(`RESULT web_search count=${out.count || 0} blob_chars=${out.contentBlobChars || 0} error=${out.error ? 'yes' : 'no'}`);
          return JSON.stringify(out);
        }
        case 'run_command': {
          const cmd = args?.command || '';
          const ok = await askYesNo(`ChatGPT would like to run: ${cmd}`);
          if (!ok) return JSON.stringify({ error: 'Permission denied by user.' });
          if (debugEnabled) console.log(`[Tool call] run_command ${JSON.stringify({ command: cmd, timeoutMs: args?.timeoutMs ?? undefined })}`);
          logLine(`CALL run_command args=${JSON.stringify({ command: cmd, timeoutMs: args?.timeoutMs ?? undefined })}`);
          return await new Promise((resolve) => {
            const child = spawn(cmd, { shell: true, cwd: process.cwd() });
            let stdout = '';
            let stderr = '';
            const timeoutMs = Math.min(Math.max(Number(args?.timeoutMs) || 0, 0), 600000);
            let timer = null;
            if (timeoutMs > 0) {
              timer = setTimeout(() => {
                try { child.kill('SIGKILL'); } catch(_) {}
              }, timeoutMs);
            }
            child.stdout.on('data', (d) => { stdout += d.toString(); });
            child.stderr.on('data', (d) => { stderr += d.toString(); });
            child.on('close', (code) => {
              if (timer) clearTimeout(timer);
              console.log(`[Ran command (exit ${code ?? 'null'})]`);
              if (debugEnabled) {
                if (stdout) console.log(`[stdout]\n${stdout}`);
                if (stderr) console.log(`[stderr]\n${stderr}`);
              }
              logLine(`RESULT run_command exit=${code} stdout_len=${stdout.length} stderr_len=${stderr.length}`);
              resolve(JSON.stringify({ exitCode: code, stdout, stderr }));
            });
            child.on('error', (e) => {
              if (timer) clearTimeout(timer);
              logLine(`ERROR run_command ${e?.message || String(e)}`);
              resolve(JSON.stringify({ exitCode: null, error: e?.message || String(e) }));
            });
          });
        }
        case 'run_javascript': {
          const jsCode = String(args?.code || '');
          if (!jsCode.trim()) return JSON.stringify({ error: 'Missing code.' });
          const timeoutMs = Math.min(Math.max(Number(args?.timeoutMs) || 0, 0), 600000);
          const summary = await summarizeJavaScriptForPermission(jsCode);
          const ok = await askApproveDenyShow('ChatGPT would like to execute JavaScript code with Node.js.', jsCode, summary);
          if (!ok) return JSON.stringify({ error: 'Permission denied by user.' });
          if (debugEnabled) console.log(`[Tool call] run_javascript ${JSON.stringify({ codeBytes: jsCode.length, timeoutMs: timeoutMs || undefined })}`);
          logLine(`CALL run_javascript args=${JSON.stringify({ codeBytes: jsCode.length, timeoutMs: timeoutMs || undefined })}`);
          return await new Promise((resolve) => {
            const child = spawn(process.execPath, ['-e', jsCode], { cwd: process.cwd() });
            let stdout = '';
            let stderr = '';
            let timedOut = false;
            let timer = null;
            if (timeoutMs > 0) {
              timer = setTimeout(() => {
                timedOut = true;
                try { child.kill('SIGKILL'); } catch (_) {}
              }, timeoutMs);
            }
            child.stdout.on('data', (d) => { stdout += d.toString(); });
            child.stderr.on('data', (d) => { stderr += d.toString(); });
            child.on('close', (code) => {
              if (timer) clearTimeout(timer);
              console.log(`[Ran JavaScript (exit ${code ?? 'null'}${timedOut ? ', timed out' : ''})]`);
              if (debugEnabled) {
                if (stdout) console.log(`[stdout]\n${stdout}`);
                if (stderr) console.log(`[stderr]\n${stderr}`);
              }
              logLine(`RESULT run_javascript exit=${code} timedOut=${timedOut ? 'yes' : 'no'} stdout_len=${stdout.length} stderr_len=${stderr.length}`);
              resolve(JSON.stringify({ exitCode: code, stdout, stderr, timedOut }));
            });
            child.on('error', (e) => {
              if (timer) clearTimeout(timer);
              logLine(`ERROR run_javascript ${e?.message || String(e)}`);
              resolve(JSON.stringify({ exitCode: null, error: e?.message || String(e) }));
            });
          });
        }
        case 'search_files': {
          const q = String(args?.query || '').toLowerCase();
          const max = Math.min(Math.max(Number(args?.maxResults) || 100, 1), 500);
          const results = [];
          function walk(dir) {
            let entries = [];
            try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch(_) { return; }
            for (const e of entries) {
              const full = path.join(dir, e.name);
              const rel = path.relative(process.cwd(), full);
              if (rel.toLowerCase().includes(q)) results.push(rel);
              if (results.length >= max) return;
              if (e.isDirectory()) walk(full);
              if (results.length >= max) return;
            }
          }
          walk(process.cwd());
          console.log(`[Found ${results.length} file(s) matching "${q}"]`);
          if (debugEnabled) console.log(`[Tool call] search_files ${JSON.stringify({ query: q, maxResults: max })}`);
          logLine(`CALL search_files args=${JSON.stringify({ query: q, maxResults: max })}`);
          logLine(`RESULT search_files count=${results.length}`);
          return JSON.stringify({ results });
        }
        case 'path_exists': {
          const p = path.resolve(process.cwd(), String(args?.targetPath || ''));
          try {
            const st = fs.statSync(p);
            console.log(`[Path exists: ${p} (${st.isDirectory() ? 'dir' : 'file'})]`);
            if (debugEnabled) console.log(`[Tool call] path_exists ${JSON.stringify({ targetPath: p })}`);
            logLine(`CALL path_exists args=${JSON.stringify({ targetPath: p })}`);
            return JSON.stringify({ exists: true, isDirectory: st.isDirectory(), isFile: st.isFile(), path: p });
          } catch (_) {
            console.log(`[Path not found: ${p}]`);
            logLine(`CALL path_exists args=${JSON.stringify({ targetPath: p })}`);
            return JSON.stringify({ exists: false, path: p });
          }
        }
        case 'read_dir': {
          const p = path.resolve(process.cwd(), String(args?.dirPath || ''));
          try {
            const items = fs.readdirSync(p, { withFileTypes: true }).map((d) => {
              const o = { name: d.name };
              if (args?.includeTypes) o.type = d.isDirectory() ? 'dir' : (d.isFile() ? 'file' : 'other');
              return o;
            });
            console.log(`[Listed directory: ${p} (${items.length} entries)]`);
            if (debugEnabled) console.log(`[Tool call] read_dir ${JSON.stringify({ dirPath: p, includeTypes: !!args?.includeTypes })}`);
            logLine(`CALL read_dir args=${JSON.stringify({ dirPath: p, includeTypes: !!args?.includeTypes })}`);
            logLine(`RESULT read_dir count=${items.length}`);
            return JSON.stringify({ path: p, items });
          } catch (e) {
            return JSON.stringify({ error: e?.message || String(e), path: p });
          }
        }
        case 'read_file': {
          const p = path.resolve(process.cwd(), String(args?.filePath || ''));
          if (hasPerm('read', p)) {
            console.log(`[Using prior permission for read: ${p}]`);
          } else {
            const ok = await askYesNo(`ChatGPT would like to access (read): ${p}`);
            if (!ok) return JSON.stringify({ error: 'Permission denied by user.' });
            grantPerm('read', p);
          }
          if (debugEnabled) console.log(`[Tool call] read_file ${JSON.stringify({ filePath: p, maxBytes: args?.maxBytes ?? undefined })}`);
          logLine(`CALL read_file args=${JSON.stringify({ filePath: p, maxBytes: args?.maxBytes ?? undefined })}`);
          try {
            const max = Math.min(Math.max(Number(args?.maxBytes) || 200000, 1), 200000);
            const fd = fs.openSync(p, 'r');
            const buf = Buffer.allocUnsafe(max);
            const bytes = fs.readSync(fd, buf, 0, max, 0);
            fs.closeSync(fd);
            const content = buf.slice(0, bytes).toString('utf8');
            const total = fs.statSync(p).size;
            console.log(`[Read ${bytes}/${total} bytes from ${p}${total > bytes ? ' (truncated)' : ''}]`);
            logLine(`RESULT read_file bytes=${bytes} total=${total}`);
            return JSON.stringify({ path: p, content, truncated: total > bytes, bytesRead: bytes });
          } catch (e) {
            logLine(`ERROR read_file ${e?.message || String(e)}`);
            return JSON.stringify({ error: e?.message || String(e), path: p });
          }
        }
        case 'write_file': {
          const p = path.resolve(process.cwd(), String(args?.filePath || ''));
          if (hasPerm('write', p)) {
            console.log(`[Using prior permission for write: ${p}]`);
          } else {
            const ok = await askYesNo(`ChatGPT would like to access (write): ${p}`);
            if (!ok) return JSON.stringify({ error: 'Permission denied by user.' });
            grantPerm('write', p);
          }
          if (debugEnabled) console.log(`[Tool call] write_file ${JSON.stringify({ filePath: p, contentBytes: (args?.content || '').length })}`);
          logLine(`CALL write_file args=${JSON.stringify({ filePath: p, contentBytes: (args?.content || '').length })}`);
          try {
            let before = '';
            let existed = false;
            try { before = fs.readFileSync(p, 'utf8'); existed = true; } catch(_) {}
            const after = String(args?.content || '');
            if (existed) {
              const decision = await maybePreviewAndConfirmDiff(p, before, after);
              if (!decision.proceed) return JSON.stringify({ path: p, ok: false, aborted: true });
            }
            fs.mkdirSync(path.dirname(p), { recursive: true });
            fs.writeFileSync(p, after, 'utf8');
            if (existed) {
              const changed = countChangedLines(before, after);
              console.log(`[Changed ${changed} line(s) of text in ${p}]`);
            } else {
              const lines = String(after).split('\n').length;
              console.log(`[Created ${p} with ${lines} line(s)]`);
            }
            logLine(`RESULT write_file ok=true`);
            return JSON.stringify({ path: p, ok: true });
          } catch (e) {
            logLine(`ERROR write_file ${e?.message || String(e)}`);
            return JSON.stringify({ error: e?.message || String(e), path: p });
          }
        }
        case 'patch_file': {
          const p = path.resolve(process.cwd(), String(args?.filePath || ''));
          if (hasPerm('write', p)) {
            console.log(`[Using prior permission for write: ${p}]`);
          } else {
            const ok = await askYesNo(`ChatGPT would like to patch (write): ${p}`);
            if (!ok) return JSON.stringify({ error: 'Permission denied by user.' });
            grantPerm('write', p);
          }
          if (debugEnabled) console.log(`[Tool call] patch_file ${JSON.stringify({ filePath: p, operations: Array.isArray(args?.operations) ? args.operations.length : 0 })}`);
          logLine(`CALL patch_file args=${JSON.stringify({ filePath: p, operations: Array.isArray(args?.operations) ? args.operations.length : 0 })}`);
          try {
            if (!fs.existsSync(p)) return JSON.stringify({ error: 'File does not exist', path: p });
            let content = fs.readFileSync(p, 'utf8');
            const original = content;
            const ops = Array.isArray(args?.operations) ? args.operations : [];
            if (!ops.length) return JSON.stringify({ error: 'No operations provided', path: p });

            const applyOps = () => {
              for (const op of ops) {
                const kind = String(op.op || '').toLowerCase();
                if (kind === 'replace_range') {
                  const start = Number(op.startLine);
                  const end = Number(op.endLine);
                  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
                    throw new Error('Invalid startLine/endLine');
                  }
                  const lines = content.split('\n');
                  const before = lines.slice(0, start - 1);
                  const after = lines.slice(end);
                  const mid = String(op.newContent ?? '');
                  const midLines = mid.length ? mid.split('\n') : [];
                  content = [...before, ...midLines, ...after].join('\n');
                } else if (kind === 'insert_at') {
                  const line = Number(op.line);
                  const pos = (op.position || 'before').toLowerCase();
                  if (!Number.isInteger(line) || line < 1) throw new Error('Invalid line');
                  const lines = content.split('\n');
                  const idx = pos === 'after' ? line : line - 1; // after inserts after given line
                  const addLines = String(op.newContent ?? '').split('\n');
                  const head = lines.slice(0, idx);
                  const tail = lines.slice(idx);
                  content = [...head, ...addLines, ...tail].join('\n');
                } else if (kind === 'replace_regex') {
                  const pat = String(op.pattern || '');
                  const flags = String(op.flags || '');
                  const re = new RegExp(pat, flags);
                  const repl = String(op.newContent ?? '');
                  content = content.replace(re, repl);
                } else if (kind === 'append') {
                  content = content + String(op.newContent ?? '');
                } else if (kind === 'prepend') {
                  content = String(op.newContent ?? '') + content;
                } else {
                  throw new Error(`Unsupported op: ${kind}`);
                }
              }
            };

            applyOps();
            const decision = await maybePreviewAndConfirmDiff(p, original, content);
            if (!decision.proceed) return JSON.stringify({ path: p, ok: false, aborted: true });
            fs.writeFileSync(p, content, 'utf8');
            const changed = countChangedLines(original, content);
            console.log(`[Changed ${changed} line(s) of text in ${p}]`);
            logLine(`RESULT patch_file changedLines=${changed}`);
            return JSON.stringify({ path: p, ok: true, changedLines: changed });
          } catch (e) {
            logLine(`ERROR patch_file ${e?.message || String(e)}`);
            return JSON.stringify({ error: e?.message || String(e), path: p });
          }
        }
        case 'get_git_history': {
          const limit = Math.min(Math.max(Number(args?.limit) || 20, 1), 200);
          const ref = String(args?.ref || 'HEAD').trim();
          const filePathArg = args?.filePath == null ? '' : String(args.filePath).trim();
          const gitArgs = [
            'log',
            `-${limit}`,
            '--date=iso-strict',
            '--pretty=format:%H%x09%an%x09%ad%x09%s'
          ];
          if (ref) gitArgs.push(ref);
          if (filePathArg) gitArgs.push('--', filePathArg);

          if (debugEnabled) console.log(`[Tool call] get_git_history ${JSON.stringify({ limit, ref, filePath: filePathArg || undefined })}`);
          logLine(`CALL get_git_history args=${JSON.stringify({ limit, ref, filePath: filePathArg || undefined })}`);

          return await new Promise((resolve) => {
            const child = spawn('git', gitArgs, { cwd: process.cwd() });
            let stdout = '';
            let stderr = '';

            child.stdout.on('data', (d) => { stdout += d.toString(); });
            child.stderr.on('data', (d) => { stderr += d.toString(); });

            child.on('close', (code) => {
              if (code !== 0) {
                logLine(`RESULT get_git_history exit=${code} stderr_len=${stderr.length}`);
                return resolve(JSON.stringify({
                  error: 'Failed to read git history',
                  exitCode: code,
                  stderr,
                  stdout,
                  gitArgs
                }));
              }

              const commits = stdout
                .split('\n')
                .filter(Boolean)
                .map((line) => {
                  const [hash, author, date, ...subjectParts] = line.split('\t');
                  return {
                    hash: hash || '',
                    author: author || '',
                    date: date || '',
                    subject: subjectParts.join('\t') || ''
                  };
                });

              console.log(`[Fetched ${commits.length} git commit(s)]`);
              logLine(`RESULT get_git_history count=${commits.length}`);
              resolve(JSON.stringify({
                repository: process.cwd(),
                limit,
                ref,
                filePath: filePathArg || undefined,
                commits
              }));
            });

            child.on('error', (e) => {
              logLine(`ERROR get_git_history ${e?.message || String(e)}`);
              resolve(JSON.stringify({ error: e?.message || String(e), gitArgs }));
            });
          });
        }
        case 'manage_todo': {
          const action = String(args?.action || '').toLowerCase();
          if (action === 'create') {
            const id = todoList.length ? Math.max(...todoList.map(t => t.id)) + 1 : 1;
            const item = { id, title: String(args?.title || 'Untitled'), description: String(args?.description || ''), status: 'not-started' };
            todoList.push(item);
            if (todoList.length === 1) console.log('[Created TODO List]');
            console.log('[Added 1 item to TODO List]');
            await saveSession();
            return JSON.stringify({ ok: true, item });
          }
          if (action === 'list') {
            console.log(`[TODO List: ${todoList.length} item(s)]`);
            return JSON.stringify({ items: todoList });
          }
          if (action === 'update') {
            const id = Number(args?.id);
            const it = todoList.find(t => t.id === id);
            if (!it) return JSON.stringify({ error: 'Not found' });
            if (args?.title != null) it.title = String(args.title);
            if (args?.description != null) it.description = String(args.description);
            console.log(`[Updated TODO item #${id}]`);
            await saveSession();
            return JSON.stringify({ ok: true, item: it });
          }
          if (action === 'complete') {
            const id = Number(args?.id);
            const it = todoList.find(t => t.id === id);
            if (!it) return JSON.stringify({ error: 'Not found' });
            it.status = 'completed';
            console.log('[Marked 1 TODO List item as completed]');
            await saveSession();
            return JSON.stringify({ ok: true, item: it });
          }
          if (action === 'delete') {
            const id = Number(args?.id);
            const idx = todoList.findIndex(t => t.id === id);
            if (idx === -1) return JSON.stringify({ error: 'Not found' });
            const [removed] = todoList.splice(idx, 1);
            console.log('[Deleted 1 TODO List item]');
            await saveSession();
            return JSON.stringify({ ok: true, removed });
          }
          return JSON.stringify({ error: 'Unsupported action' });
        }
        default:
          return JSON.stringify({ error: `Unknown tool: ${toolName}` });
      }
    } catch (e) {
      return JSON.stringify({ error: e?.message || String(e) });
    }
  }

  async function legacyRunModelWithTools() {
    // Note: caller may attach an AbortController through arguments via binding/closure
    const controller = runModelWithTools._controller;
    const model = options.model;
    const toolsEnabled = options.tools !== false;
    const baseMessages = toChatMessages();
    const fallbackReasoning = await maybeGenerateFallbackReasoningMessage({
      model,
      messages: baseMessages,
      requestOptions: controller ? { signal: controller.signal } : undefined,
    });
    const fallbackReasoningMessage = fallbackReasoning?.message || null;
    const fallbackReasoningNotes = fallbackReasoning?.notes || '';
    const reasoningPrintedEarly = printReasoningAsSoonAsReady(fallbackReasoningNotes);
    const buildMessages = () => injectSystemMessage(toChatMessages(), fallbackReasoningMessage);
    let endpoint = getEndpointForModel(model);
    if (endpoint === 'completions') {
      if (!options.quiet) {
        const endpointLabel = '/v1/completions';
        const why = toolsEnabled
          ? 'tool-calling is unavailable in interactive mode for this model.'
          : 'tools are currently disabled.';
        console.log(`[Info] This model uses ${endpointLabel}; ${why}`);
      }
      const spinner = createSpinner().start();
      let completion;
      try {
        completion = await requestTextCompletion({
          model,
          messages: buildMessages(),
          stream: false,
          requestOptions: controller ? { signal: controller.signal } : undefined,
        });
      } catch (err) {
        if (shouldFallbackToResponses(err)) {
          rememberEndpointForModel(model, 'responses', 'completions endpoint failed; using responses API');
          return await runModelWithTools();
        } else {
          throw err;
        }
      } finally {
        spinner.stop();
      }
      const reply = (completion.choices?.[0]?.text || '').trim();
      if (!options.quiet && reply) console.log(formatAssistantOutputForConsole(reply, fallbackReasoningNotes, !reasoningPrintedEarly));
      chatHistory.push({ role: 'assistant', content: reply });
      await saveSession();
      if (options.out) fs.writeFileSync(options.out, reply);
      return;
    }
    if (endpoint === 'responses') {
      let response;
      const spinner = createSpinner().start();
      try {
        response = await requestResponseApi({
          model,
          messages: buildMessages(),
          tools: toolsEnabled ? toolDefinitions : undefined,
          requestOptions: controller ? { signal: controller.signal } : undefined,
        });
      } finally {
        spinner.stop();
      }

      for (let step = 0; step < 20; step++) {
        const toolCalls = getResponseToolCalls(response);
        if (!toolCalls.length) break;

        const toolOutputs = [];
        for (const call of toolCalls) {
          let args = {};
          try {
            args = call.arguments ? JSON.parse(call.arguments) : {};
          } catch (_) {
            args = {};
          }
          const toolResult = await runLocalTool(call.name, args);
          toolOutputs.push({
            type: 'function_call_output',
            call_id: call.call_id,
            output: typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult),
          });
        }

        const followSpinner = createSpinner().start();
        try {
          response = await requestResponseApi({
            model,
            input: toolOutputs,
            tools: toolsEnabled ? toolDefinitions : undefined,
            previousResponseId: response.id,
            requestOptions: controller ? { signal: controller.signal } : undefined,
          });
        } finally {
          followSpinner.stop();
        }
      }

      const reply = (response?.output_text || '').trim();
      if (!options.quiet && reply) console.log(formatAssistantOutputForConsole(reply, fallbackReasoningNotes, !reasoningPrintedEarly));
      chatHistory.push({ role: 'assistant', content: reply });
      await saveSession();
      if (options.out) fs.writeFileSync(options.out, reply);
      return;
    }
    for (let step = 0; step < 20; step++) {
      const spinner = createSpinner().start();
      let completion;
      try {
        completion = await requestChatCompletion({
          model,
          messages: buildMessages(),
          tools: toolsEnabled ? toolDefinitions : undefined,
          stream: false,
          requestOptions: controller ? { signal: controller.signal } : undefined,
        });
      } catch (err) {
        if (options.protocol === 'auto' && identify(model).provider === 'openai' && shouldFallbackToCompletions(err)) {
          rememberEndpointForModel(model, 'completions', 'chat endpoint rejected this model');
          const fallback = await requestTextCompletion({
            model,
            messages: buildMessages(),
            stream: false,
            requestOptions: controller ? { signal: controller.signal } : undefined,
          });
          const reply = (fallback.choices?.[0]?.text || '').trim();
          if (!options.quiet && reply) console.log(formatAssistantOutputForConsole(reply, fallbackReasoningNotes, !reasoningPrintedEarly));
          chatHistory.push({ role: 'assistant', content: reply });
          await saveSession();
          if (options.out) fs.writeFileSync(options.out, reply);
          return;
        }
        throw err;
      } finally {
        spinner.stop();
      }

      const msg = completion.choices?.[0]?.message || {};
      const toolCalls = msg.tool_calls || [];

      if (toolCalls.length > 0) {
        if (debugEnabled) {
          for (const tc of toolCalls) {
            console.log(`[Model requested tool] ${tc.function?.name} ${tc.function?.arguments || ''}`);
          }
        }
        // Record a single assistant tool-call message to match Chat Completions history format.
        chatHistory.push({ role: 'assistant', content: msg.content ?? null, tool_calls: toolCalls });
        for (const tc of toolCalls) {
          logLine(`TOOL_REQUEST name=${tc.function?.name} args=${tc.function?.arguments || ''}`);
          let args = {};
          try { args = JSON.parse(tc.function?.arguments || '{}'); } catch(_) { args = {}; }
          const result = await runLocalTool(tc.function?.name, args);
          chatHistory.push({ role: 'tool', tool_call_id: tc.id, content: result });
        }
        continue; // Ask the model again with tool outputs
      }

      // Final assistant message (no tool calls)
      const reply = (msg.content || '').trim();
      if (!options.quiet && reply) console.log(formatAssistantOutputForConsole(reply, fallbackReasoningNotes, !reasoningPrintedEarly));
      chatHistory.push({ role: 'assistant', content: reply });
      await saveSession();
      if (options.out) fs.writeFileSync(options.out, reply);
      break;
    }
  }

  async function runModelWithTools() {
    const controller = runModelWithTools._controller;
    const baseMessages = toChatMessages();
    const fallbackReasoning = await maybeGenerateFallbackReasoningMessage({
      model: options.model,
      messages: baseMessages,
      requestOptions: controller ? { signal: controller.signal } : undefined,
    });
    const messages = injectSystemMessage(baseMessages, fallbackReasoning?.message || null);
    const registry = new ToolRegistry();
    for (const definition of toolDefinitions) {
      const name = definition?.function?.name;
      if (!name) continue;
      registry.register({
        name,
        risk: 'ask',
        inputSchema: definition.function.parameters,
        maxOutputBytes: 200000,
        execute: (args) => runLocalTool(name, args),
      });
    }
    const spinner = createSpinner('Working', screen).start();
    let printing = false;
    function finishLine() {
      if (printing) stdout.write('\n');
      printing = false;
    }
    try {
      const result = await conversationEngine.runWithTools({
        model: options.model,
        messages,
        protocol: options.protocol,
        stream: options.stream,
        signal: controller?.signal,
        registry,
        toolDefinitions: options.tools ? toolDefinitions : [],
        maxIterations: 20,
        onEvent(event) {
          if (event.type === 'text-delta' && !options.quiet && options.stream) {
            spinner.stop();
            if (!printing) stdout.write(ui.accent('• '));
            printing = true;
            stdout.write(event.delta);
          }
          if (event.type === 'tool-start') {
            finishLine();
            spinner.stop();
            if (!options.quiet) console.log(ui.dim('  ↳ ' + ui.clean(event.toolCall.name)));
          }
          if (event.type === 'request-start') spinner.start();
        },
        authorize: async (toolCall, args) => {
          const writeTools = new Set(['write_file', 'patch_file', 'run_command', 'run_javascript', 'manage_todo']);
          const networkTools = new Set(['fetch_url', 'web_search']);
          const risk = networkTools.has(toolCall.name) ? 'network'
            : (writeTools.has(toolCall.name) ? 'workspace-write' : 'inspect');
          const targetPath = ['write_file', 'patch_file', 'read_file', 'read_dir', 'path_exists']
            .includes(toolCall.name) ? (args.path || args.filepath) : undefined;
          const decision = evaluatePermission({
            mode: appConfig.tools.permissionMode,
            risk,
            path: targetPath,
            roots: [process.cwd()],
          });
          // Existing executors provide the interactive prompt for ask decisions.
          return decision === 'ask' ? 'allow' : decision;
        },
        options: { temperature: options.temperature, maxTokens: options.maxTokens },
      });
      spinner.stop();
      const additions = result.messages.slice(messages.length);
      chatHistory.push(...additions);
      const reply = String(result.text || '').trim();
      chatHistory.push({ role: 'assistant', content: reply });
      if (!printing && !options.quiet && reply) console.log(ui.accent('• ') + formatAssistantOutputForConsole(
        reply, fallbackReasoning?.notes || '', true,
      ));
      await saveSession();
      if (options.out) fs.writeFileSync(options.out, reply);
    } finally {
      spinner.stop();
      finishLine();
    }
  }

  async function agenticExchange(userInput) {
    // Add the prompt to chat history
    chatHistory.push({ role: 'user', content: buildUserContent(userInput) });
    await runToolTurn();
  }

  async function runToolTurn() {
    // Escape cancels generation. Keep the original F shortcut.
    const controller = new AbortController();
    runModelWithTools._controller = controller;
    let prevRaw = undefined;
    const onData = (buf) => {
      const s = buf.toString();
      const ch = s.length ? s[0] : '';
      if (s === '\x1b' || ch === 'f' || ch === 'F') {
        try { controller.abort(); } catch(_) {}
      }
    };
    try {
      // Put stdin into raw mode to capture single key presses during generation
      if (!screen && process.stdin.isTTY) {
        prevRaw = process.stdin.isRaw;
        try { process.stdin.setRawMode(true); } catch(_) {}
        process.stdin.on('data', onData);
      }
      if (screen) screen.setCancel(() => controller.abort());
      else console.log(ui.dim('  Esc to cancel'));
      await runModelWithTools();
    } catch (e) {
      const msg = (e?.name || '').toString();
      if (msg === 'AbortError' || /aborted|abort/i.test(e?.message || '')) {
        console.log('[Cancelled]');
      } else {
        const { provider } = identify(options.model);
        const error = normalizeError(e, { provider });

        console.error(`Error [${error.category}${error.code ? ` / ${error.code}` : ''}]: ${error.message}`);
        console.error(error.action);
      }
    } finally {
      screen?.setCancel(null);
      runModelWithTools._controller = null;
      if (!screen && process.stdin.isTTY) {
        process.stdin.off('data', onData);
        try { process.stdin.setRawMode(!!prevRaw); } catch(_) {}
      }
    }
  }
  if (prompt) {
    screen?.console.log('› ' + prompt);
    if (options.tools) await agenticExchange(prompt);
    else await chatOnce(prompt, screen);
  }
  while (!rl.closed) {
    const showUsage = showCodexUsage();
    if (showUsage) {
      const loading = usage.refresh();
      if (!screen) await loading;
    } else usage.clear();
    if (!screen) {
      const quota = showUsage ? '  ·  ' + usage.summary() : '';
      console.log(ui.dim('\n  ' + ui.clean(interactiveModelLabel()) + quota + '  ·  tools ' + (options.tools ? 'on' : 'off')));
    }
    const input = await ask(ui.accent('› '));
    if (!input) continue;
    const command = input.trim();
    if (/^\/(login|logout)(?:\s|$)/.test(command)) {
      const [action, provider, extra] = command.split(/\s+/);
      if (command === '/login') {
        try {
          const logins = await codex.logins();
          console.log(logins.length ? 'OAuth logins\n  ' + logins.join('\n  ')
            : 'No active OAuth logins. Use /login openai to sign in.');
        } catch (error) {
          console.error('Unable to check OAuth logins. ' + error.message);
        }
        continue;
      }
      if (provider !== 'openai' || extra) {
        console.log('Usage: ' + action + ' openai');
        continue;
      }
      try {
        if (action === '/logout') {
          usage.clear();
          await codex.logout();
          if (options.model === 'oai:codex-default') options.model = appConfig.defaultModel;
          console.log('Signed out of OpenAI. OpenAI requests now require OPENAI_API_KEY.');
        } else {
          const method = screen
            ? await screen.select('Sign in to OpenAI', ['Browser', 'Code'])
            : await chooseLoginMethod(ask);
          if (!method) continue;
          const controller = new AbortController();
          const cancel = () => controller.abort();
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60 * 1000)]);
          if (screen) screen.setCancel(cancel);
          else rl.on('SIGINT', cancel);
          try {
            await codex.login(method, screen?.notice || console.log, signal);
            usage.clear();
          } finally {
            if (screen) {
              screen.notice('');
              screen.setCancel(null);
            } else rl.off('SIGINT', cancel);
          }
          const current = identify(options.model);
          if (current.provider === 'openai' && current.model === DEFAULT_CONFIG.defaultModel) options.model = 'oai:codex-default';
          console.log('Signed in to OpenAI. OpenAI requests now use Codex. Use /models oai to list models.');
        }
      } catch (error) {
        console.error(error.name === 'AbortError' ? 'Sign-in cancelled.' : error.message);
      }
      continue;
    }
    if (command === '/status') {
      if (showCodexUsage()) await usage.refresh(true);
      showStatus();
      continue;
    }
    if (command === '/new') {
      screen?.console.clear();
      sessionFile = undefined;
      todoList = [];
      chatHistory = options.role ? [{ role: 'system', content: options.role }] : [];
      runLocalTool._permCache = undefined;
      runLocalTool._netConsent = false;
      logging.enabled = debugEnabled = false;
      showStatus();
      continue;
    }
    if (/^\/models(?:\s|$)/.test(command)) {
      try {
        const name = command.split(/\s+/)[1] || identify(options.model).provider;
        const { provider } = resolveModel(name + ':discovery');
        const models = await listProviderModels({ provider, client: getProviderClient(provider) });
        for (const { id } of models) console.log(ui.clean(PROVIDER_PREFIXES[provider] + ':' + id));
        if (!models.length) console.log('No models returned.');
      } catch (error) { console.error(error.message); }
      continue;
    }
    if (command === '/diff') {
      const diff = spawnSync('git', ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--'], { encoding: 'utf8' });
      if (diff.error || diff.status) console.error(diff.error?.message || diff.stderr);
      else console.log(diff.stdout || 'No tracked changes since HEAD.');
      continue;
    }
    if (command === '/help') {
      console.log(ui.accent('Amnestic CLI'));
      console.log('  /login               List active OAuth logins');
      console.log('  /login openai        Sign in with Browser or Code for Codex usage');
      console.log('  /logout openai       Sign out and return to API key mode');
      console.log('  /status              Show workspace and session details');
      console.log('  /new                 Start fresh and detach the saved session');
      console.log('  /models [oai|lms|opr]  List available models');
      console.log('  /model <id>          Switch model, keeping conversation history');
      console.log('  /diff                Show tracked Git changes since HEAD');
      console.log('  /help                Show this help menu');
      console.log('  /exit                Exit interactive mode');
      console.log('  /save <filename>     Save session history and set as active session');
      console.log('  /perms [list|clear]  View or clear cached file permissions');
      console.log('  /log [on|off|set <file>]  Log tool calls and args to file');
      console.log('  /debug [on|off]      Print tool calls and command outputs');
      console.log('  /model [set <id>|temp <n>|maxtokens <n>|deliberate <on|off>|tools <on|off>|systemmsg <text>|systemclear]');
      console.log('  /retry               Retry the last assistant response');
      console.log('  /edit                Edit last user message and resend');
      console.log('  /reset               Clear chat history and tool state');
      console.log('  /restart             Clear screen, tool state, and permissions');
      console.log('  /clear               Clear the screen');
      console.log('  /diff [on|off|threshold <n>|maxlines <n>]  Configure diff preview');
      console.log(screen ? 'Esc cancels a request. Page Up and Page Down scroll the transcript.' : 'Press Esc during a tool-enabled model response to cancel.');
      console.log('  /todo list           Show TODO items');
      console.log('  /todo add <title> [| <desc>]');
      console.log('  /todo update <id> <title> [| <desc>]');
      console.log('  /todo complete <id>');
      console.log('  /todo delete <id>');
      continue;
    }
    if (input.trim().startsWith('/todo')) {
      const raw = input.trim();
      const parts = raw.split(/\s+/);
      const sub = parts[1] || '';
      const rest = raw.replace(/^\/todo\s+[^\s]+\s*/, '');
      const splitTitleDesc = (text) => {
        const idx = text.indexOf('|');
        if (idx === -1) return { title: text.trim(), description: '' };
        return { title: text.slice(0, idx).trim(), description: text.slice(idx + 1).trim() };
      };
      const nextId = () => (todoList.length ? Math.max(...todoList.map(t => t.id)) + 1 : 1);

      if (sub === 'list' || sub === '') {
        console.log(`[TODO List: ${todoList.length} item(s)]`);
        for (const t of todoList) {
          const box = t.status === 'completed' ? '[x]' : '[ ]';
          const desc = t.description ? ` — ${t.description}` : '';
          console.log(`  ${box} #${t.id} ${t.title}${desc}`);
        }
        continue;
      }
      if (sub === 'add') {
        if (!rest) { console.log('Usage: /todo add <title> [| <desc>]'); continue; }
        const { title, description } = splitTitleDesc(rest);
        const item = { id: nextId(), title: title || 'Untitled', description: description || '', status: 'not-started' };
        todoList.push(item);
        if (todoList.length === 1) console.log('[Created TODO List]');
        console.log('[Added 1 item to TODO List]');
        await saveSession();
        continue;
      }
      if (sub === 'update') {
        const idStr = parts[2];
        if (!idStr) { console.log('Usage: /todo update <id> <title> [| <desc>]'); continue; }
        const id = Number(idStr);
        if (!Number.isInteger(id)) { console.error('Invalid id.'); continue; }
        const text = raw.replace(/^\/todo\s+update\s+\d+\s*/, '');
        if (!text) { console.log('Usage: /todo update <id> <title> [| <desc>]'); continue; }
        const { title, description } = splitTitleDesc(text);
        const it = todoList.find(t => t.id === id);
        if (!it) { console.error('Not found'); continue; }
        if (title) it.title = title;
        if (description !== undefined) it.description = description;
        console.log(`[Updated TODO item #${id}]`);
        await saveSession();
        continue;
      }
      if (sub === 'complete') {
        const idStr = parts[2];
        const id = Number(idStr);
        if (!Number.isInteger(id)) { console.error('Usage: /todo complete <id>'); continue; }
        const it = todoList.find(t => t.id === id);
        if (!it) { console.error('Not found'); continue; }
        it.status = 'completed';
        console.log('[Marked 1 TODO List item as completed]');
        await saveSession();
        continue;
      }
      if (sub === 'delete') {
        const idStr = parts[2];
        const id = Number(idStr);
        if (!Number.isInteger(id)) { console.error('Usage: /todo delete <id>'); continue; }
        const idx = todoList.findIndex(t => t.id === id);
        if (idx === -1) { console.error('Not found'); continue; }
        todoList.splice(idx, 1);
        console.log('[Deleted 1 TODO List item]');
        await saveSession();
        continue;
      }
      console.error('Unknown /todo subcommand. Type /help for commands.');
      continue;
    }
    if (input.trim().startsWith('/save')) {
      const parts = input.trim().split(/\s+/);
      const fname = parts[1];
      if (!fname) {
        console.log('Usage: /save <filename>');
      } else {
        sessionFile = ensureGptpExt(fname);
        await saveSession();
        console.log(`Session file: ${sessionFile}`);
      }
      continue;
    }
    if (input.trim().startsWith('/perms')) {
      const parts = input.trim().split(/\s+/);
      const sub = parts[1] || '';
      const cache = (runLocalTool._permCache ||= { read: new Set(), write: new Set() });
      const net = runLocalTool._netConsent === true;
      if (sub === 'list' || sub === '') {
        const read = Array.from(cache.read);
        const write = Array.from(cache.write);
        console.log('[Permissions]');
        console.log(`  network (${net ? 'granted' : 'not granted'})`);
        console.log(`  read (${read.length})`);
        for (const p of read) console.log(`   - ${p}`);
        console.log(`  write (${write.length})`);
        for (const p of write) console.log(`   - ${p}`);
      } else if (sub === 'clear') {
        cache.read.clear();
        cache.write.clear();
        runLocalTool._netConsent = false;
        console.log('[Cleared cached permissions]');
      } else {
        console.error('Usage: /perms [list|clear]');
      }
      continue;
    }
    if (input.trim().startsWith('/log')) {
      const parts = input.trim().split(/\s+/);
      const sub = parts[1] || '';
      if (sub === 'on') {
        logging.enabled = true;
        console.log(`[Logging enabled -> ${logging.file}]`);
      } else if (sub === 'off') {
        logging.enabled = false;
        console.log('[Logging disabled]');
      } else if (sub === 'set') {
        const fname = parts[2];
        if (!fname) { console.log('Usage: /log set <filename>'); }
        else { logging.file = fname; console.log(`[Log file set -> ${logging.file}]`); }
      } else if (sub === '') {
        console.log(`[Logging ${logging.enabled ? 'on' : 'off'} -> ${logging.file}]`);
      } else {
        console.log('Usage: /log [on|off|set <filename>]');
      }
      continue;
    }
    if (input.trim().startsWith('/diff')) {
      const parts = input.trim().split(/\s+/);
      const sub = parts[1] || '';
      if (!sub) {
        console.log(`[Diff preview ${diffPreview.enabled ? 'on' : 'off'}] threshold=${diffPreview.thresholdLines} maxLines=${diffPreview.maxLines}`);
      } else if (sub === 'on') {
        diffPreview.enabled = true;
        console.log('[Diff preview on]');
        await saveSession();
      } else if (sub === 'off') {
        diffPreview.enabled = false;
        console.log('[Diff preview off]');
        await saveSession();
      } else if (sub === 'threshold') {
        const n = parseInt(parts[2], 10);
        if (!Number.isInteger(n) || n < 0) console.log('Usage: /diff threshold <n>');
        else { diffPreview.thresholdLines = n; console.log(`[Diff threshold -> ${n}]`); await saveSession(); }
      } else if (sub === 'maxlines') {
        const n = parseInt(parts[2], 10);
        if (!Number.isInteger(n) || n < 10) console.log('Usage: /diff maxlines <n> (>=10)');
        else { diffPreview.maxLines = n; console.log(`[Diff max lines -> ${n}]`); await saveSession(); }
      } else {
        console.log('Usage: /diff [on|off|threshold <n>|maxlines <n>]');
      }
      continue;
    }
    if (input.trim().startsWith('/debug')) {
      const parts = input.trim().split(/\s+/);
      const sub = parts[1] || '';
      if (sub === 'on') { debugEnabled = true; console.log('[Debug on]'); }
      else if (sub === 'off') { debugEnabled = false; console.log('[Debug off]'); }
      else { console.log(`[Debug ${debugEnabled ? 'on' : 'off'}]`); }
      continue;
    }
    if (/^\/model(?:\s|$)/.test(command)) {
      const raw = input.trim();
      const parts = raw.split(/\s+/);
      const sub = parts[1];
      if (!sub) {
        const sys = chatHistory.find(m => m.role === 'system');
        const endpointKind = getEndpointForModel(options.model);
        const endpointLabel = endpointKind === 'chat' ? '/v1/chat/completions' : (endpointKind === 'completions' ? '/v1/completions' : '/v1/responses');
        console.log(`[Model=${options.model}] [endpoint=${endpointLabel}] [temp=${typeof options.temperature === 'number' ? options.temperature : 'default'}] [maxTokens=${typeof options.maxTokens === 'number' ? options.maxTokens : 'default'}] [deliberate=${getFallbackReasoningStateLabel()}] [tools=${options.tools ? 'on' : 'off'}]`);
        console.log(`System: ${sys ? (sys.content || '').slice(0, 120) + ((sys.content || '').length > 120 ? '…' : '') : '(none)'}`);
      } else if (sub === 'set' || !['temp','maxtokens','deliberate','tools','systemmsg','systemclear'].includes(sub)) {
        try {
          const target = identify(sub === 'set' ? parts[2] : sub);
          const { protocol } = selectProtocol(getModelCapabilities(target), options.protocol);
          options.model = target.qualifiedModel;
          console.log(ui.accent('Model switched to ') + ui.clean(options.model) + ' · ' + protocol);
          await saveSession();
        } catch (error) { console.error(error.message); }
      } else if (sub === 'temp') {
        const v = parseFloat(parts[2]);
        if (Number.isNaN(v)) console.log('Usage: /model temp <number>');
        else { options.temperature = v; console.log(`[Temperature -> ${v}]`); }
      } else if (sub === 'maxtokens') {
        const v = parseInt(parts[2], 10);
        if (Number.isNaN(v)) console.log('Usage: /model maxtokens <number>');
        else { options.maxTokens = v; console.log(`[Max tokens -> ${v}]`); }
      } else if (sub === 'deliberate') {
        let parsed;
        try {
          parsed = parseOnOff(parts[2]);
        } catch (_) {
          parsed = null;
        }
        if (parsed === null) console.log('Usage: /model deliberate <on|off>');
        else {
          options.deliberate = parsed;
          console.log(`[Deliberate mode -> ${getFallbackReasoningStateLabel()}]`);
        }
      } else if (sub === 'tools') {
        let parsed;
        try {
          parsed = parseOnOff(parts[2]);
        } catch (_) {
          parsed = null;
        }
        if (parsed === null) console.log('Usage: /model tools <on|off>');
        else {
          options.tools = parsed;
          console.log(`[Tools -> ${options.tools ? 'on' : 'off'}]`);
        }
      } else if (sub === 'systemmsg') {
        const text = raw.replace(/^\/model\s+systemmsg\s*/, '');
        const idx = chatHistory.findIndex(m => m.role === 'system');
        if (idx >= 0) chatHistory[idx].content = text;
        else chatHistory.unshift({ role: 'system', content: text });
        await saveSession();
        console.log('[System message set]');
      } else if (sub === 'systemclear') {
        chatHistory = chatHistory.filter(m => m.role !== 'system');
        await saveSession();
        console.log('[System message cleared]');
      } else {
        console.log('Usage: /model [set <id>|temp <n>|maxtokens <n>|deliberate <on|off>|tools <on|off>|systemmsg <text>|systemclear]');
      }
      continue;
    }
    if (input.trim() === '/retry') {
      // Remove last assistant message if present
      for (let i = chatHistory.length - 1; i >= 0; i--) {
        if (chatHistory[i].role === 'assistant') { chatHistory.splice(i, 1); break; }
      }
      await runToolTurn();
      continue;
    }
    if (input.trim() === '/edit') {
      // Edit last user message, drop messages after it, then re-run
      let lastUserIndex = -1;
      for (let i = chatHistory.length - 1; i >= 0; i--) {
        if (chatHistory[i].role === 'user') { lastUserIndex = i; break; }
      }
      if (lastUserIndex === -1) { console.error('No user message to edit.'); continue; }
      const newMsg = await ask('New message: ');
      chatHistory = chatHistory.slice(0, lastUserIndex + 1);
      chatHistory[lastUserIndex].content = buildUserContent(newMsg);
      await runToolTurn();
      continue;
    }
    if (input.trim() === '/reset') {
      // Clear chat history (preserve system message) and tool state
      chatHistory = chatHistory.filter(m => m.role === 'system');
      const cache = (runLocalTool._permCache ||= { read: new Set(), write: new Set() });
      cache.read.clear();
      cache.write.clear();
      runLocalTool._netConsent = false;
      debugEnabled = false;
      logging.enabled = false;
      await saveSession();
      console.log('[Reset: cleared chat history and tool state]');
      continue;
    }
    if (input.trim() === '/restart') {
      // Clear screen, tool state, and permissions (do not modify chat history)
      console.clear();
      const cache = (runLocalTool._permCache ||= { read: new Set(), write: new Set() });
      cache.read.clear();
      cache.write.clear();
      runLocalTool._netConsent = false;
      debugEnabled = false;
      logging.enabled = false;
      console.log('[Restarted: cleared screen and tool state]');
      continue;
    }
    if (input.trim() === '/clear') {
      // Clear the terminal screen
      console.clear();
      continue;
    }
    if (input.trim() === '/exit') break;
    if (input.trim().startsWith('/')) {
      const cmd = input.trim().split(/\s+/)[0];
      console.error(`Unknown command: ${cmd}. Type /help for commands.`);
      continue;
    }
    if (options.tools) await agenticExchange(input);
    else await chatOnce(input, screen);
  }
  rl.close();
}

async function main() {
  if (managementCommandHandled) return;
  if (options.update) {
    runUpdateAndExit();
    return; // process will exit in handler
  }

  if (options.setDefaultModel) {
    const cfg = readConfig();
    cfg.defaultModel = options.setDefaultModel;
    const ok = writeConfig(cfg);
    if (ok) {
      console.log(`Default model set to ${options.setDefaultModel}`);
      process.exit(0);
    } else {
      process.exit(1);
    }
    return;
  }

  if (executing && options.interactive) program.error('exec cannot be combined with --interactive.');
  const interactiveRequested = Boolean(resumedSessionName) || options.interactive || (!prompt && process.stdin.isTTY);
  if (interactiveRequested) {
    await startInteractive();
    return;
  }

  if (!prompt && !interactiveRequested) {
    console.error('Error: Missing prompt. Provide a prompt or use --interactive.');
    process.exit(1);
  }

  await chatOnce(prompt);
}

main().catch(error => program.error(error.message));
