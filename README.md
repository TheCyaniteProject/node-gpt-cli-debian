# GPT Provider CLI

A provider-aware command-line client for OpenAI and LM Studio, written in modern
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
- For OpenAI: an API key in `OPENAI_API_KEY`
- For LM Studio: a running local server, normally at
  `http://127.0.0.1:1234/v1`

A ChatGPT subscription does not include OpenAI API usage or credits.

## Install

From the repository:

```sh
npm install
npm link
```

Alternatively, run the platform launcher directly:

```sh
./cli/gpt --help
```

Windows:

```bat
cli\gpt.cmd --help
```

The repository also contains transitional Linux/WSL and Windows installers in
`installer/`. Review those scripts before using them. The legacy update command
has not yet been replaced with the planned verified, versioned update mechanism.

## Provider setup

OpenAI:

```sh
export OPENAI_API_KEY="your-api-key"
gpt providers test openai
```

LM Studio:

```sh
export LM_STUDIO_BASE_URL="http://127.0.0.1:1234/v1"
gpt providers test lmstudio
```

`OPENAI_API_KEY` is only needed for OpenAI models. Set `LM_STUDIO_API_KEY`
if your LM Studio server requires authentication.

Run the diagnostic from the same shell as `gpt`. If LM Studio runs on
another machine, use its reachable address in `LM_STUDIO_BASE_URL`.
For WSL 2 in NAT mode with LM Studio running on Windows, use the Windows
host IP and enable **Serve on Local Network** in LM Studio. With WSL 2
mirrored networking, you can use `127.0.0.1`.

## Quick start

One-shot prompt:

```sh
gpt Explain why atomic file writes matter
```

Interactive mode:

```sh
gpt chat
```

Select OpenAI or LM Studio explicitly:

```sh
gpt --model oai:gpt-4.1-mini "Summarize this directory"
gpt --model lms:qwen3-coder "Explain this function"
```

Use a session:

```sh
gpt --session overhaul "Review the current architecture"
gpt sessions resume overhaul
```

Machine-readable output:

```sh
gpt --json --no-stream "Return a short status"
gpt --jsonl "Stream a short status"
```

## Core capabilities

- OpenAI and LM Studio operate independently.
- Model prefixes: `oai:`, `openai:`, `lms:`, and `lmstudio:`.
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
$XDG_CONFIG_HOME/gpt-cli/config.json
~/.config/gpt-cli/config.json
```

Project configuration:

```text
<workspace>/.gpt/config.json
```

Inspect configuration:

```sh
gpt config path
gpt config sources
gpt config get history.maxTurns
gpt config set history.maxTurns 10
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
- Tool-enabled interactive responses currently use non-streaming model turns.
- Standard input is not yet consumed as a prompt; provide positional prompt text
  or use `--in`.
