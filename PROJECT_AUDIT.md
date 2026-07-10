# ChatGPT CLI: Existing Feature Audit

## Purpose and scope

This document records what the project currently does, where each capability lives, and which areas should be retained, modified, or rewritten before turning it into a polished, provider-aware CLI centered on OpenAI and LM Studio.

This is an implementation audit, not a redesign implementation. No existing source files were modified as part of this step.

The authoritative overhaul requirements are maintained in [PLAN.md](PLAN.md). Recommendations in this audit explain findings from the original code review; where a recommendation differs from a later product decision, `PLAN.md` takes precedence.

## Decisions made after the initial audit

The following decisions refine or supersede forward-looking suggestions elsewhere in this document:

- OpenAI will use supported API authentication only. ChatGPT OAuth, browser-session cookies, and private ChatGPT web endpoints are out of scope.
- Provider-qualified models will support `oai:`/`openai:` and `lms:`/`lmstudio:` forms.
- Unprefixed models will resolve through a configurable default provider, initially OpenAI for backward compatibility.
- Provider resolution is not provider failover. An LM Studio failure must never silently send content to OpenAI.
- Model-visible history and complete stored session history will be separate.
- History limits will support turns and estimated tokens. For each limit, `-1` means unlimited, `0` means no prior history, and a positive integer sets the maximum.
- History trimming must retain valid user/assistant/tool turn groups and continue including applicable instructions and the current request.
- Missing, nonexistent, or inaccessible models must produce normalized actionable errors rather than crashes or raw SDK stack traces.
- OpenAI HTTP `429` handling must distinguish temporary request/token/concurrency limits from quota, project budget, credit, and billing failures.
- Temporary `429` failures may use bounded retries with jitter and provider retry headers; quota, budget, credit, and billing failures must not be retried automatically.
- The intended minimum runtime is Node 20 LTS or newer unless implementation constraints justify changing it.
- Optional Director/Fleet orchestration will use one configured director and a strict configured worker-model allowlist, with global settings that projects can replace or narrow.
- Fleet worker pools may be OpenAI-only, LM Studio-only, or mixed, but may never select an unlisted model or silently move work between providers.
- Initial fleet workers will be bounded, depth-one, and read-only; proposed changes will return to a controlled director/application path rather than allowing concurrent workspace writes.
- The overhaul may intentionally break existing flags, slash commands, defaults, and minor features. Familiar syntax and valuable concepts should be retained where sensible, but needless aliases and compatibility shims should not constrain the redesign.
- Existing session data should receive a bounded migration/import path when safe, but the new session schema need not preserve the old internal representation.
- The overhaul will remain modern vanilla JavaScript with ECMAScript modules. It will not introduce TypeScript or a required compilation step; runtime validation, modular design, and consistent JSDoc will provide contract clarity.
- JSDoc will be required for modules, exported APIs, shared object shapes, and complex internal behavior. Comments must explain contracts, invariants, side effects, and rationale rather than restating obvious code.
- `PLAN.md` is organized by requirements and replaces the phased implementation proposal formerly contained in this audit.

## Executive summary

The project already has more capability than its "Simple ChatGPT CLI" label suggests: one-shot prompts, an interactive agent loop, three OpenAI request formats, LM Studio routing, sessions, local tools, permission prompts, diff previews, web access, and cross-platform installers. The main obstacle is structure and consistency rather than a lack of features.

Almost all behavior is coupled inside the 2,379-line `gpt.js`. Provider selection, endpoint compatibility, request shaping, streaming, terminal rendering, session state, permissions, tool execution, and interactive command parsing share global mutable state. This makes each new model or API variation risky to add and hard to test.

The overhaul should preserve the useful behavior while replacing the monolith with explicit layers:

1. CLI commands and argument validation
2. configuration and credentials
3. provider/model capability resolution
4. normalized conversation and request adapters
5. streaming/event normalization
6. interactive terminal UI
7. tool registry, policy, and execution
8. versioned session storage

The highest-priority functional rewrite is the provider/API layer. OpenAI Responses, Chat Completions, and legacy Completions need first-class adapters rather than model-name guesses plus parsing of error text. LM Studio needs capability discovery and configurable endpoint behavior instead of being forced through Chat Completions.

## Repository map

