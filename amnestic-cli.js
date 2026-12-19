#! /usr/bin/env node
import { Command, InvalidArgumentError } from "commander";
import fs from "fs";
import { homedir } from "node:os";
import readline from "readline";
import path from "path";
import { fileURLToPath } from "url";
import { spawn, spawnSync } from "child_process";
import { DEFAULT_CONFIG, getProjectConfigPath, getUserConfigPath, loadConfig, readUserConfig, validateConfig, saveDefaultModel, writeUserConfig } from "./src/config/config.js";
import { PROVIDER_PREFIXES, resolveModel } from "./src/models/resolve-model.js";
import { selectProtocol } from "./src/protocols/select-protocol.js";
import { createChatEngine } from "./src/conversation/engine.js";
import { readSession, writeSession } from "./src/sessions/session-store.js";
import { listProviderModels, testProviderConnection } from "./src/providers/discovery.js";
import { PERMISSION_MODES } from "./src/tools/policy.js";
import { createOutputWriter, resolveOutputMode } from "./src/cli/output.js";
import { exitCodeForError } from "./src/cli/exit-codes.js";
import { normalizeError } from "./src/errors/normalize-error.js";
import { askQuestion } from "./src/repl/ask.js";

import { openScreen, useScreen } from "./src/repl/screen.js";
import { createUsageMonitor } from "./src/repl/codex-usage.js";
import { createDisplay } from "./src/repl/display.js";

import { commandNames, commands as commandDescriptions } from "./src/repl/commands.js";
import { workspaceFiles, fuzzyFiles, clipboard, projectGuide, runProgram, updateCheckout } from "./src/repl/workspace.js";
import { usageReport } from "./src/conversation/metrics.js";

const program = new Command();

let confirmAction;
const chat = createChatEngine({
  confirm: request => confirmAction?.(request) ?? false,
});
const { config: appConfig, codex, usingCodex, getProviderClient, getModelCapabilities, identify,
  state, options, approvals, catalog, logging, diffPreview, undo, clearApprovals,
  loadSession, saveSession, context, getFallbackReasoningStateLabel } = chat;
let managementCommandHandled = false;
let resumedSessionName;
let defaultCommandPrompt;
let executing = false;

const providerUrl = provider => usingCodex(provider) ? "codex://app-server" : appConfig.providers[provider].baseUrl ||
  process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
const credentials = { openai: 'OPENAI_API_KEY', lmstudio: 'LM_STUDIO_API_KEY', openrouter: 'OPENROUTER_API_KEY' };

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
  if (segments.some(key => ["__proto__", "prototype", "constructor"].includes(key))) throw new Error("Invalid setting.");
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
  const next = readUserConfig();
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
  .option('-m, --model <id>', 'Model or alias (oai:ID, lms:ID, opr:vendor/ID)', options.model)
  .option('--protocol <protocol>', 'API protocol: auto, responses, chat-completions, or completions', parseProtocol, appConfig.protocol)
  .option('--set-default-model <id>', 'Set and save the default model, then exit')
  .option('--deliberate', 'Use an additional planning request before answering', options.deliberate)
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

Object.assign(options, program.opts());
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

if (options.in) {
  try {
    options.inputText = fs.readFileSync(options.in, 'utf8');
  } catch (e) {
    console.log(e);
    process.exit(1);
  }
}

let meter = "";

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

if (resumedSessionName) {
  state.sessionFile = ensureGptpExt(resumedSessionName);
} else if (options.session) {
  state.sessionFile = ensureGptpExt(options.session);
} else if (!executing && !managementCommandHandled) {
  const auto = findCwdSessionFile();
  if (auto) {
    state.sessionFile = auto;
    console.error(`Using session: ${state.sessionFile}`);
  }
}

