# Amnestic CLI usage

This reference documents the currently implemented CLI. Run `amnestic --help` or
`amnestic <command> --help` to inspect the installed version.

## Command overview

```text
amnestic [options] [prompt...]
amnestic chat [prompt...]
amnestic exec [prompt...]
amnestic resume <session>
amnestic doctor
amnestic inspect-request
amnestic config path|get|set|sources
amnestic providers list|test
amnestic models list|info
amnestic sessions list|show|export|delete|rename|resume|fork
```

`chat` is the default command, so `amnestic hello world` and
`amnestic chat hello world` are equivalent. With no prompt on an interactive
terminal, the CLI starts the REPL.

Use `exec` for a single request without local tools. Pass the prompt as arguments
or pipe it on stdin with no prompt or a single `-`. Sessions are opt-in with
`--session` for this command. Use `-I "prompt"` to begin an interactive session
with an initial request.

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
| `--no-alt-screen` | Keep interactive chat in your shell scrollback. |
| `--no-stream` | Disable streaming. |
| `--update` | Run the transitional legacy updater. |

`--raw`, `--json`, and `--jsonl` are mutually exclusive.

### Prompt and file examples

```sh
amnestic Write a release note for version 2
amnestic --in error.log "Find the likely cause"
amnestic --in src/app.js --out review.txt "Review this module"
amnestic --role "Answer as a security reviewer." "Review this design"
amnestic --dev "Write a JavaScript debounce function"
```

For piped input, use `git diff | amnestic exec --role "Review this patch"`.

## OpenAI OAuth and Codex usage