| Path | Current responsibility | Audit assessment |
| --- | --- | --- |
| `gpt.js` | Entire application: options, config, providers, requests, REPL, sessions, tools, UI | Rewrite into modules; retain behavior selectively |
| `cli/gpt` | POSIX launcher that resolves and executes `gpt.js` | Small and serviceable; package bin entry would be cleaner |
| `cli/gpt.cmd` | Windows launcher | Retain temporarily; argument forwarding and packaging need verification |
| `installer/install.sh` | npm install, PATH editing, key and LM Studio URL persistence | Modify; avoid storing secrets in shell profiles by default |
| `installer/install.cmd` | Windows npm/PATH/environment setup | Rewrite/modify; behavior differs from Linux installer |
| `installer/update.sh` | Downloads and executes a remote installer script | Rewrite for integrity, versioning, and cross-platform support |
| `README.md` | Installation, feature, usage, and endpoint documentation | Rewrite after architecture and CLI contract stabilize |
| `package.json` | Minimal package metadata and two runtime dependencies | Rewrite metadata/scripts/bin/engines; add tests and declared dependencies |
| `package-lock.json` | npm dependency lock | Regenerate after approved dependency changes |

## Existing features

### Invocation and one-shot use

- Accepts one optional positional prompt. With no prompt on a TTY it enters interactive mode; piped input is not consumed as a prompt.
- `--in` prepends a UTF-8 file to every constructed user message.
- `--out` writes the final answer and normally also prints it.
- `--quiet` suppresses model output, though informational/error output is not governed by one unified renderer.
- `--role` adds a system message.
- `--dev` appends a code-only instruction, disables streaming, and strips one outer Markdown code fence.
- Streaming is enabled by default for one-shot Chat Completions and legacy Completions; Responses currently falls back to a non-streaming request.
- `--temperature` and `--max-tokens` expose basic generation controls.
- `--update` launches the shell-only updater.

### Configuration

- Reads JSON from `$XDG_CONFIG_HOME/gpt-cli/config.json`, or `~/.config/gpt-cli/config.json`.
- Persists only `defaultModel` and `fallbackReasoning`.
- Supports `--set-default-model` and `--set-default-reasoning` as special set-and-exit flags.
- OpenAI credentials come from the OpenAI SDK's environment handling, principally `OPENAI_API_KEY`.
- LM Studio supports `LM_STUDIO_BASE_URL`, `LM_STUDIO_API_KEY`, an OpenAI-key fallback, and finally the placeholder key `lm-studio`.

### Providers, models, and API formats

- Models prefixed with `lms:` route to a separately configured OpenAI-compatible LM Studio client; the prefix is removed before sending.
- OpenAI models are routed among:
  - `/v1/responses` when the model name contains `codex`
  - `/v1/completions` when the name contains `instruct` or starts with a legacy family such as `text-`, `davinci`, `babbage`, `ada`, or `curie`
  - `/v1/chat/completions` otherwise
- Some OpenAI failures trigger a runtime endpoint switch. Detection relies on exact HTTP statuses and fragments of server error messages, and overrides last only for the current process.
- Legacy Completions receives a flattened transcript formatted as `System:`, `User:`, `Assistant:`, and `Tool:` text.
- Responses requests currently flatten ordinary conversation history into one text prompt. Tool follow-ups use `previous_response_id` and `function_call_output` items.
- Chat Completions preserves `tool_calls` and `tool_call_id` metadata in session history.
- LM Studio is always assigned Chat Completions and is excluded from endpoint fallback.
- There is no provider/model listing, `/v1/models` discovery, capability cache, explicit API-format option, profile system, or connection test command.

### Reasoning behavior

- A name heuristic treats `o1`, `o3`, `o4`, `gpt-5*`, and names containing `reason` as reasoning models.
- Optional fallback reasoning makes a first request for short reasoning notes, then injects those notes as a system message for a second answer request.
- `--show-reasoning` formats these generated notes for display; it does not retrieve a provider-native hidden chain of thought.
- The extra reasoning request uses the selected model and can double latency and usage.

### Sessions and conversation state

- `--session <name>` uses a `.gptp` JSON file.
- Without `--session`, the CLI automatically selects the only `.gptp`, or the most recently modified one when several exist.
- It reads a legacy top-level message array as well as the current object format.
- Current session objects contain `chatHistory`, `todoList`, and `diffPreview`.
- Sessions store full user, assistant, system, and Chat Completions tool messages in plain text.
- There is no schema version, migration framework, atomic write, locking, corruption report/recovery, metadata, provider/model snapshot, or secret redaction.