if (state.sessionFile && (resumedSessionName || fs.existsSync(state.sessionFile))) {
  try { loadSession(state.sessionFile, {
    restoreModel: program.getOptionValueSource('model') === 'default',
    restoreProtocol: program.getOptionValueSource('protocol') === 'default',
  }); }
  catch (error) {
    console.error('Unable to load session: ' + error.message);
    if (resumedSessionName) process.exit(1);
    process.exitCode = 1;
    state.sessionFile = undefined;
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

async function chatOnce(userInput, screen) {
  const stdout = screen || process.stdout;
  const console = screen?.console || globalThis.console;
  const controller = new AbortController();
  screen?.setCancel(() => controller.abort());

  const spinner = createSpinner("Working", screen).start();
  const outputWriter = createOutputWriter({ mode: outputMode, stdout });
  let printedDelta = false;
  try {
    const streamingEnabled = options.stream && !options.dev && outputMode !== 'json';
    const result = await chat.send(userInput, {
      oneShot: true, stream: streamingEnabled, signal: controller.signal,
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
    const reply = result.text;
    if (!options.quiet) {
      if (outputMode === 'json') outputWriter.result({ ...result, text: reply });
      else if (!streamingEnabled) outputWriter.result({ ...result, text: reply });
      else if (outputMode !== 'jsonl') stdout.write('\n');
    }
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

function expandHome(value) {
  return value.replace(/^~(?=$|[\\/])/, () => homedir());
}

function statusFields(usage, showCodexUsage) {
  const target = identify(options.model);
  return {
    model: target.qualifiedModel,
    directory: process.cwd(),
    session: state.sessionFile || 'unsaved',
    ...(target.provider === 'openai' ? { auth: codex.active() ? 'Codex OAuth' : 'API key' } : {}),
    ...(showCodexUsage() ? usage.details() : {}),
    protocol: selectProtocol(getModelCapabilities(target), options.protocol).protocol,
    tools: options.tools ? appConfig.tools.permissionMode : 'off',
    turns: state.chatHistory.filter(m => m.role === 'user').length,
  };
}

async function startInteractive() {
  let files, indexedAt = 0, indexedDirectory;
  const showCodexUsage = () => usingCodex(identify(options.model).provider);
  const usage = createUsageMonitor(codex, () => screen?.redraw());
  const status = draft => ({
    card: () => statusFields(usage, showCodexUsage),
    model: interactiveModelLabel(),
    context: draft && !/^[!/]/.test(draft) ? context(draft).meter : meter,
    usage: showCodexUsage() ? usage.summary() : null,
    tools: options.tools ? appConfig.tools.permissionMode : 'off',
    directory: process.cwd(),
    session: state.sessionFile,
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
    if (line.startsWith('/cd ')) {
      const fragment = line.slice(4);
      const base = fragment.slice(0, fragment.lastIndexOf('/') + 1);
      const prefix = fragment.slice(base.length);
      try {
        const matches = fs.readdirSync(expandHome(base) || '.', { withFileTypes: true })
          .filter(entry => entry.isDirectory() && entry.name.startsWith(prefix))
          .map(entry => base + entry.name + '/');
        return [matches, fragment];
      } catch { return [[], fragment]; }
    }
    const mention = line.match(/(?:^|\s)@(\S*)$/);
    if (mention && !line.startsWith("!")) {
      if (!files || indexedDirectory !== process.cwd() || Date.now() - indexedAt > 5000) {
        indexedDirectory = process.cwd();
        try { files = workspaceFiles(); } catch { files = []; }
        indexedAt = Date.now();
      }
      return [fuzzyFiles(files, mention[1]), "@" + mention[1]];
    }
    const todoSubs = ['list','add','update','complete','delete'];
    const permsSubs = ['list','clear'];
    const logSubs = ['on','off','set'];
    const debugSubs = ['on','off'];
    const modelIds = ['oai:', 'lms:', 'opr:', ...Object.keys(appConfig.models)];
    const modelSubs = [...modelIds, 'alias', 'reasoning', 'fallback', 'default', 'set','temp','maxtokens','deliberate','tools','systemmsg','systemclear'];
    const diffSubs = ['on','off','threshold','maxlines'];

    const choices = {
      '/permissions ': PERMISSION_MODES,
      '/model reasoning ': ['auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
      '/models ': Object.values(PROVIDER_PREFIXES),
      '/plan ': ['on', 'off'],
    };
    for (const [prefix, values] of Object.entries(choices)) {
      if (line.startsWith(prefix)) {
        const value = line.slice(prefix.length);
        return [values.filter(item => item.startsWith(value)), value];
      }
    }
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
    const modelArg = line.match(/^\/model (?:default|set|fallback) (\S*)$/);
    if (modelArg) return [modelIds.filter(id => id.startsWith(modelArg[1])), modelArg[1]];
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

    const hits = commandNames.filter(c => c.startsWith(line));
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
  chat.applyRole();
  const ui = createDisplay();
  const console = screen?.console || globalThis.console;
  const stdout = screen || process.stdout;
  function showStatus() {
    console.log(ui.card(statusFields(usage, showCodexUsage)));
  }
  if (screen) {
    if (!state.chatHistory.some(message => message.role === 'user')) {
      console.log('What would you like to work on?\n');
      console.log('  /model    Switch models or providers');
      console.log('  /login    List OAuth logins');
      console.log('  /status   Inspect the current session');
      console.log('  /diff     Review tracked changes\n');
    }
    for (const message of state.chatHistory) {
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

  async function askYesNo(promptText, signal) {
    while (true) {
      const ans = (await ask(`${promptText} [y/n]: `, { signal })).trim().toLowerCase();
      if (ans === 'y' || ans === 'yes') return true;
      if (ans === 'n' || ans === 'no') return false;
    }
  }

  async function askApproveDenyShow(promptText, showContent, summaryText, signal) {
    while (true) {
      if (summaryText) console.log(`[Summary] ${summaryText}`);
      const ans = (await ask(`${promptText} [y/n/show]: `, { signal })).trim().toLowerCase();
      if (ans === 'y' || ans === 'yes') return true;
      if (ans === 'n' || ans === 'no') return false;
      if (ans === 'show' || ans === 's') {
        console.log('[Showing full JavaScript code]');
        console.log(`{\n${String(showContent || '')}\n}`);
      }
    }
  }

  function handleNotification(event) {
    if (event.type === 'tool-message') console.log(event.text);
  }
  confirmAction = ({ message, code, summary, preview, signal }) => {
    if (preview) console.log(colorizePatch(preview));
    if (code !== undefined) return askApproveDenyShow(message, code, summary, signal);
    return askYesNo(message, signal);
  };

  async function renderTurn(userInput, review, signal, retry) {
    const spinner = createSpinner('Working', screen).start();
    let printing = false;
    function finishLine() {
      if (printing) stdout.write('\n');
      printing = false;
    }
    try {
      const { text: reply } = await chat.send(userInput, {
        signal, review, retry,
        onEvent(event) {
          handleNotification(event);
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
      });
      if (!printing && !options.quiet && reply) console.log(ui.accent('• ') + reply);
      if (options.out) fs.writeFileSync(options.out, reply);
    } finally {
      spinner.stop();
      finishLine();
    }
  }

  async function runToolTurn(userInput, review = false, retry = false) {
    // Escape cancels generation. Keep the original F shortcut.
    const controller = new AbortController();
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
      await renderTurn(userInput, review, controller.signal, retry);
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
      if (!screen && process.stdin.isTTY) {
        process.stdin.off('data', onData);
        try { process.stdin.setRawMode(!!prevRaw); } catch(_) {}
      }
    }
  }

  async function pick(title, choices, search = true) {
    if (!choices.length) { console.log('No matches.'); return null; }
    if (screen) return screen.select(title, choices, search);
    let matches = choices;
    while (true) {
      console.log(title);
      matches.slice(0, 25).forEach((label, i) => console.log('  ' + (i + 1) + '  ' + ui.clean(label)));
      const value = (await ask('Number or filter (blank cancels) › ')).trim();
      if (!value) return null;
      if (matches[Number(value) - 1]) return matches[Number(value) - 1];
      if (choices.includes(value)) return value;
      const exact = choices.find(item => item.slice(4) === value && /^(oai|opr|lms):/.test(item));
      if (exact) return exact;
      matches = choices.filter(name => name.toLowerCase().includes(value.toLowerCase()));
    }
  }

  async function switchModel(id) {
    const { protocol } = await chat.switchModel(id);
    console.log(ui.accent('Model switched to ') + ui.clean(options.model) + ' · ' + protocol);
  }

  async function editConfig(arg) {
    const keys = ['defaultModel', 'defaultProvider', 'protocol', 'history.maxTurns', 'history.maxTokens',
      'contextWindow', 'timeoutMs', 'deliberate', 'tools.permissionMode'];
    const [keyArg, ...values] = arg.split(/\s+/);
    const key = keyArg || (await pick('User settings', keys.map(k => k + '  ·  ' + (getConfigValue(k) ?? 'auto'))))?.split(' ')[0];
    if (!key) return;
    if (!keys.includes(key)) throw new Error('Editable settings: ' + keys.join(', '));
    const value = values.join(' ') || (await ask(key + ' [' + (getConfigValue(key) ?? 'auto') + '] › ')).trim();
    if (!value) return;
    const next = readUserConfig();
    if (key === 'protocol') selectProtocol(getModelCapabilities(identify(options.model)), value);
    if (key === 'defaultModel') next.defaultModel = identify(value).qualifiedModel;
    else assignConfigValue(next, key, value);
    if (key === 'tools.permissionMode' && !PERMISSION_MODES.includes(value)) throw new Error('Invalid permission mode.');
    if (key === 'contextWindow' && (!Number.isInteger(next.contextWindow) || next.contextWindow < 1)) throw new Error('Enter a positive token count.');
    if (key === 'deliberate' && typeof next.deliberate !== 'boolean') throw new Error('Use true or false.');
    validateConfig(next);
    writeUserConfig(next);
    const config = loadConfig();
    const [section, setting] = key.split('.');
    if (setting) appConfig[section][setting] = config[section][setting];
    else appConfig[section] = config[section];
    if (key === 'protocol') options.protocol = appConfig.protocol;
    if (key === 'deliberate') options.deliberate = appConfig.deliberate;
    if (key === 'tools.permissionMode') {
      clearApprovals();
    }
    console.log('Saved ' + key + ' · effective value ' + getConfigValue(key));
  }

  async function sessionCommand(name, arg) {
    if (name === '/resume') {
      const selected = arg || await pick('Resume session', fs.readdirSync('.').filter(f => /\.gptp$/i.test(f)).sort());
      if (!selected) return;
      const file = ensureGptpExt(selected);
      if (!state.sessionFile && state.chatHistory.some(m => m.role === 'user') &&
          !await askYesNo('Leave the unsaved conversation?')) return;
      loadSession(file);
      screen?.console.clear();
      if (!screen) showStatus();
      for (const message of state.chatHistory) {
        if (['user', 'assistant'].includes(message.role) && message.content) {
          console.log((message.role === 'user' ? '› ' : '• ') + (message.prompt || message.content));
        }
      }
      return;
    }
    if (name === '/export') {
      const file = !arg || ['md', 'json'].includes(arg)
        ? (state.sessionFile || 'conversation').replace(/\.gptp$/i, '') + '.' + (arg || 'md') : arg;
      chat.exportSession(file);
      console.log('Exported ' + file);
      return;
    }
    const dest = arg || (await ask('New session name › ')).trim();
    if (!dest) return;
    const file = ensureGptpExt(dest);
    chat.moveSession(file, { rename: name === '/rename' });
    console.log('Active session: ' + file);
  }

  async function compact() {
    const controller = new AbortController();
    screen?.setCancel(() => controller.abort());
    try {
      const count = await chat.compact({ signal: controller.signal });
      if (!count) { console.log('No messages to compact.'); return; }
      console.log('Compacted ' + count + ' messages. Originals retained for export.');
    } finally { screen?.setCancel(null); }
  }

  let previousDirectory;
  async function extraCommand(command) {
    const name = command.split(/\s+/)[0];
    const arg = command.slice(name.length).trim();
    if (command.startsWith('!')) {
      const script = command.slice(1).trim();
      if (!script) throw new Error('Usage: !command');
      const result = spawnSync(script, { shell: true, encoding: 'utf8', timeout: 60000, maxBuffer: 1000000 });
      if (result.error) throw result.error;
      console.log([result.stdout, result.stderr, 'Exit ' + result.status].filter(Boolean).join('\n'));
      return true;
    }
    switch (name) {
      case '/cd': {
        const current = process.cwd();
        if (arg) {
          const target = arg === '-' ? previousDirectory : expandHome(arg.replace(/^(["'])(.*)\1$/, '$2'));
          if (!target) throw new Error('No previous directory.');
          // Resolve existing files before changing how relative paths are interpreted.
          const session = state.sessionFile && path.resolve(state.sessionFile);
          const logFile = path.resolve(logging.file);
          process.chdir(target);
          if (process.cwd() !== current) {
            previousDirectory = current;
            state.sessionFile = session;
            logging.file = logFile;
            clearApprovals();
            undo.clear(process.cwd());
          }
        }
        console.log('Working directory: ' + ui.clean(process.cwd()));
        break;
      }
      case '/context': {
        const info = context();
        console.log('Estimated conversation: ' + info.estimatedTokens + ' tokens · ' + info.omittedTurns + ' prior turns omitted');
        if (info.budget) console.log(info.remaining + ' remaining of ' + info.budget + ' (' + info.label + ' budget)');
        if (info.label === 'history') console.log('Model capacity unknown. Set /config contextWindow <tokens> for a model estimate.');
        break;
      }
      case '/usage':
        console.log(usageReport(state.totals));
        if (showCodexUsage()) {
          await usage.refresh(true);
          for (const [label, value] of Object.entries(usage.details())) console.log(label + '  ' + value);
        }
        break;
      case '/compact': await compact(); break;
      case '/fork': case '/resume': case '/rename': case '/export': await sessionCommand(name, arg); break;
      case '/permissions': case '/plan': {
        const mode = appConfig.tools.permissionMode;
        let next = arg;
        if (name === '/plan') {
          if (arg && !['on', 'off'].includes(arg)) throw new Error('Usage: /plan [on|off]');
          const enabled = arg ? arg === 'on' : mode !== 'plan';
          next = chat.setPlan(enabled);
        } else {
          if (!next) next = await pick('Tool permissions', PERMISSION_MODES, false);
          if (!next) break;
          chat.setPermissionMode(next);
        }
        console.log('Permission mode: ' + next);
        break;
      }
      case '/review': {
        const git = (...args) => runProgram('git', args, process.cwd());
        let base = [];
        try { git('rev-parse', '--verify', 'HEAD'); base = ['HEAD']; }
        catch { base = ['--cached']; }
        let patch = git('diff', '--no-ext-diff', '--no-textconv', ...base, '--', '.');
        const untracked = runProgram('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], process.cwd(), { raw: true }).split('\0').filter(Boolean);
        if (untracked.length && await askYesNo('Include untracked files in the review?\n' + untracked.join('\n'))) {
          for (const name of untracked) {
            if (fs.lstatSync(name).isSymbolicLink()) continue;
            if (fs.statSync(name).size + Buffer.byteLength(patch) > 200000) throw new Error('Review exceeds 200 KB.');
            const content = fs.readFileSync(name);
            if (!content.includes(0)) patch += '\nNew file: ' + name + '\n' + content.toString('utf8');
          }
        }
        if (!patch) { console.log('No changes to review.'); break; }
        if (Buffer.byteLength(patch) > 200000) throw new Error('Diff exceeds 200 KB. Review a smaller change set.');
        await runToolTurn('Review this Git diff. Report concrete bugs, locations and missing tests. Do not make edits. ' + arg + '\n' + patch, true);
        break;
      }
      case '/undo': {
        const files = undo.files();
        if (!files.length) throw new Error('No file edits to undo in this session.');
        if (await askYesNo('Undo the last agent edits?\n' + files.join('\n'))) {
          console.log('Restored ' + undo.undo().length + ' file(s).');
        }
        break;
      }
      case '/models': {
        const [filter, ...query] = arg.split(/\s+/);
        const provider = filter ? resolveModel(filter + ':model').provider :
          await pick('Choose provider', Object.keys(PROVIDER_PREFIXES), false);
        if (!provider) break;
        const models = await listProviderModels({ provider, client: getProviderClient(provider), signal: AbortSignal.timeout(30000) });
        const ids = models.map(m => {
          const id = PROVIDER_PREFIXES[provider] + ':' + m.id;
          catalog.set(id, m);
          return id;
        }).filter(id => id.toLowerCase().includes(query.join(' ').toLowerCase()));
        const selected = await pick('Choose model', ids);
        if (selected) await switchModel(selected);
        break;
      }
      case '/providers': {
        for (const provider of Object.keys(PROVIDER_PREFIXES)) {
          const key = Boolean(process.env[credentials[provider]]);
          const auth = usingCodex(provider) ? 'OAuth' : key ? 'API key set' : provider === 'lmstudio' ? 'no token' : 'missing API key';
          console.log(PROVIDER_PREFIXES[provider] + '  ' + provider + ' · ' + auth + ' · ' + new URL(providerUrl(provider)).host);
          if (!key && !usingCodex(provider) && provider !== 'lmstudio') continue;
          try {
            const models = await listProviderModels({ provider, client: getProviderClient(provider), signal: AbortSignal.timeout(5000) });
            console.log('  Available · ' + models.length + ' models');
          } catch { console.log('  Unavailable or access denied'); }
        }
        break;
      }
      case '/config': await editConfig(arg); break;
      case '/copy': {
        const text = state.chatHistory.findLast(m => m.role === 'assistant' && m.content)?.content;
        if (!text) throw new Error('No assistant response to copy.');
        const method = clipboard(text);
        console.log(method === 'terminal' ? 'Sent to the terminal clipboard (requires OSC 52 support).' : 'Copied last response.');
        break;
      }
      case '/init':
        fs.writeFileSync('AGENTS.md', projectGuide(), { flag: 'wx' });
        console.log('Created AGENTS.md.');
        break;
      case '/version': {
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
        const revision = fs.existsSync(path.join(__dirname, '.git')) ? runProgram('git', ['rev-parse', '--short', 'HEAD'], __dirname) : 'npm';
        console.log('Amnestic CLI ' + pkg.version + ' · ' + revision + ' · Node ' + process.version + ' · ' + process.platform + '/' + process.arch);
        break;
      }
      case '/update': console.log(await updateCheckout(__dirname, askYesNo)); break;
      default: return false;
    }
    return true;
  }

  if (prompt) {
    screen?.console.log('› ' + prompt);
    await runToolTurn(prompt);
  }
  while (!rl.closed) {
    meter = context().meter;
    const showUsage = showCodexUsage();
    if (showUsage) {
      const loading = usage.refresh();
      if (!screen) await loading;
    } else usage.clear();
    if (!screen) {
      const quota = showUsage ? '  ·  ' + usage.summary() : '';
      console.log(ui.dim('\n  ' + ui.clean(interactiveModelLabel()) + quota + '  ·  ' + meter + '  ·  tools ' + (options.tools ? 'on' : 'off')));
    }
    const input = await ask(ui.accent('› '));
    if (!input) continue;
    const command = input.trim();
    try {
      if (await extraCommand(command)) continue;
    } catch (error) {
      console.error(error.message);
      continue;
    }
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
      chat.reset();
      if (!screen) showStatus();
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
      console.log('  /models [oai|lms|opr]  Search and select models');
      for (const name of ['cd','usage','context','compact','resume','fork','rename','export','copy','permissions','plan','review','undo','providers','config','init','update','version']) {
        console.log('  /' + name.padEnd(20) + commandDescriptions[name]);
      }
      console.log('  /model alias <name> <id> · /model reasoning <level> · /model fallback <id|off>');
      console.log('  @file to attach · !command to run locally · Esc twice to edit · Alt+Enter for newline');
      console.log('  /model <id>          Switch model, keeping conversation history');
      console.log('  /diff                Show tracked Git changes since HEAD');
      console.log('  /help                Show this help menu');
      console.log('  /exit                Exit interactive mode');
      console.log('  /save <filename>     Save session history and set as active session');
      console.log('  /perms [list|clear]  View or clear cached file permissions');
      console.log('  /log [on|off|set <file>]  Log tool calls and args to file');
      console.log('  /debug [on|off]      Print tool calls and command outputs');
      console.log('  /model default <id>  Save the default for future sessions');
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
      async function todo(args) {
        const result = await chat.manageTodo(args, handleNotification);
        if (result.error) console.error(result.error);
      }

      if (sub === 'list' || sub === '') {
        console.log(`[TODO List: ${state.todoList.length} item(s)]`);
        for (const t of state.todoList) {
          const box = t.status === 'completed' ? '[x]' : '[ ]';
          const desc = t.description ? ` — ${t.description}` : '';
          console.log(`  ${box} #${t.id} ${t.title}${desc}`);
        }
        continue;
      }
      if (sub === 'add') {
        if (!rest) { console.log('Usage: /todo add <title> [| <desc>]'); continue; }
        const { title, description } = splitTitleDesc(rest);
        await todo({ action: 'create', title, description });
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
        await todo({ action: 'update', id, title: title || undefined, description });
        continue;
      }
      if (sub === 'complete') {
        const idStr = parts[2];
        const id = Number(idStr);
        if (!Number.isInteger(id)) { console.error('Usage: /todo complete <id>'); continue; }
        await todo({ action: 'complete', id });
        continue;
      }
      if (sub === 'delete') {
        const idStr = parts[2];
        const id = Number(idStr);
        if (!Number.isInteger(id)) { console.error('Usage: /todo delete <id>'); continue; }
        await todo({ action: 'delete', id });
        continue;
      }
      console.error('Unknown /todo subcommand. Type /help for commands.');
      continue;
    }
    if (/^\/save(?:\s|$)/.test(command)) {
      const fname = command.slice(5).trim();
      if (!fname) {
        console.log('Usage: /save <filename>');
      } else {
        try {
          const file = ensureGptpExt(fname);
          if (fs.existsSync(file) && path.resolve(file) !== path.resolve(state.sessionFile || '.') &&
              !await askYesNo('Replace ' + file + '?')) continue;
          await saveSession(file);
          console.log(`Session file: ${state.sessionFile}`);
        } catch (error) { console.error(error.message); }
      }
      continue;
    }
    if (input.trim().startsWith('/perms')) {
      const parts = input.trim().split(/\s+/);
      const sub = parts[1] || '';
      const cache = (approvals.files ||= { read: new Set(), write: new Set() });
      const net = approvals.network === true;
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
        approvals.network = false;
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
      if (sub === 'on') { state.debugEnabled = true; console.log('[Debug on]'); }
      else if (sub === 'off') { state.debugEnabled = false; console.log('[Debug off]'); }
      else { console.log(`[Debug ${state.debugEnabled ? 'on' : 'off'}]`); }
      continue;
    }
    if (/^\/model(?:\s|$)/.test(command)) {
      const raw = input.trim();
      const parts = raw.split(/\s+/);
      const sub = parts[1];
      if (!sub) {
        const sys = state.chatHistory.find(m => m.role === 'system');
        const endpointKind = selectProtocol(getModelCapabilities(identify(options.model)), options.protocol).protocol;
        const endpointLabel = endpointKind === 'chat-completions' ? '/v1/chat/completions' : (endpointKind === 'completions' ? '/v1/completions' : '/v1/responses');
        console.log(`[Model=${options.model}] [endpoint=${endpointLabel}] [temp=${typeof options.temperature === 'number' ? options.temperature : 'default'}] [maxTokens=${typeof options.maxTokens === 'number' ? options.maxTokens : 'default'}] [deliberate=${getFallbackReasoningStateLabel()}] [tools=${options.tools ? 'on' : 'off'}]`);
        console.log(`System: ${sys ? (sys.content || '').slice(0, 120) + ((sys.content || '').length > 120 ? '…' : '') : '(none)'}`);
      } else if (sub === 'alias') {
        try {
          const [, , name, id] = parts;
          if (parts.length !== 4 || !/^[a-zA-Z0-9_-]+$/.test(name) || name === '__proto__') throw new Error('Usage: /model alias <name> <id>');
          const { qualifiedModel } = identify(id);
          const next = readUserConfig();
          next.models[name] = qualifiedModel;
          writeUserConfig(next);
          appConfig.models[name] = qualifiedModel;
          console.log('Alias ' + name + ' → ' + qualifiedModel);
        } catch (error) { console.error(error.message); }
      } else if (sub === 'reasoning') {
        const effort = parts[2];
        if (!effort) console.log('Reasoning effort: ' + (options.reasoning || 'auto'));
        else if (!['auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort)) {
          console.error('Choose auto, none, minimal, low, medium, high or xhigh.');
        } else {
          options.reasoning = effort === 'auto' ? undefined : effort;
          console.log('Reasoning effort: ' + effort);
        }
      } else if (sub === 'fallback') {
        try {
          if (parts[2]) options.fallback = parts[2] === 'off' ? undefined : identify(parts[2]).qualifiedModel;
          console.log('Fallback model: ' + (options.fallback || 'off'));
        } catch (error) { console.error(error.message); }
      } else if (sub === 'default') {
        if (parts.length !== 3) {
          console.error('Usage: /model default <id>');
          continue;
        }
        try {
          const { qualifiedModel } = identify(parts[2]);
          saveDefaultModel(qualifiedModel);
          appConfig.defaultModel = qualifiedModel;
          console.log('Default model set to ' + ui.clean(qualifiedModel) + ' for future sessions.');
        } catch (error) { console.error(error.message); }
      } else if (sub === 'set' || !['temp','maxtokens','deliberate','tools','systemmsg','systemclear'].includes(sub)) {
        try {
          await switchModel(sub === 'set' ? parts[2] : sub);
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
        const idx = state.chatHistory.findIndex(m => m.role === 'system');
        if (idx >= 0) state.chatHistory[idx].content = text;
        else state.chatHistory.unshift({ role: 'system', content: text });
        await saveSession();
        console.log('[System message set]');
      } else if (sub === 'systemclear') {
        state.chatHistory = state.chatHistory.filter(m => m.role !== 'system');
        await saveSession();
        console.log('[System message cleared]');
      } else {
        console.log('Usage: /model [default <id>|set <id>|temp <n>|maxtokens <n>|deliberate <on|off>|tools <on|off>|systemmsg <text>|systemclear]');
      }
      continue;
    }
    if (input.trim() === '/retry') {
      const lastUser = state.chatHistory.findLastIndex(m => m.role === 'user');
      if (lastUser < 0) { console.log('No prompt to retry.'); continue; }
      await runToolTurn(undefined, false, true);
      continue;
    }
    if (input.trim() === '/edit') {
      // Edit last user message, drop messages after it, then re-run
      let lastUserIndex = -1;
      for (let i = state.chatHistory.length - 1; i >= 0; i--) {
        if (state.chatHistory[i].role === 'user') { lastUserIndex = i; break; }
      }
      if (lastUserIndex === -1) { console.error('No user message to edit.'); continue; }
      const initial = state.chatHistory[lastUserIndex].prompt || state.chatHistory[lastUserIndex].content;
      const newMsg = await ask('New message: ', { initial });
      if (!newMsg.trim()) continue;
      await runToolTurn(newMsg, false, true);
      continue;
    }
    if (input.trim() === '/reset') {
      await chat.clearHistory();
      console.log('[Reset: cleared chat history and tool state]');
      continue;
    }
    if (input.trim() === '/restart') {
      // Clear screen, tool state, and permissions (do not modify chat history)
      console.clear();
      chat.resetTools();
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
    try { await runToolTurn(input); } catch (error) { console.error(error.message); }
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
    saveDefaultModel(options.setDefaultModel);
    console.log(`Default model set to ${options.setDefaultModel}`);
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
