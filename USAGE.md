# GPT Provider CLI usage

This reference documents the currently implemented CLI. Run `gpt --help` or
`gpt <command> --help` to inspect the installed version.

## Command overview

```text
gpt [options] [prompt...]
gpt chat [prompt...]
gpt doctor
gpt inspect-request
gpt config path|get|set|sources
gpt providers list|test
gpt models list|info
gpt sessions list|show|export|delete|rename|resume|fork
```

`chat` is the default command, so `gpt hello world` and
`gpt chat hello world` are equivalent. With no prompt on an interactive
terminal, the CLI starts the REPL.

## Global options

| Option | Purpose |
| --- | --- |
| `-i, --in <file>` | Prepend a UTF-8 file to the user prompt. |
| `-o, --out <file>` | Write the final answer to a file. |
| `-r, --role <text>` | Add a system instruction. |
| `-d, --dev` | Request code-only output and remove one outer code fence. |
| `-m, --model <id>` | Select a model, alias, or qualified model. |
| `--protocol <name>` | Use `auto`, `responses`, `chat-completions`, or `completions`. |
| `--set-default-model <id>` | Persist the default model and exit. |
| `--deliberate` | Make an additional planning request before the answer. |
| `--tools <true|false>` | Enable or disable interactive tool calling. |
| `-t, --temperature <n>` | Set sampling temperature. |
| `--max-tokens <n>` | Set the output-token limit. |
| `-q, --quiet` | Suppress answer output. |
| `--raw` | Print answer text only. |
| `--json` | Print one structured final result. |
| `--jsonl` | Print normalized streaming events, one JSON object per line. |
| `-s, --session <name>` | Load or create `<name>.gptp`. |
| `-I, --interactive` | Start the interactive REPL. |
| `--no-stream` | Disable streaming. |
| `--update` | Run the transitional legacy updater. |

`--raw`, `--json`, and `--jsonl` are mutually exclusive.

### Prompt and file examples

```sh
gpt Write a release note for version 2
gpt --in error.log "Find the likely cause"
gpt --in src/app.js --out review.txt "Review this module"
gpt --role "Answer as a security reviewer." "Review this design"
gpt --dev "Write a JavaScript debounce function"
```

The current CLI does not consume piped stdin as prompt input. Use positional
text or `--in`.

## Providers and model addressing

Supported canonical providers:

- `openai`, alias `oai`
- `lmstudio`, alias `lms`

Examples:

```sh
gpt -m oai:gpt-4.1-mini "Hello"
gpt -m openai:gpt-4.1-mini "Hello"
gpt -m lms:qwen3-coder "Hello"
gpt -m lmstudio:qwen3-coder "Hello"
```

Unprefixed models use `defaultProvider`. An explicit prefix always wins.
Unknown prefixes fail rather than being guessed. Requests never fail over to a
different provider automatically.

### Provider commands

```sh
gpt providers list
gpt providers test openai
gpt providers test lmstudio
```

`providers test` checks the models endpoint without sending prompt content. It
reports reachability, credential presence, model count, duration, and a
normalized safe error when unsuccessful.

### Model commands

```sh
gpt models list
gpt models list --provider openai
gpt models list --provider lmstudio
gpt models info oai:gpt-4.1-mini
```

`models list` queries the selected provider. `models info` shows resolved
identity and the current capability record without making a provider request.

### Model aliases

Aliases are stored in the `models` configuration object:

```json
{
  "models": {
    "fast": "oai:gpt-4.1-mini",
    "local": "lms:qwen3-coder"
  }
}
```

Then use:

```sh
gpt -m fast "Summarize this"
gpt -m local "Explain this code"
```

Alias cycles and unknown provider prefixes are rejected.

## Protocol selection

The supported values are:

- `auto`: use the model capability record
- `responses`: OpenAI Responses-compatible input and events
- `chat-completions`: Chat Completions messages and tool calls
- `completions`: legacy text prompt serialization

```sh
gpt --protocol responses -m oai:gpt-4.1-mini "Hello"
gpt --protocol chat-completions -m lms:qwen3-coder "Hello"
```

An explicit unsupported protocol is rejected before a request. Explicit
protocols do not activate endpoint fallback.

Legacy Completions serializes system, developer, user, assistant, and tool
content into a labeled transcript and does not claim native tool support.

## Output modes

Normal mode streams answer text when supported. Status and errors use stderr;
answer data uses stdout.

```sh
gpt "Explain atomic writes"
gpt --raw "Return one word"
gpt --json --no-stream "Give a status"
gpt --jsonl "Stream a status"
```

- `--raw`: answer text only
- `--json`: final result including provider, model, protocol, usage when
  available, duration, finish reason, request ID, and text
- `--jsonl`: normalized events such as request start, text delta, retry,
  tool call, completion, and error
- `--quiet`: suppress answer output