### Interactive experience

- Readline REPL with a `> ` prompt and tab completion for commands, selected subcommands, and paths for `/save` and `/log set`.
- Shows selected model and session file at startup.
- Spinner while waiting for non-streamed work.
- Pressing `F` attempts to abort an in-flight interactive request.
- Commands:
  - `/help`, `/exit`, `/clear`
  - `/save <filename>`
  - `/retry`, `/edit`, `/reset`, `/restart`
  - `/model` status and `set`, `temp`, `maxtokens`, `reasoning`, `showreasoning`, `tools`, `systemmsg`, `systemclear`
  - `/perms list|clear`
  - `/log on|off|set`
  - `/debug on|off`
  - `/diff on|off|threshold|maxlines`
  - `/todo list|add|update|complete|delete`
- Interactive model calls are non-streaming even though one-shot calls can stream.
- Commands are implemented as a long ordered series of string-prefix conditionals with duplicated parsing and usage text.

### Agent/tool system

Interactive mode defines eleven model-callable tools:

| Tool | Behavior | Current consent behavior |
| --- | --- | --- |
| `fetch_url` | Fetches HTTP(S), parses text/HTML, caps size and timeout | Prompts every call |
| `web_search` | Scrapes DuckDuckGo results and optionally fetches result pages | First search grants session-wide search consent |
| `run_command` | Runs a shell command in the current directory | Prompts every call |
| `run_javascript` | Executes `node -e` code | Summarizes through `gpt-5-nano`, then offers yes/no/show |
| `search_files` | Recursively searches workspace paths by substring | No clear workspace-level consent prompt |
| `path_exists` | Checks a resolved path | Uses cached read permission behavior |
| `read_dir` | Lists one directory | Uses cached read permission behavior |
| `read_file` | Reads capped text content | Uses cached per-path read permission |
| `write_file` | Creates or replaces a text file | Cached per-path write consent plus optional diff approval |
| `patch_file` | Applies line/regex/append/prepend edits | Cached per-path write consent plus optional diff approval |
| `get_git_history` | Runs structured `git log` arguments | No explicit prompt |
| `manage_todo` | Mutates session TODO state | No prompt |

Additional behavior:

- Chat Completions and Responses have separate tool-loop implementations with a maximum of 20 iterations.
- Legacy Completions does not support tools.
- Diff previews are colorized and configurable, but the code dynamically imports `diff` even though `diff` is not declared in `package.json`. A clean installation therefore silently disables the feature.
- Optional logs include tool arguments, output lengths, file paths, and command text.
- Tool output is accumulated without a consistent byte/token cap, which can inflate context or memory use.

### Installation and updates

- POSIX and Windows launch shims execute the repository's `gpt.js` directly.
- Linux installation runs `npm install`, edits PATH in a profile or `/etc/profile.d`, and can persist OpenAI and LM Studio environment values.
- Windows installation runs npm, uses `setx` for PATH, and can persist environment values.
- Linux supports noninteractive `--api-key`; the Windows script documents/implements only interactive key entry and LM Studio port arguments, creating platform drift.
- The updater downloads a remote shell script from a moving branch and immediately executes it without a checksum, signature, pinned version, or preview.

## What is working well and should be retained

- The `lms:` shorthand is convenient, even if provider profiles should eventually provide a more scalable model syntax.
- Supporting Responses, Chat Completions, and legacy Completions is aligned with the project's goal.
- Session-compatible reading of the legacy array format shows good migration instincts.
- Tool actions generally explain what they intend to do and ask before high-impact command/write execution.
- Diff-before-write, cancel support, retry/edit, system prompt editing, and command completion are useful professional-CLI building blocks.
- Direct SDK use keeps the provider layer understandable and avoids an unnecessary universal-provider abstraction.
- Launch shims are simple and resolve paths relative to themselves.

## Rewrite and modification flags

### P0: architecture, correctness, and safety

#### 1. Split the monolith

Flag: **rewrite** `gpt.js` into focused modules.

The current file owns every layer and relies on mutable globals such as `options`, `chatHistory`, `sessionFile`, permission caches, endpoint overrides, and UI flags. One-shot and interactive request logic duplicate endpoint fallback, output extraction, saving, and formatting.

