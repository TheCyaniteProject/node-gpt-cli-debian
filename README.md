# Amnestic CLI

A provider-aware command-line client for OpenAI, LM Studio and OpenRouter, written in modern
JavaScript for Node.js. It supports one-shot prompts, interactive conversations,
streaming, persistent sessions, local tools, multiple OpenAI-compatible request
protocols, and human- or machine-readable output.

The project is undergoing a major architectural overhaul. The provider,
conversation, protocol, history, session, retry, output, and tool-policy
foundations described here are implemented. Some interactive commands and tool
executors still use transitional internals; see [Current limitations](#current-limitations).

## Requirements

- Node.js 20 or newer
- npm
- For OpenAI, use Codex sign-in or set `OPENAI_API_KEY`
- For OpenRouter, set `OPENROUTER_API_KEY`
- For LM Studio: a running local server, normally at
  `http://127.0.0.1:1234/v1`

A ChatGPT subscription does not include OpenAI API usage or credits.

## Install

On Linux, run the installer from the checkout as your regular user.

```sh
./installer/install.sh -y
amnestic --help
```

This installs an executable at `~/.local/bin/amnestic`. If that directory is
missing from PATH, the installer adds it to `~/.profile`. Start a new login
shell to pick up profile changes. The launcher points to this checkout, so
rerun the installer if you move it. Omit `-y` for optional provider prompts.

For npm linking on other platforms or to install both `amnestic` and `gpt`:

```sh
npm install
npm link
```

Alternatively, run the platform launcher directly:

```sh
./cli/amnestic --help
```

Windows:

```bat
cli\amnestic.cmd --help
```

The repository also contains Linux/WSL and Windows installers in
`installer/`. Review those scripts before using them. The legacy update command
has not yet been replaced with the planned verified, versioned update mechanism.

## Quick start

Run `amnestic` to open the full-screen workspace. Page Up and Page Down scroll
the conversation while the prompt stays visible. Exit with `/exit` or Ctrl+D
to restore your shell. Use `amnestic --no-alt-screen` for inline chat.

Use `/models opr` to discover
OpenRouter models and `/model opr:openai/gpt-4.1-mini` to switch. Switching
preserves the conversation, so the next request includes prior context.
Use `/new` first to start with a fresh conversation.

`/status` shows the current directory, model, session and tool permissions.
`/diff` shows tracked changes since HEAD. Press Tab for command completion
or Esc to cancel a tool-enabled request.

```sh
amnestic -m oai:gpt-4.1-mini
amnestic -m lms:qwen3-coder
git diff | amnestic exec -m opr:openai/gpt-4.1-mini -r "Review this patch"
```

## Provider setup

OpenRouter uses Chat Completions and accepts vendor-qualified IDs, including variant suffixes.

```sh
export OPENROUTER_API_KEY="your-api-key"
amnestic providers test opr
amnestic models list --provider opr
```

### OpenAI with Codex

Amnestic installs its own OpenAI runtime through npm. No separate Codex
installation or PATH configuration is required.

Run `amnestic`, enter `/login openai`, and choose **Browser** or
**Code**. Check active OAuth logins with `/login`. Signed-in OpenAI requests
use your Codex allowance, including one-shot requests in later sessions.
Use `/models oai` to see available models and `/model oai:codex-default` to
let Codex choose. Use `/logout openai` to return to API key mode.

### OpenAI with an API key

```sh
export OPENAI_API_KEY="your-api-key"
amnestic providers test openai
```

LM Studio:

```sh
export LM_STUDIO_BASE_URL="http://127.0.0.1:1234/v1"
amnestic providers test lmstudio
```

`OPENAI_API_KEY` is only needed in OpenAI API key mode. Set `LM_STUDIO_API_KEY`
if your LM Studio server requires authentication.

Run the diagnostic from the same shell as `amnestic`. If LM Studio runs on
another machine, use its reachable address in `LM_STUDIO_BASE_URL`.
For WSL 2 in NAT mode with LM Studio running on Windows, use the Windows
host IP and enable **Serve on Local Network** in LM Studio. With WSL 2
mirrored networking, you can use `127.0.0.1`.

## Quick start

One-shot prompt:

```sh
amnestic Explain why atomic file writes matter
```

Interactive mode:

```sh
amnestic chat
```

Type `/` to browse commands. Try `/models` to search a provider, `/plan` to
inspect a project before editing, or `/resume` to reopen a saved session.
See the [interactive command reference](USAGE.md#interactive-commands).

Select OpenAI or LM Studio explicitly:

```sh
amnestic --model oai:gpt-4.1-mini "Summarize this directory"
amnestic --model lms:qwen3-coder "Explain this function"
```

Use a session:

```sh
amnestic --session overhaul "Review the current architecture"
amnestic sessions resume overhaul
```

Machine-readable output:

```sh
amnestic --json --no-stream "Return a short status"
amnestic --jsonl "Stream a short status"
```

## Using the engine from a GUI

Install this package in the GUI's Node.js backend and import it by package name.
Importing the package does not parse arguments or start a terminal. Each
`createChatEngine()` instance owns one conversation. Workspace tools and
attachments use the Node process's working directory.

```js
import { createChatEngine } from "amnestic-cli";

const chat = createChatEngine({
  options: { model: "lms:local", tools: false },
  onEvent(event) {
    if (event.type === "text-delta") console.log(event.delta);
  },
});

const controller = new AbortController();
const result = await chat.send("Explain this project", { signal: controller.signal });
// result.text contains the complete answer. Render it only once.
```

Call `controller.abort()` to cancel. Await each turn before switching models
or changing sessions. For a tool-enabled client, set `tools: true` and supply
an async `confirm({ message, preview, code, summary, signal })` callback.
Display the supplied details and return `true` to approve. Prompts default to
denial. Operations already allowed by the permission mode or cached grants
can run without a prompt. Use `chat.setPermissionMode(mode)` or
`chat.setPlan(true)` to change the policy and clear grants.

- Read `chat.state.chatHistory`, `chat.state.todoList`, `chat.state.totals`
  and `chat.context(draft)` for the current view.
- Use `await chat.send(undefined, { retry: true })` to retry the last prompt.
  Pass replacement text to edit it. Use `{ oneShot: true }` for CLI exec behavior.
- Use `await chat.saveSession(file)` to enable automatic saves, then
  `chat.loadSession(file)`, `chat.exportSession(file)`, or `await chat.compact()`.
  `chat.reset()` starts a detached conversation.
- Use `await chat.switchModel(id)`, `await chat.manageTodo({ action: "list" })`,
  and `chat.undo.files()` for model, task and edit controls.

The lower-level `createConversationEngine()` remains available for clients
that supply their own messages and provider clients.

## Core capabilities

- OpenAI, LM Studio and OpenRouter operate independently.
- Model prefixes: `oai:`, `openai:`, `lms:`, `lmstudio:`, `opr:` and `openrouter:`.
- Responses, Chat Completions, and legacy Completions adapters.
- Capability-based automatic protocol selection or explicit `--protocol`.
- Streaming and cancellation-aware shared conversation engine.
- Bounded retries with differentiated rate-limit and quota handling.
- Complete stored sessions with independently limited model-visible history.
- Versioned, atomic session and configuration writes.
- Interactive local tools with schemas, output limits, timeouts, path
  containment, and permission modes.
- Human, raw, JSON, and JSONL output.
- Provider/model diagnostics and redacted request inspection.

## Configuration

Configuration precedence is:

```text
CLI > environment > project > user > built-in defaults
```

User configuration:

```text
$XDG_CONFIG_HOME/amnestic/config.json
~/.config/amnestic/config.json
```

Project configuration:

```text
<workspace>/.amnestic/config.json
```

Inspect configuration:

```sh
amnestic config path
amnestic config sources
amnestic config get history.maxTurns
amnestic config set history.maxTurns 10
```

## Safety

- Provider failures never silently move data to another provider.
- API keys are not stored in sessions or request inspection output.
- Workspace file paths are checked using resolved paths and symlink escapes are
  rejected.
- Web tools reject credential-bearing URLs and private, loopback, link-local,
  and metadata destinations.
- Tool loops, output, request time, and retries are bounded.
- `full-access` is never selected implicitly.

Review every requested tool action. Shell commands, JavaScript, writes, and
network requests can have side effects.

## Documentation

- [USAGE.md](USAGE.md): complete command, option, configuration, session,
  interactive, tool, output, and troubleshooting reference
- [MIGRATION.md](MIGRATION.md): changes from the previous CLI
- [PLAN.md](PLAN.md): authoritative overhaul requirements
- [PROJECT_AUDIT.md](PROJECT_AUDIT.md): original implementation audit

## Development

```sh
npm run check
```

This runs the syntax check and Node test suite. CI covers Node 20 and 22 on
Linux, Windows, and macOS.

## Current limitations

- The updater is still the legacy script and is not yet the planned secure
  release updater.
- Shell completion generation is not implemented.
- Director/Fleet orchestration is not exposed by the CLI.
- Some interactive slash-command parsing and individual tool executors remain
  transitional while they are moved into declarative registries.