Stable error exit categories include usage, authentication, model access,
temporary rate limiting, quota/billing, networking/timeouts, cancellation, and
internal failures. Cancellation uses exit code 130.

## Configuration

Precedence:

```text
CLI flags > environment > project configuration > user configuration > defaults
```

Paths:

- User: `$XDG_CONFIG_HOME/gpt-cli/config.json`
- Fallback user path: `~/.config/gpt-cli/config.json`
- Project: `<current-directory>/.gpt/config.json`

Commands:

```sh
gpt config path
gpt config sources
gpt config get defaultProvider
gpt config get history
gpt config set defaultProvider lmstudio
gpt config set timeoutMs 90000
```

`config set` parses `true`, `false`, and integer values; other values
remain strings. Writes are atomic and use restrictive permissions where
supported.

### Configuration keys

| Key | Default | Meaning |
| --- | --- | --- |
| `version` | `1` | Configuration schema version. |
| `defaultProvider` | `openai` | Provider for unprefixed models. |
| `defaultModel` | `gpt-4.1-mini` | Default model or alias. |
| `protocol` | `auto` | Default protocol selection. |
| `timeoutMs` | `60000` | Request timeout, from 1,000 to 600,000 ms. |
| `deliberate` | `false` | Enable the additional planning request. |
| `history.maxTurns` | `20` | Maximum prior turns sent to a model. |
| `history.maxTokens` | `50000` | Estimated prior-history token limit. |
| `retry.maxAttempts` | `3` | Maximum provider attempts. |
| `retry.baseDelayMs` | `500` | Initial retry delay. |
| `retry.maxDelayMs` | `8000` | Maximum retry delay. |
| `retry.maxElapsedMs` | `30000` | Total retry time limit. |
| `tools.preset` | `coding` | Intended tool preset. |
| `tools.permissionMode` | `ask` | Effective tool permission mode. |
| `providers.lmstudio.baseUrl` | `http://127.0.0.1:1234/v1` | LM Studio endpoint. |
| `models` | `{}` | Model alias map. |

History limit semantics:

- `-1`: unlimited
- `0`: no prior conversation turns
- positive integer: maximum prior turns or estimated tokens

Instructions and the current request remain eligible when prior history is
zero. Tool-call/result groups are never split.

### Environment variables

| Variable | Purpose |
| --- | --- |
| `OPENAI_API_KEY` | OpenAI API credential. |
| `OPENAI_ORG_ID` | Optional OpenAI organization. |
| `OPENAI_PROJECT_ID` | Optional OpenAI project. |
| `LM_STUDIO_BASE_URL` | LM Studio-compatible base URL. |
| `LM_STUDIO_API_KEY` | Optional LM Studio credential. |
| `GPT_DEFAULT_PROVIDER` | Override default provider. |
| `GPT_DEFAULT_MODEL` | Override default model. |
| `GPT_PROTOCOL` | Override default protocol. |
| `XDG_CONFIG_HOME` | Override user configuration root. |

## Sessions

Sessions use the `.gptp` extension and store complete conversation history,
TODO state, selected settings, and provider/model/protocol metadata. Credentials
are not stored.

```sh
gpt --session project "Start a review"
gpt sessions list
gpt sessions show project
gpt sessions resume project
gpt project.gptp
gpt sessions rename project project-v2
gpt sessions fork project-v2 experiment
gpt sessions export experiment exported.json
gpt sessions delete experiment --force
```

Session writes use a temporary file and atomic rename. Current object-based and
legacy top-level message-array sessions are migrated when read. Corrupt sessions
produce an error and are not silently overwritten.

If exactly one `.gptp` exists in the current directory, it is announced and
selected automatically. If multiple sessions exist, none is silently chosen;
use `--session` or `sessions resume`.

When a session has a saved model and protocol, the CLI restores them. Pass
`--model` or `--protocol` to override the corresponding saved value.

## Deliberate mode

```sh
gpt --deliberate "Compare these approaches"
```

Deliberate mode makes an extra request using the selected provider and model,
then supplies short planning notes to the answer request. It is off by default
and adds latency and API usage. It does not expose or claim access to hidden
chain-of-thought.

Interactive control:

```text
/model deliberate on
/model deliberate off
```

## Interactive mode

Start with:

```sh
gpt
gpt chat
gpt --interactive
gpt sessions resume project
```

Useful slash commands:

| Command | Purpose |
| --- | --- |
| `/help` | Show interactive help. |
| `/exit` | Exit the REPL. |
| `/clear` | Clear the terminal. |
| `/save <file>` | Save the transcript. |
| `/retry` | Retry the previous user request. |
| `/edit` | Edit/re-enter the previous request. |
| `/reset` | Clear conversation history. |
| `/restart` | Reset the active conversation state. |
| `/model` | Show current model settings. |
| `/model set <id>` | Change model. |
| `/model temp <n>` | Change temperature. |
| `/model maxtokens <n>` | Change output-token limit. |
| `/model deliberate <on|off>` | Toggle deliberate mode. |
| `/model tools <on|off>` | Toggle tool calling. |
| `/model systemmsg <text>` | Set a system instruction. |
| `/model systemclear` | Remove system instructions. |
| `/perms list` | Show cached permissions. |
| `/perms clear` | Clear cached permissions. |
| `/log on|off` | Toggle tool logging. |
| `/log set <file>` | Select log file. |
| `/debug on|off` | Toggle debug output. |
| `/diff on|off` | Toggle write diff previews. |
| `/diff threshold <n>` | Set diff threshold. |
| `/diff maxlines <n>` | Limit displayed diff lines. |
| `/todo list` | List session TODOs. |
| `/todo add <text>` | Add a TODO. |
| `/todo update ...` | Update a TODO. |
| `/todo complete ...` | Complete a TODO. |
| `/todo delete ...` | Delete a TODO. |

Pressing `F` during an active interactive request attempts cancellation.
Tool-disabled interactive turns use the shared streaming conversation path.
Tool-enabled turns currently use bounded non-streaming model iterations.

## Tools

The interactive model may request these tools when tools are enabled:

| Tool | Capability |
| --- | --- |
| `fetch_url` | Fetch bounded HTTP(S) text content. |
| `web_search` | Search the web and optionally fetch result pages. |
| `run_command` | Run a shell command in the workspace. |
| `run_javascript` | Execute JavaScript with Node.js. |
| `search_files` | Search workspace paths by text. |
| `path_exists` | Check whether a path exists. |
| `read_dir` | List a directory. |
| `read_file` | Read bounded text content. |
| `write_file` | Create or replace a text file. |
| `patch_file` | Apply line, regex, append, or prepend edits. |
| `get_git_history` | Read structured Git history. |
| `manage_todo` | Change TODO state stored in the session. |

Tool calls use one shared bounded model/tool loop. Arguments are checked against
their schemas, tool output is capped, cumulative output and iteration counts are
limited, and tool calls have timeouts.

Permission modes:

- `plan`: inspection/proposals only
- `read-only`: inspection, no mutation
- `ask`: prompt for consequential actions
- `workspace-write`: permit workspace-scoped changes, ask more broadly
- `full-access`: explicit high-risk access; never selected automatically

Filesystem access checks real workspace paths, symlinks, and nonexistent write
targets. Web access rejects non-HTTP protocols, URL credentials, loopback,
private, link-local, and common metadata destinations, including redirect
targets.

## Diagnostics

```sh
gpt doctor
gpt inspect-request
gpt inspect-request --model lms:qwen3-coder
gpt inspect-request --protocol chat-completions
```

`doctor` checks Node version, configuration path, workspace availability,
OpenAI credential presence, and LM Studio configuration.

`inspect-request` performs no provider request. It shows the resolved provider,
model, qualified model, protocol and reason, base URL host, history policy, and
tool settings without exposing credentials.

## Retry and error behavior

Temporary request, token, and concurrency limits may retry with bounded
exponential backoff and jitter. The CLI understands `Retry-After`,
`x-ratelimit-reset-requests`, and `x-ratelimit-reset-tokens`.

Quota, budget, credit, billing, invalid credential, inaccessible model, invalid
request, and unsupported protocol errors are not automatically retried.
Partially streamed output is not replayed.

Provider failures are normalized with category, provider, model, protocol,
status, provider code/type, request ID, retryability, safe summary, and suggested
action where available. Ordinary failures should not expose SDK stack traces.

## Troubleshooting

### OpenAI key missing or invalid

```sh
export OPENAI_API_KEY="your-api-key"
gpt providers test openai
```

API billing is separate from ChatGPT subscriptions. Check the API project,
organization, budget, credits, and billing status for quota failures.

### LM Studio connection refused

Start the LM Studio local server, confirm its port, then run:

```sh
export LM_STUDIO_BASE_URL="http://127.0.0.1:1234/v1"
gpt providers test lmstudio
gpt models list --provider lmstudio
```

### Model unavailable

```sh
gpt models list --provider openai
gpt models list --provider lmstudio
```

Check the provider prefix and whether the active OpenAI project or LM Studio
server exposes the requested model.

### Configuration errors

```sh
gpt config path
gpt config sources
gpt doctor
```

Configuration JSON, enum values, URLs, history limits, and timeout ranges are
validated at startup.

## Transitional limitations

- The legacy updater is not yet replaced by a verified release updater.
- Shell completion generation is not implemented.
- Director/Fleet orchestration is not exposed through the CLI.
- Some slash-command parsing and individual tool executors remain transitional.
- Tool-enabled interactive responses are non-streaming.
- Piped standard input is not consumed as a prompt.