Recommended boundaries:

```text
src/
  cli/              command definitions, validation, exit codes
  config/           config schema, profiles, credentials
  providers/        OpenAI and LM Studio clients/capabilities
  protocols/        Responses, Chat Completions, Completions adapters
  conversation/     normalized messages and session migration
  streaming/        normalized response events
  repl/             terminal rendering, input, slash commands
  tools/            registry, schemas, policy, executors
  update/           version and update checks
```

#### 2. Replace model-name endpoint guessing with a capability resolver

Flag: **rewrite** `inferEndpointFromModel`, fallback predicates, and the in-memory override map (`gpt.js` around lines 586-629).

Problems:

- Names are not a reliable API capability contract.
- Exact English error-text matching is brittle.
- A generic HTTP 500 can incorrectly reroute a request.
- LM Studio cannot select Responses or legacy Completions.
- Compatibility results disappear on restart.
- Request parameters vary by model, but only endpoint type is modeled.

Target design:

- Explicit provider profile plus model ID.
- User-selectable `api_format`: `auto`, `responses`, `chat-completions`, or `completions`.
- Curated OpenAI defaults for known families, with structured fallback only for recognized unsupported-endpoint errors.
- LM Studio `/v1/models` discovery and a connection/capability probe where supported.
- Per-model capabilities for tools, streaming, system/developer roles, temperature, token field, reasoning controls, and structured output.
- Clear diagnostics showing the chosen provider, base URL, model, protocol, and why.

#### 3. Normalize request and response formats

Flag: **rewrite** request helpers and both tool loops (`gpt.js` around lines 631-943 and 1797-1960).

Use one internal conversation/event representation and protocol adapters. Do not flatten Responses input into a labeled completion prompt by default. Preserve typed input/output items and provider IDs where useful, while retaining a deliberate transcript renderer for legacy Completions.

The adapter contract should normalize:

- text deltas and completed text
- tool call start/argument delta/completion
- reasoning summaries when the API exposes them
- usage and finish reason
- provider request/response IDs
- retryable errors, rate limits, and cancellation

#### 4. Redesign tool permissions and path containment

Flag: **rewrite** the tool policy layer; **retain** the individual useful executors.

Several file tools resolve arbitrary absolute paths, so “workspace” language does not imply actual workspace containment. Cached permission is exact-path based but is not a coherent policy for parent directories, symlinks, newly created files, shell commands, environment access, or network destinations. JavaScript summaries are sent to a fixed OpenAI model even when the user selected LM Studio, which leaks code to a different provider and can fail without an OpenAI key.

Required changes:

- Define modes such as `ask`, `workspace-write`, `read-only`, and `full-access` with explicit semantics.
- Resolve and verify real paths against workspace roots; handle symlinks and nonexistent write targets.
- Make provider use for permission summaries opt-in, or summarize locally.
- Put command, JavaScript, filesystem, network, and git actions through one policy engine.
- Cap captured stdout/stderr and tool results.
- Redact likely secrets from logs, sessions, prompts, and tool output.
- Show command cwd, affected path, network host, and persistence scope in approvals.

#### 5. Make session writes safe and versioned

Flag: **rewrite** session persistence (`gpt.js` around lines 177-234).

Add a schema version, migrations, atomic temp-file-and-rename writes, restrictive permissions where supported, corruption errors with recovery choices, and optional session naming/location rules. Record provider/model/protocol metadata without embedding credentials. Auto-selecting the newest file when multiple sessions exist should be opt-in or clearly announced before loading.

#### 6. Secure the update flow

Flag: **rewrite** `installer/update.sh` and `--update`.

Do not download and execute an unpinned script from a moving branch. Prefer a normal npm package release/update mechanism or signed release artifacts with an explicit version and integrity check. Ensure Windows has a supported update path.

### P1: professional CLI experience and primary provider support

#### 7. Introduce real subcommands and consistent options

Flag: **rewrite** the top-level Commander definition and REPL command parser.

Suggested CLI surface:

```text
gpt [prompt...]                 one-shot chat
gpt chat                       interactive chat
gpt models [list|info|refresh]
gpt config [get|set|edit|path]
gpt providers [list|test]
gpt sessions [list|show|delete]
gpt update [--check]
gpt doctor
```