Start an interactive session and enter `/login openai`. Amnestic runs the
[Codex App Server](https://developers.openai.com/codex/app-server/) from its
own pinned npm dependency. It never looks up `codex` on PATH. Existing
Amnestic logins continue to work. If you previously skipped optional
dependencies, run `npm install --include=optional` in the checkout to get
the native runtime for Linux, macOS or Windows on x64 or ARM64.

- **Browser** opens OpenAI sign-in on this machine. A manual URL is shown as well.
- **Code** displays [the device sign-in page](https://auth.openai.com/codex/device)
  and a one-time code. Enter it on that page in a trusted browser. Keep the code private.
- Choose with the arrow keys and Enter or press 1 or 2. In inline mode, enter
  the number or name. Esc cancels full-screen login. Use Ctrl+C in inline mode.

After sign-in, all OpenAI turns and model discovery use Codex, including
`amnestic exec`. The built-in OpenAI default changes to `oai:codex-default`.
Use `/models oai` to find a supported model. Use `--protocol auto` or
`--protocol responses`. Codex controls sampling and output limits, so
`--temperature` and `--max-tokens` apply only to direct provider requests.

When an OpenAI model is selected with OAuth, the footer shows the percentage
remaining in the five-hour and weekly Codex windows. Full-screen mode checks
usage once a minute. Inline mode checks at the next prompt after a minute.
Run `/status` to refresh immediately and see local reset times. Only windows
reported by Codex are shown. A failed read displays “Usage unavailable”
and leaves chat available.

Amnestic uses a private Codex home under `$XDG_CONFIG_HOME/amnestic/codex`
(default `~/.config/amnestic/codex`). Codex manages OAuth credentials there.
Keep this directory private. Signing out leaves your separate Codex CLI
login untouched. Failed or expired authorization never triggers an automatic
API-key retry. Use `/logout openai` to return to API key billing explicitly.
LM Studio and OpenRouter keep using their own credentials.

## Providers and model addressing

Supported canonical providers:

- `openai`, alias `oai`
- `lmstudio`, alias `lms`
- `openrouter`, alias `opr` (Chat Completions)

Examples:

```sh
amnestic -m oai:gpt-4.1-mini "Hello"
amnestic -m openai:gpt-4.1-mini "Hello"
amnestic -m lms:qwen3-coder "Hello"
amnestic -m lmstudio:qwen3-coder "Hello"
amnestic -m opr:openai/gpt-4.1-mini "Hello"
```

Unprefixed models use `defaultProvider`. An explicit prefix always wins.
Unknown prefixes fail rather than being guessed. Requests never fail over to a
different provider automatically.

### Provider commands

```sh
amnestic providers list
amnestic providers test openai
amnestic providers test lmstudio
```

`providers test` checks the models endpoint without sending prompt content. It
reports reachability, credential presence, model count, duration, and a
normalized safe error when unsuccessful.

### Model commands

```sh
amnestic models list
amnestic models list --provider openai
amnestic models list --provider lmstudio
amnestic models info oai:gpt-4.1-mini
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
amnestic -m fast "Summarize this"
amnestic -m local "Explain this code"
```

Alias cycles and unknown provider prefixes are rejected.

## Protocol selection

The supported values are:

- `auto`: use the model capability record
- `responses`: OpenAI Responses-compatible input and events
- `chat-completions`: Chat Completions messages and tool calls
- `completions`: legacy text prompt serialization

```sh
amnestic --protocol responses -m oai:gpt-4.1-mini "Hello"
amnestic --protocol chat-completions -m lms:qwen3-coder "Hello"
```

An explicit unsupported protocol is rejected before a request. Explicit
protocols do not activate endpoint fallback.

Legacy Completions serializes system, developer, user, assistant, and tool
content into a labeled transcript and does not claim native tool support.

## Output modes

Normal mode streams answer text when supported. Status and errors use stderr;
answer data uses stdout.

```sh
amnestic "Explain atomic writes"
amnestic --raw "Return one word"
amnestic --json --no-stream "Give a status"
amnestic --jsonl "Stream a status"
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

- User: `$XDG_CONFIG_HOME/amnestic/config.json`
- Fallback user path: `~/.config/amnestic/config.json`
- Project: `<current-directory>/.amnestic/config.json`

Commands:

```sh
amnestic config path
amnestic config sources
amnestic config get defaultProvider
amnestic config get history
amnestic config set defaultProvider lmstudio
amnestic config set timeoutMs 90000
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
| `OPENROUTER_API_KEY` | OpenRouter credential. |
| `OPENROUTER_BASE_URL` | Override `https://openrouter.ai/api/v1`. |
| `OPENAI_API_KEY` | OpenAI API credential. |
| `OPENAI_ORG_ID` | Optional OpenAI organization. |
| `OPENAI_PROJECT_ID` | Optional OpenAI project. |
| `LM_STUDIO_BASE_URL` | LM Studio-compatible base URL. |
| `LM_STUDIO_API_KEY` | Optional LM Studio credential. |
| `AMNESTIC_DEFAULT_PROVIDER` | Override default provider. |
| `AMNESTIC_DEFAULT_MODEL` | Override default model. |
| `AMNESTIC_PROTOCOL` | Override default protocol. |
| `XDG_CONFIG_HOME` | Override user configuration root. |

## Sessions

Sessions use the `.gptp` extension and store complete conversation history,
TODO state, selected settings, and provider/model/protocol metadata. Credentials
are not stored.

```sh
amnestic --session project "Start a review"
amnestic sessions list
amnestic sessions show project
amnestic sessions resume project
amnestic project.gptp
amnestic sessions rename project project-v2
amnestic sessions fork project-v2 experiment
amnestic sessions export experiment exported.json
amnestic sessions delete experiment --force
```

Session writes use a temporary file and atomic rename. Current object-based and
legacy top-level message-array sessions are migrated when read. Corrupt sessions
produce an error and are not silently overwritten.

For chat, if exactly one `.gptp` exists in the current directory, it is announced and
selected automatically. If multiple sessions exist, none is silently chosen;
use `--session` or `sessions resume`.

When a session has a saved model and protocol, the CLI restores them. Pass
`--model` or `--protocol` to override the corresponding saved value.

## Deliberate mode

```sh
amnestic --deliberate "Compare these approaches"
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
amnestic
amnestic chat
amnestic --interactive
amnestic sessions resume project
```

Interactive chat uses the alternate screen when both input and output are
terminals. One-shot commands, pipes, machine-readable output, and `TERM=dumb`
skip it. Use `amnestic --no-alt-screen` for the inline interface.

In full-screen mode, the status box scrolls with the transcript. Once the box
scrolls out of view, a compact header shows the working directory. Use
`/clear` to clear the transcript and bring the box back. Page Up and Page
Down scroll through up to 5,000 lines. Tab completes commands. Terminals with
bracketed paste support let you paste several lines and submit them together
with Enter. Esc cancels a model request or dismisses its pending approval.
Ctrl+C clears a draft or cancels an active request. At an empty prompt,
Ctrl+D or `/exit` restores the previous screen. Use `/save <file>` to keep
an unsaved conversation before leaving.

### Interactive commands

In full-screen mode, type `/` and use the arrow keys to browse commands.
Tab completes a selection and Enter runs it. Press Esc twice to edit the
previous prompt. Shift+Enter inserts a newline on terminals that report the
modifier. Alt+Enter and Ctrl+J also insert newlines.

Type `@` and part of a filename for fuzzy completion. Submitting a prompt
with `@src/main.js` or `@"file name.txt"` sends the file contents to the
selected model. Use `!git status` to run a local shell command directly.
Shell commands run even in plan mode and their output stays local.

`/cd` changes the directory for subsequent tools, attachments and local commands
in this CLI process. It keeps the conversation, active session file and loaded
settings, and clears cached approvals and undo history when the directory
changes. The parent shell keeps its original working directory.

The footer estimates tokens from message text and the current draft.
When model capacity is unknown, it shows the history budget if configured.
Use `/config contextWindow 128000` to supply a capacity in tokens.
Usage costs depend on provider reports or prices discovered by `/models`.
Compaction and review both make model requests.

| Command | Purpose |
| --- | --- |
| `/login` | List active OAuth providers. |
| `/login openai` | Choose Browser or Code to sign in. |
| `/logout openai` | Sign out of OpenAI in Amnestic. |
| `/status` | Show workspace and session details. |
| `/new` | Detach the session and clear conversation, todos and approvals. |
| `/models [provider] [filter]` | Search and select a model, e.g. `/models opr llama`. |
| `/providers` | Check provider hosts, authentication and availability. |
| `/model alias <name> <id>` | Save a short name for a model. |
| `/model reasoning <level>` | Set reasoning effort where supported. Use `auto` to reset. |
| `/model fallback <id>` | Ask before retrying a failed request on another model. Use `off` to disable. |
| `/usage` | Show session tokens, cost when available and applicable OAuth limits. |
| `/cd [path]` | Show the working directory or change it. Use `/cd ..`, `/cd ~/projects`, or `/cd -` to return to the previous directory. Paths may contain spaces. |
| `/context` | Inspect estimated space and omitted turns. |
| `/compact` | Summarize the conversation and retain originals for export. |
| `/resume [file]` | Pick a local `.gptp` session or open a file. |
| `/fork [name]` | Continue in a separate session file. |
| `/rename [name]` | Rename the saved session. |
| `/export [file]` | Export Markdown by default or specify a `.json` or `.md` file. |
| `/copy` | Copy the latest reply using the system clipboard or terminal clipboard support. |
| `/permissions [mode]` | Choose the tool permission mode. |
| `/plan [on/off]` | Toggle planning with read-only model tools. |
| `/review [focus]` | Review staged and unstaged changes, optionally including untracked files. |
| `/undo` | Restore the last agent file writes and patches in this session if unchanged since. Shell edits are excluded. |
| `/config [key] [value]` | Browse or edit supported user settings. |
| `/init` | Generate a starter AGENTS.md if missing. |
| `/update` | Check the CLI Git checkout and confirm a fast-forward update. |
| `/version` | Show version and build information. |
| `/model <id>` | Switch models and keep prior context. |
| `/diff` | Show tracked Git changes since HEAD. |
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
| `/model default <id>` | Save a default for future sessions without switching the active model. Aliases resolve to provider-qualified IDs. |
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

In inline mode, Esc or `F` cancels a tool-enabled model request.
Interactive replies stream by default. Use `--no-stream` to wait for each complete reply.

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
amnestic doctor
amnestic inspect-request
amnestic inspect-request --model lms:qwen3-coder
amnestic inspect-request --protocol chat-completions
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
amnestic providers test openai
```

API billing is separate from ChatGPT subscriptions. Check the API project,
organization, budget, credits, and billing status for quota failures.

### LM Studio connection refused

Start the LM Studio local server, confirm its port, then run:

```sh
export LM_STUDIO_BASE_URL="http://127.0.0.1:1234/v1"
amnestic providers test lmstudio
amnestic models list --provider lmstudio
```

### Model unavailable

```sh
amnestic models list --provider openai
amnestic models list --provider lmstudio
```

Check the provider prefix and whether the active OpenAI project or LM Studio
server exposes the requested model.

### Configuration errors

```sh
amnestic config path
amnestic config sources
amnestic doctor
```

Configuration JSON, enum values, URLs, history limits, and timeout ranges are
validated at startup.

## Transitional limitations

- The legacy updater is not yet replaced by a verified release updater.
- Shell completion generation is not implemented.
- Director/Fleet orchestration is not exposed through the CLI.
- Some slash-command parsing and individual tool executors remain transitional.