Accept multi-token prompts naturally, support stdin (`printf ... | gpt`), use conventional boolean flags such as `--tools/--no-tools`, validate ranges before network calls, and standardize exit codes. Prefer one canonical spelling rather than carrying unnecessary compatibility aliases into the redesign.

#### 8. Make OpenAI Responses a first-class path

Flag: **rewrite/expand** Responses support.

- Stream Responses events.
- Send structured conversation input instead of a flattened prompt.
- Preserve tool calls and outputs consistently in sessions.
- Expose supported reasoning effort/summary controls instead of simulated visible chain-of-thought language.
- Normalize `max_output_tokens` versus legacy `max_tokens` through capabilities.
- Handle unsupported parameters per model before sending.
- Surface usage, request IDs, and actionable API errors in verbose/debug modes.

#### 9. Make LM Studio a first-class provider

Flag: **rewrite/expand** the `lms:` special case (`gpt.js` around lines 15-53 and 586-598).

- Add named provider profiles and retain `lms:` as shorthand.
- Add model discovery through LM Studio's OpenAI-compatible models endpoint.
- Permit explicit Chat Completions, Responses, or Completions selection based on the installed server/model.
- Provide `gpt providers test lmstudio` with base URL, reachability, loaded models, and auth diagnostics.
- Support custom base URLs without requiring installer reruns.
- Do not require an OpenAI key for an LM Studio-only invocation; initialize clients lazily so configuration commands and local use work cleanly.
- Treat tool support, context limits, token fields, and streaming as capabilities rather than assuming OpenAI parity.

#### 10. Rebuild terminal rendering around normalized events

Flag: **rewrite** spinner/output/readline coordination.

Interactive responses are currently non-streaming, while one-shot Responses is non-streaming and other one-shot formats stream. Build one renderer for streamed text, tool status, approvals, warnings, usage, and errors. Detect TTY/color support, honor `NO_COLOR`, avoid ANSI in redirected output, and separate stdout (answer/data) from stderr (status/errors).

Add a polished prompt/status line, multiline editing or an editor handoff, graceful Ctrl+C behavior, Ctrl+D exit, terminal resize handling, and consistent cancellation. `F` should not be the only cancellation affordance.

#### 11. Replace simulated “show reasoning” behavior

Flag: **modify/rename** reasoning options (`gpt.js` around lines 280-314 and 699-770).

The current two-pass notes are model-generated scratch notes, not provider-native reasoning. Calling them visible reasoning risks misleading users and encourages chain-of-thought disclosure. Rename this feature to something like `--deliberate` if retained, default it off, state its extra request/cost, and separately support official reasoning effort and summary fields on compatible models.

#### 12. Unify configuration and credentials

Flag: **rewrite** config helpers and modify installers.

Add a validated, versioned config with precedence such as flags > environment > project config > user config > defaults. Support named OpenAI and LM Studio profiles, protocol preference, default model, timeout/retry settings, tool policy, UI preferences, and session directory.

Avoid writing API keys into shell startup files as the preferred workflow. Support environment variables and, where practical, OS credential storage. At minimum, never echo keys, create files with restrictive permissions, and clearly explain storage location and risk.

### P2: maintainability, packaging, and secondary UX

#### 13. Add tests and quality gates

Flag: **rewrite** the placeholder test script in `package.json`.

Minimum test matrix:

- unit tests for config precedence, model/protocol resolution, transcript conversion, session migrations, path policy, command parsing, and event normalization
- mocked contract tests for all three API formats, streaming, tool calls, cancellations, retries, and unsupported parameters
- LM Studio-compatible fixture server tests
- REPL snapshot/integration tests using a pseudo-terminal where practical
- installer smoke tests for Linux and Windows scripts
- lint/format/type checks and CI across supported Node versions/platforms

#### 14. Fix package metadata and distribution

Flag: **rewrite** `package.json`.

- Add a `bin` entry, meaningful package name/description/version/repository/author/license metadata, `engines.node`, files list, start/dev/test/lint scripts, and release tooling.
- Decide whether the package is public npm software, GitHub-release software, or a repository-local tool and make installation match.
- Declare `diff` if retained; it is currently an undeclared optional runtime behavior.
- Pin a supported OpenAI SDK range deliberately and test upgrades.

#### 15. Break tools into a registry

Flag: **rewrite structure**, mostly retain behavior.

Each tool should own its schema, validation, risk classification, executor, output cap, and display metadata. One shared loop should execute tools regardless of provider protocol. Consider keeping web tools optional because HTML scraping adds maintenance and reliability burden.

#### 16. Improve diagnostics and observability

Flag: **modify** debug/log/error behavior.

Add `--verbose`, `--debug`, and machine-readable `--json` modes with documented stdout/stderr guarantees. Error output should include provider, protocol, model, request ID, status, retry guidance, and redacted cause. Replace swallowed exceptions in config, sessions, logging, and optional imports with actionable warnings.

#### 17. Align documentation with behavior

Flag: **rewrite** `README.md` after implementation.

Current mismatches/gaps include:

- README says exactly one `.gptp` is auto-loaded, while code selects the newest when multiple exist.
- README usage describes `--tools <on/off>`, while Commander accepts only `true/false` for the CLI flag.
- `--set-default-model` and `--update` are absent from the documented option block.
- Most interactive commands and all individual local tools are missing from the feature reference.
- Responses limitations, LM Studio's Chat-only routing, permission scope, session sensitivity, and remote updater risk are not disclosed.
- The README self-identifies as AI-generated and potentially inaccurate, which undermines a professional release.

## Specific code hotspots

| Area | Current location | Flag |
| --- | --- | --- |
| Provider construction and `lms:` routing | `gpt.js:12-53` | Rewrite into provider profiles/factories |
| Config loading/writing | `gpt.js:56-109` | Rewrite with schema, precedence, validation, safe writes |
| CLI option declaration | `gpt.js:111-135` | Rewrite as commands with validated option types |
| Session selection/loading/saving | `gpt.js:177-234` | Rewrite and version |
| Model reasoning/output heuristics | `gpt.js:275-314` | Modify; separate native reasoning from deliberate two-pass mode |
| URL fetch and search scraping | `gpt.js:316-570` | Isolate; add network policy and tests |
| Endpoint inference/fallback | `gpt.js:586-629` | Rewrite completely |
| Request payload creation | `gpt.js:631-697` | Rewrite as protocol adapters |
| One-shot request flow | `gpt.js:778-941` | Consolidate with interactive engine |
| Interactive setup/command completion | `gpt.js:943-1025` | Rewrite as REPL/UI modules |
| Tool schemas | `gpt.js:1027-1246` | Move to registry; validate consistently |
| Permission prompts and diff rendering | `gpt.js:1248-1360` | Rewrite as UI/policy services |
| Tool execution | `gpt.js:1362-1795` | Split per tool; enforce containment/output caps |
| Protocol-specific agent loops | `gpt.js:1797-1961` | Replace with normalized event/tool loop |
| Slash command handling | `gpt.js:2009-2329` | Replace conditional chain with command registry |
| Main dispatch | `gpt.js:2332-2379` | Simplify after command architecture exists |
| Dependencies and scripts | `package.json` | Rewrite |
| Install/update | `installer/*` | Modify installers; rewrite updater |

## Definition of done for the overhaul

This audit-level definition is retained as a summary. The more complete and current completion criteria are in [PLAN.md](PLAN.md#completion-criteria).

- OpenAI and LM Studio can be configured, tested, and used independently.
- Responses, Chat Completions, and legacy Completions are explicit, tested protocol adapters.
- Model capabilities determine valid parameters, streaming, tools, and roles without fragile error-string routing.
- One-shot and interactive modes share one conversation engine and stream where the selected protocol supports it.
- Tool permissions are understandable, workspace-aware, consistently enforced, and auditable without leaking secrets.
- Sessions are versioned, atomic, migratable, and clearly selected.
- Piped input, redirected output, TTY output, cancellation, errors, and exit codes behave predictably.
- Clean installation includes every runtime dependency and passes automated tests on supported platforms.
- Documentation matches the implemented CLI and clearly states compatibility and security boundaries.

## Audit verification performed

- Inspected every repository-owned source, launcher, installer, manifest, and README file.
- Ran `node gpt.js --help` successfully to verify the current Commander surface.
- Ran `npm test`; it fails intentionally because `package.json` contains only the placeholder “no test specified” script.
- Confirmed `diff` is absent from both declared dependencies and the lockfile.
- Did not make live OpenAI or LM Studio requests because the audit does not require spending API credits, transmitting repository content, or depending on a running local model server.
