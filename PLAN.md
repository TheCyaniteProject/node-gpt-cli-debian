# ChatGPT CLI Overhaul Plan

## Purpose

This document defines the requirements for overhauling the project into a polished, dependable CLI centered on the OpenAI API and LM Studio.

It describes the intended product and engineering outcomes rather than an implementation sequence. For evidence about the current implementation, detailed code locations, existing behavior, and rewrite hotspots, see [PROJECT_AUDIT.md](PROJECT_AUDIT.md).

## Product direction

The CLI must provide a consistent experience across one-shot prompts and interactive conversations while supporting:

- OpenAI through API credentials
- LM Studio through its local OpenAI-compatible server
- OpenAI Responses
- Chat Completions
- Legacy Completions, including older OpenAI POST formats
- Streaming where the selected provider and protocol support it
- Safe local tools and agentic workflows
- Human-friendly terminal output and script-friendly structured output

ChatGPT account authentication and unofficial ChatGPT web-session access are out of scope. The OpenAI provider will use supported API authentication only.

## Compatibility requirements

This overhaul may introduce intentional breaking changes. The current user base is small, so correctness, consistency, safety, and a coherent long-term interface take priority over preserving every existing flag, slash command, default, or edge-case behavior.

- Keep the `gpt` executable name.
- Keep the new syntax broadly familiar where doing so does not compromise consistency.
- Preserve valuable product concepts such as one-shot prompting, interactive chat, input/output files, sessions, retries, edits, tools, permission prompts, diff previews, cancellation, and completion.
- Do not retain alternate flags, duplicate spellings, legacy boolean forms, or slash-command aliases solely for backward compatibility.
- Prefer one canonical flag, command, configuration key, and slash-command spelling for each behavior.
- Remove or redesign existing features whose behavior is misleading, unsafe, redundant, or incompatible with the new architecture.
- Document intentional breaking changes in a concise migration guide rather than maintaining indefinite compatibility shims.
- Continue reading existing `.gptp` sessions only if a safe, bounded migration can preserve user data without constraining the new session model.
- If automatic session migration is unsafe or ambiguous, provide a one-time explicit import/export utility or documented conversion path.
- Preserve the existing `lms:` shorthand.
- Preserve unprefixed OpenAI model behavior by making OpenAI the initial default provider.
- Avoid silently changing provider, model, protocol, permission level, or persistence behavior.

The audit's feature inventory is a reference for deciding what remains valuable; it is not a mandate to reproduce every existing behavior.

## Application architecture requirements

The implementation must be separated into components with explicit contracts so provider changes do not require modifications throughout the CLI.

The implementation language must remain modern vanilla JavaScript using ECMAScript modules. TypeScript, transpilation, and a required compile step are out of scope unless a future feature is demonstrably impossible or unsafe to implement in JavaScript. Static clarity should come from small modules, explicit runtime schemas, focused interfaces, descriptive names, and consistent JSDoc rather than TypeScript-only syntax.

Every module must begin with a concise JSDoc module comment explaining its responsibility, boundaries, and important collaborators. Every exported function, class, and significant exported value must have a JSDoc comment that documents its contract.

JSDoc requirements include, where applicable:

- purpose and behavior
- parameters and their accepted shapes
- return value
- thrown or normalized errors
- side effects such as filesystem, network, session, or process-state changes
- mutation and ownership expectations
- provider/protocol assumptions
- security or permission implications
- short examples when usage is not obvious

Complex internal functions must also have JSDoc when their invariants, control flow, data transformations, retry behavior, history trimming, orchestration, or safety rules are not immediately clear. Simple private helpers do not need ceremonial comments that merely repeat their names.

Important shared object shapes should use named JSDoc `@typedef` definitions located near the owning module. Cross-module contracts must have one authoritative definition rather than duplicated, drifting comments.

Inline comments should explain why a surprising decision or constraint exists, not narrate straightforward statements. Obsolete comments must be updated or removed in the same change that alters the documented behavior.

Required responsibilities include:

- CLI command and option parsing
- configuration loading and validation
- credential resolution
- provider construction and discovery
- model capability resolution
- protocol request/response adapters
- normalized conversations and events
- history-window selection
- session persistence and migration
- terminal input and rendering
- slash-command registration
- tool registration and execution
- permission policy enforcement
- diagnostics, logging, and error normalization
- installation, packaging, and updates

Global mutable application state must be replaced with scoped state objects and injected services. One-shot and interactive modes must use the same conversation engine instead of maintaining separate request implementations.

Suggested module boundaries appear in the audit. Exact filenames may evolve as long as these responsibilities remain isolated and testable.

## Provider identity and model addressing requirements

Models must be addressed using an optional provider prefix:

```text
oai:gpt-5.4
openai:gpt-5.4
lms:qwen3-coder
lmstudio:qwen3-coder
```

Provider rules:

- `openai` is the canonical OpenAI provider name; `oai` is its short alias.
- `lmstudio` is the canonical LM Studio provider name; `lms` is its short alias.
- Explicit prefixes always override the configured default provider.
- Unprefixed model IDs resolve through `defaultProvider`.
- The initial `defaultProvider` is `openai` for backward compatibility.
- Unknown provider prefixes must produce a clear error instead of being treated as part of a model ID or guessed.
- Canonical provider and model IDs must be stored separately internally.
- Display output should preserve a concise qualified model name so users can see where a request will go.

Cross-provider failover is prohibited by default. In particular, an LM Studio failure must never cause local prompts, files, tool results, or conversation history to be sent to OpenAI. Provider failure must remain within the selected provider unless the user explicitly invokes a separately designed and approved failover feature in the future.

## OpenAI provider requirements

OpenAI must be a first-class provider rather than the implicit branch of a model-name conditional.

- Authenticate using supported OpenAI API credentials.
- Resolve credentials lazily so configuration commands and LM Studio-only use do not require an OpenAI key.
- Support optional organization and project configuration where the SDK/API permits it.
- Support model listing and model information through official API capabilities.
- Provide a connection/provider test that reports credential presence, reachability, selected project/profile, and actionable failures without exposing secrets.
- Support Responses, Chat Completions, and legacy Completions through separate protocol adapters.
- Prefer an appropriate protocol in `auto` mode using maintained capability knowledge rather than fragile name-only guesses.
- Expose explicit protocol override for compatibility and troubleshooting.
- Validate model-specific request parameters before sending when capability information is known.
- Surface provider request IDs and usage in verbose/debug output.

Details about the shortcomings of the current OpenAI routing and payload construction are in the audit.

## LM Studio provider requirements

LM Studio must be usable independently of OpenAI.

- Continue supporting `LM_STUDIO_BASE_URL` and `LM_STUDIO_API_KEY`.
- Support user and project configuration of the base URL without rerunning an installer.
- Default to `http://127.0.0.1:1234/v1` when no base URL is configured.
- Do not require or silently reuse an OpenAI key for ordinary unauthenticated local use.
- Discover available models through the compatible models endpoint when available.
- Provide a provider test that reports reachability, base URL, authentication failures, and loaded/available models.
- Allow explicit Responses, Chat Completions, or legacy Completions selection instead of forcing every LM Studio model through Chat Completions.
- Detect or configure capabilities such as streaming, tools, supported roles, context limits, token fields, and structured output.
- Treat OpenAI compatibility as a capability set rather than assuming complete protocol parity.
- Produce helpful instructions when the LM Studio server is stopped, the port is wrong, or no model is loaded.

## Protocol adapter requirements

Responses, Chat Completions, and legacy Completions must be explicit adapters behind one internal interface.

Each adapter must support, where applicable:

- request construction
- non-streaming output
- streaming events
- cancellation
- system and developer instructions
- conversation history
- tool definitions, calls, and results
- output token controls
- sampling controls
- reasoning options and summaries
- structured output
- usage reporting
- finish reasons
- provider request/response IDs
- normalized errors

The Responses adapter must use structured conversation items instead of flattening normal chat history into a labeled text transcript. It must support Responses streaming and preserve typed tool interactions.

The Chat Completions adapter must preserve assistant tool-call metadata and matching tool result IDs.

The legacy Completions adapter must use a deliberate, tested transcript serializer. The serializer must define how system, user, assistant, and tool content are represented and must not claim unsupported native tool calling.

Protocol selection must support:

```text
auto
responses
chat-completions
completions
```

The selected protocol and selection reason must be visible through model/provider diagnostics.

## Model capability requirements

Request behavior must be driven by a model capability record rather than scattered string checks.

Capabilities should cover at least:

- supported protocols
- preferred protocol
- streaming
- tool calling
- system and developer roles
- temperature and other sampling controls
- input and output token limits when known
- correct maximum-output-token field
- reasoning effort and summary support
- structured output
- multimodal input types

Capability sources may include curated OpenAI metadata, provider model discovery, safe probing, user overrides, and cached results. The source and confidence of a capability decision should be available in debug/inspection output.

Unsupported options should be omitted with a useful warning or rejected before the request, rather than sent blindly and handled through generic failures.

## Model discovery and aliases requirements

Users must be able to discover and select models without memorizing exact identifiers.

The CLI should provide commands equivalent to:

```text
gpt models
gpt models list --provider openai
gpt models list --provider lmstudio
gpt models info oai:<model>
gpt models refresh
gpt providers list
gpt providers test <provider>
```

Interactive mode should provide a searchable model selector and a list of recently used models.

User-defined aliases must resolve to fully qualified models:

```json
{
  "models": {
    "fast": "oai:gpt-5-mini",
    "code": "oai:gpt-5-codex",
    "local": "lms:qwen3-coder"
  }
}
```

Alias resolution must detect cycles and collisions with provider prefixes. Diagnostics must show the final provider/model/protocol after alias resolution.

## Configuration requirements

Configuration must be versioned, validated, documented, and safely written.

Precedence must be:

```text
CLI flags > environment variables > project configuration > user configuration > built-in defaults
```

Configuration must support:

- default provider
- default model or model alias
- named OpenAI and LM Studio profiles
- provider aliases
- base URLs
- preferred/forced protocol
- history limits
- timeout and retry policy
- tool preset and permission mode
- session directory and persistence behavior
- streaming and output preferences
- terminal theme/color/motion preferences
- logging and redaction settings
- verification commands
- model aliases and capability overrides

The CLI should provide commands equivalent to:

```text
gpt config get <key>
gpt config set <key> <value>
gpt config edit
gpt config path
```

Unknown keys, invalid enum values, malformed URLs, and out-of-range numbers must produce actionable validation errors.

## Credential requirements

- API keys must never be stored in sessions, logs, command diagnostics, or model-visible context.
- Environment variables must remain supported.
- Installers should not write plaintext API keys into shell startup files as the preferred workflow.
- If file-based credential storage is supported, it must use restrictive permissions where the platform permits and clearly disclose the storage location and risks.
- OS credential storage may be supported when practical, but the CLI must not require it.
- Debug output must redact authorization headers, keys, tokens, cookies, and likely secrets.
- ChatGPT OAuth, browser-cookie extraction, and private ChatGPT web endpoints must not be implemented.

## Conversation and history-limit requirements

Complete stored history and model-visible history must be separate concepts. A session may retain the full conversation while sending only a configured window to the model.

History limits must support both turns and estimated tokens:

```json
{
  "history": {
    "maxTurns": 20,
    "maxTokens": 50000
  }
}
```

Numeric semantics must be consistent for both limits:

- `-1` means unlimited.
- `0` means send no prior conversation history.
- A positive integer sets the maximum.
- Values below `-1` are invalid.
- When both limits are positive, the stricter resulting window wins.

A conversational turn consists of one user request and all assistant/tool messages resulting from that request. The implementation must not split tool-call/tool-result groups or otherwise create invalid protocol history when trimming.

System instructions, project instructions, and the current user request are outside the prior-history turn count. They remain eligible for inclusion when `maxTurns` is `0`, subject to the model's actual context limit.

When the selected content cannot fit the model context, the CLI must apply a documented context policy rather than relying on the provider to reject it. It should report what was omitted in verbose mode.

Interactive controls should include equivalents of:

```text
/context
/history
/compact
/undo
/redo
/fork <name>
```

`/context` should show an estimated breakdown of instructions, conversation history, tool results, current input, and remaining capacity when the context limit is known.

`/compact`, if implemented, must create an explicit summary boundary and preserve recent turns. Automatic compaction must be configurable and must not silently overwrite full stored history.

## Session requirements

Session storage must be versioned and migratable.

- Read the current object-based `.gptp` format and the legacy top-level message array.
- Write sessions atomically through a temporary file and rename.
- Use restrictive file permissions where supported.
- Detect malformed/corrupt sessions and offer an actionable recovery path instead of silently discarding history.
- Store provider, model, protocol, and configuration snapshots needed to explain or resume behavior.
- Never store API credentials.
- Preserve complete conversation history independently of outbound history limits.
- Define and document session selection; never silently choose among multiple sessions without notifying the user.
- Support listing, showing, resuming, continuing, renaming, exporting, forking, and deleting sessions.
- Allow automatic human-readable session names derived from the first prompt, while keeping persistence visible and configurable.
- Make session deletion explicit and confirm destructive actions in interactive contexts.

## Shared conversation engine requirements

One-shot and interactive modes must use the same engine for:

- provider and model resolution
- capability and protocol selection
- history selection
- request building
- streaming and cancellation
- tool execution
- response assembly
- usage collection
- error handling
- session updates
- output events

The engine must emit normalized events rather than writing directly to the terminal. This is required to support human terminal rendering, raw output, JSON, JSONL, tests, and alternative future interfaces without duplicating provider logic.

## Error-handling requirements

Ordinary provider and user-input errors must never crash the CLI, print an unhandled promise rejection, or emit an SDK stack trace unless an explicit debug mode requests it.

All errors must be normalized with fields such as:

- category
- provider
- model
- protocol
- HTTP status when present
- provider error type/code when present
- request ID when present
- retryability
- safe summary
- suggested user action
- redacted underlying cause for debug output

Required categories include:

- missing credentials
- invalid credentials
- insufficient authorization
- nonexistent model
- model unavailable to the current API project
- unsupported protocol/endpoint
- unsupported request parameter
- invalid request
- context limit exceeded
- content or safety rejection
- temporary rate limit
- token rate limit
- concurrency limit
- quota exhausted
- project budget/usage limit reached
- billing unavailable
- network/DNS/TLS/connection failure
- timeout
- provider server failure
- cancellation
- malformed provider response
- local configuration/session/tool failure

For an unknown or inaccessible model, output should identify the provider and requested model, explain that the model may not exist or may not be available to the active API project, preserve the session, return a predictable nonzero exit status, and recommend the model-listing command.

Errors must be written to stderr. Machine-readable modes must return a stable structured error envelope.

## OpenAI 429 and retry requirements

HTTP `429` must not be treated as one generic failure. The implementation must inspect structured OpenAI error information and available headers to distinguish:

- temporary request-rate limiting
- input/output/token-rate limiting
- concurrency limiting
- insufficient quota
- account or project usage exhaustion
- project budget limit reached
- billing or credit unavailability

Retry behavior must follow these rules:

- Honor `Retry-After` and related provider rate-limit reset headers when valid.
- Use configurable bounded exponential backoff with jitter for temporary limits.
- Cap retry count and total elapsed retry time.
- Report retry attempts in verbose mode without flooding normal output.
- Do not automatically retry quota, budget, credit, or billing failures.
- Do not retry invalid credentials, inaccessible models, invalid requests, or unsupported parameters.
- Avoid retrying tool side effects or any request that could duplicate an already executed action.
- Handle failures before streaming begins separately from failures after partial output.
- Clearly label incomplete streamed output and avoid storing it as a successful assistant response unless the session schema marks it incomplete.

Quota/budget guidance should direct users to verify API usage, project budget, billing status, and the API organization/project associated with the key. It must not imply that a ChatGPT subscription covers API usage.

## Streaming and cancellation requirements

- Stream Responses, Chat Completions, and legacy Completions where supported.
- Use normalized text, tool-call, reasoning-summary, usage, completion, and error events.
- Interactive and one-shot modes should have consistent streaming behavior.
- Cancellation must use provider request abort signals and stop subsequent tool/model iterations.
- Support conventional Ctrl+C behavior; a single Ctrl+C should cancel an active request without necessarily terminating the entire interactive session.
- Support Ctrl+D to exit an idle interactive session.
- Keep the existing `F` cancellation shortcut only if it remains useful in the redesigned input model; do not add an alias merely for compatibility, and do not make it the only cancellation mechanism.
- Ensure terminal raw mode and input listeners are restored after success, error, or cancellation.

## Reasoning requirements

Provider-native reasoning controls and the existing two-pass fallback must be treated as different features.

- Expose official reasoning effort and summary controls only for models/protocols that support them.
- Never describe hidden chain of thought as available when the provider does not expose it.
- Do not request or print private chain-of-thought content.
- Rename the current extra-request behavior to a term such as `deliberate` if it is retained.
- Keep deliberate/two-pass mode off by default.
- Explain that deliberate mode adds latency and API usage.
- Ensure the deliberate pass uses the selected provider and model unless the user explicitly configures otherwise.
- Never send LM Studio prompts or code to OpenAI merely to summarize or reason about them.

## Director and fleet orchestration requirements

The CLI must support an optional Director/Fleet mode in which one explicitly configured director model decomposes a task and delegates bounded subtasks to an explicitly configured pool of worker models.

Fleet orchestration must sit above the shared conversation engine. It must not be implemented inside OpenAI- or LM Studio-specific adapters.

Fleet modes should include:

```text
off
suggest
auto
```

- `off` uses the normal single-model workflow.
- `suggest` shows the proposed delegations, providers, model assignments, request limits, and write policy before execution.
- `auto` executes delegation automatically within configured limits.
- Fleet mode must be disabled by default unless the user or effective configuration enables it.

The initial implementation must support one director, a maximum delegation depth of one, and parallel read-only workers. Workers should return structured findings or proposed patches; the director or one designated implementation path should control final workspace writes.

## Fleet model-selection requirements

Fleet model selection must be explicitly configurable at both user-global and project scope.

Configuration must support named fleet profiles with:

- one exact director model or model alias
- an explicit worker-model allowlist
- optional roles/capabilities assigned to each worker model
- optional provider restrictions
- limits for workers, requests, tokens, elapsed time, and delegation depth
- a worker write policy
- a project override strategy

Example user configuration:

```json
{
  "fleet": {
    "defaultProfile": "balanced",
    "profiles": {
      "balanced": {
        "director": "oai:gpt-5.5",
        "workers": [
          "oai:gpt-5",
          "oai:gpt-5.4-mini",
          "oai:gpt-5.4-nano"
        ],
        "maxWorkers": 3,
        "maxRequests": 8,
        "maxDepth": 1
      }
    }
  }
}
```

Model strings in examples are illustrative; configured IDs must be passed through normal provider/model validation and availability checks.

The director may select only from the effective worker allowlist. It must not discover, substitute, upgrade, downgrade, or invoke an unlisted model merely because another model is available from the provider.

An empty worker allowlist means delegation is unavailable and must not be interpreted as “all discovered models.” Invalid, unavailable, or inaccessible configured models must produce normalized configuration/provider errors.

Worker pools may be provider-specific or mixed:

```json
{
  "fleet": {
    "profiles": {
      "local-workers": {
        "director": "oai:gpt-5.5",
        "workers": [
          "lms:qwen3-coder",
          "lms:gemma-3"
        ]
      },
      "mixed-workers": {
        "director": "oai:gpt-5.5",
        "workers": [
          "oai:gpt-5.4-mini",
          "lms:qwen3-coder"
        ]
      }
    }
  }
}
```

Using an OpenAI director with LM Studio workers is permitted. The director receives the user request and the bounded worker results, while each worker receives only its assignment and explicitly selected context. The CLI must disclose every provider that will receive data before a suggested fleet begins.

Provider restrictions must be enforceable independently of the worker list, for example:

```json
{
  "director": "oai:gpt-5.5",
  "allowedWorkerProviders": ["lmstudio"],
  "workers": ["lms:qwen3-coder", "lms:gemma-3"]
}
```

Configuration validation must reject a worker whose provider is outside `allowedWorkerProviders`.

## Fleet configuration inheritance requirements

Fleet configuration must follow the general precedence rules: CLI flags override project configuration, which overrides user-global configuration and built-in defaults.

Project configuration must be able to:

- select a global named fleet profile unchanged
- replace the global director
- replace the complete worker allowlist
- narrow the global worker allowlist
- replace or lower fleet budgets and concurrency
- restrict workers to OpenAI, LM Studio, or an explicit provider set
- disable fleet mode for the project

Worker lists must use explicit merge semantics. The safe default for a project-defined `workers` list is `replace`, not append. This ensures a project that lists two models ignores every other globally configured or discovered model.

An optional explicit strategy may support:

```text
replace
intersect
append
```

- `replace` uses only the project list.
- `intersect` narrows the inherited list to models also listed by the project.
- `append` adds project models and must be requested explicitly.

The effective fleet configuration must be inspectable before execution. Commands should include equivalents of:

```text
gpt fleet profiles
gpt fleet show [profile]
gpt fleet validate [profile]
gpt fleet models [profile]
gpt fleet status
gpt fleet cancel
```

`gpt fleet show` must identify the source of each effective setting, including whether the director, worker allowlist, provider restrictions, and budgets came from global configuration, project configuration, or CLI overrides.

CLI overrides should support selecting a profile and temporarily replacing the director or workers without rewriting configuration. Exact syntax may be finalized with the command design, but it must preserve qualified provider/model IDs and strict allowlist behavior.

## Fleet context, safety, and budget requirements

Each worker must receive only:

- its bounded assignment
- necessary selected files or excerpts
- applicable project/system instructions
- a defined output schema
- its specific tool and permission policy

Workers must not automatically receive the full conversation, credentials, unrelated tool results, other workers' scratch content, or unrestricted workspace access.

Read-only workers may run concurrently. Multiple workers must not write directly into the same workspace concurrently. The initial write workflow should have workers return findings or proposed patches for director review and application through the normal diff and permission system.

Fleet execution must enforce hard configurable limits for:

- maximum workers
- maximum concurrent workers
- maximum total requests
- maximum delegation depth
- maximum input/output tokens when measurable
- maximum elapsed time
- optional estimated cost ceiling
- per-worker timeout
- per-worker tool permissions
- cumulative worker-result size

The director must not create an unbounded delegation tree. Recursive delegation must remain unavailable unless a future configuration explicitly enables and bounds it.

Worker outcomes must be normalized as completed, partial, timed out, rate limited, quota exhausted, model unavailable, permission denied, cancelled, or failed. A failed worker must not automatically fail the fleet, but reassignment may use only allowlisted models and remaining budgets.

Fleet execution must obey the no-silent-cross-provider-failover rule. Reassigning work from LM Studio to OpenAI, or from OpenAI to LM Studio, requires an already allowed model and must be disclosed by the effective fleet proposal/policy. Sensitive context must never move to a new provider merely to recover from a failure.

OpenAI `429`, model-access, cancellation, retry, usage, logging, history, and redaction requirements apply independently to every director and worker request. Retrying or reassigning a worker must never duplicate completed tool side effects.

## Tool-system requirements

Tools must be implemented through a registry. Each tool must define:

- stable name and description
- input schema
- validation
- risk classification
- permission requirements
- executor
- timeout behavior
- output-size limit
- redaction behavior
- human-readable activity display
- protocol-compatible result serialization

The useful existing tools listed in the audit should be retained where they can meet these requirements. Chat Completions and Responses must use the same logical tool loop rather than separate implementations.

Tool loops must enforce configurable iteration and cumulative-output limits. Malformed tool arguments must return a clear tool error instead of silently becoming an empty object. Tool-call and tool-result relationships must remain valid when stored, trimmed, retried, or migrated.

Tool presets should support at least:

```text
none
files
coding
web
all
```

Custom presets may be supported through configuration.

## Permission and workspace-safety requirements

Permission modes must have explicit semantics:

```text
plan
read-only
ask
workspace-write
full-access
```

- `plan` permits analysis and proposals but no mutation.
- `read-only` permits approved inspection but no writes or side-effecting commands.
- `ask` prompts for consequential operations.
- `workspace-write` permits workspace-scoped changes under a documented policy while retaining prompts for broader commands/network/external access.
- `full-access` is an explicit high-risk mode and must never be selected implicitly.

All filesystem operations must enforce workspace roots using resolved real paths, including symlink handling and nonexistent write targets. Absolute paths outside the workspace must not be treated as workspace-safe.

Approval prompts must identify:

- operation
- command or script summary
- working directory
- affected path or network host
- access type
- whether approval is one-time, per path/host, or session-wide

Command, JavaScript, filesystem, Git, and network actions must pass through the same policy engine. Permission summaries should be generated locally; sending code to a model for approval summaries must be opt-in.

## File-editing and verification requirements

- Retain diff-before-write behavior.
- Declare and test every runtime dependency needed for diff generation.
- Track files created or modified during each agent turn.
- Support reviewing, accepting, or reverting individual pending changes where feasible without destructive Git operations.
- Preserve user changes and avoid overwriting unrelated dirty-worktree content.
- Provide commands equivalent to `/diff`, `/review`, `/accept`, `/revert`, and `/verify` where the underlying transaction model supports them.
- Allow project configuration to define safe verification commands such as tests and linting.
- Display verification results clearly and associate them with the changes they validate.

## Network and web-tool requirements

- Keep direct URL fetching and web search optional tool capabilities.
- Require policy approval based on destination and permission mode.
- Validate protocols and reject unsupported URL schemes.
- Apply connection, redirect, download-size, parsed-content, and total-context limits.
- Identify final redirect destinations.
- Prevent accidental access to sensitive local/link-local endpoints unless explicitly authorized.
- Make search implementation replaceable because HTML scraping is not a stable API contract.
- Clearly distinguish search snippets from fetched page content.

## CLI command requirements

The CLI should expose one coherent canonical subcommand surface. The intended surface includes:

```text
gpt [prompt...]
gpt chat
gpt models [list|info|refresh]
gpt providers [list|test]
gpt config [get|set|edit|path]
gpt sessions [list|show|rename|export|delete]
gpt inspect-request
gpt doctor
gpt update [--check]
```

Invocation requirements:

- Accept multi-token positional prompts naturally.
- Read stdin when data is piped.
- Define how positional text, stdin, and `--in` files are combined.
- Use conventional positive/negative boolean flags such as `--tools` and `--no-tools`.
- Validate numeric ranges before starting a request.
- Provide stable exit codes for success, user/config errors, authentication, model access, rate/quota failures, network failures, cancellation, and internal errors.
- Generate shell completions for Bash, Zsh, Fish, and PowerShell.
- Keep `--help` concise while linking related commands and configuration.
- Avoid compatibility aliases unless they serve a current usability purpose independent of the old implementation.

## Output and composability requirements

Human-readable status and machine-readable output must not interfere with each other.

- Send answer/data output to stdout.
- Send status, progress, warnings, diagnostics, and errors to stderr.
- Avoid ANSI sequences when output is redirected or colors are disabled.
- Honor `NO_COLOR`.
- Support Unicode and ASCII-compatible rendering.
- Support reduced-motion/no-spinner behavior.
- Provide output modes equivalent to:
  - normal Markdown/human rendering
  - `--raw` for answer text only
  - `--json` for a stable result envelope
  - `--jsonl` for normalized streaming events
- Optionally support copying the final response to the clipboard when a platform-safe implementation is available.
- Ensure quiet mode has a precise documented contract.

## Interactive terminal requirements

The interactive interface must be built on the shared conversation engine and normalized event renderer.

- Stream model responses when supported.
- Provide multiline entry through a reliable shortcut, paste mode, or `$EDITOR` handoff.
- Handle large pasted code/log blocks without corrupting slash-command parsing.
- Provide command and path completion through a command registry.
- Provide a searchable model selector.
- Display active provider, model, protocol, session, history policy, and permission mode without cluttering every response.
- Handle terminal resize, Ctrl+C, Ctrl+D, cancellation, and raw-mode restoration correctly.
- Support configurable theme, color, Markdown rendering, spinner, and timestamps.
- Retain useful commands such as help, retry, edit, reset, clear, system prompt management, model settings, permissions, logging, diff settings, and TODO management.

Slash commands must be registered declaratively with shared parsing, validation, completion, usage text, and handlers. They must not remain a long sequence of string-prefix conditionals.

## Diagnostics requirements

The CLI must provide a `doctor` workflow that checks at least:

- Node version
- package/runtime dependency health
- config parsing and precedence
- credential presence without displaying credentials
- OpenAI reachability and model listing when requested
- LM Studio reachability, base URL, and loaded models
- selected provider/model/protocol resolution
- session-directory access
- workspace access
- optional Git and shell-tool availability
- update channel/version status when supported

An `inspect-request` command or dry-run option must display a redacted representation of:

- provider and profile
- base URL host
- model
- selected protocol and reason
- effective request options
- history window and approximate size
- enabled tool names

It must not send the request.

Verbose/debug modes must include progressively more detail while continuing to redact secrets. Swallowed configuration, session, log, optional-import, and provider errors must become actionable warnings or normalized failures.

## Usage and cost visibility requirements

When the provider returns usage, expose:

- input tokens
- output tokens
- cached/reasoning tokens when available
- total tokens
- request duration
- provider, model, and protocol

Session usage totals may be displayed when the underlying usage data is available. Local cost estimates are optional and, if implemented, must use updateable pricing data, identify their source date, and be labeled estimates.

## Logging and redaction requirements

- Tool and request logging must be opt-in.
- Logs must distinguish user-visible output, provider requests, normalized events, tool approvals, tool executions, retries, and failures.
- Credentials, authorization headers, cookies, likely secrets, and sensitive environment values must be redacted.
- Large prompts, model outputs, command output, and tool results must not be logged by default.
- Log file permissions should be restrictive where supported.
- JSON/JSONL log formats should have a documented schema if exposed as stable interfaces.

## Reliability requirements

- Configure request timeout, connect timeout where possible, retry count, and total retry duration.
- Respect provider retry guidance.
- Bound response buffers, stdout/stderr capture, fetched content, tool output, session reads, and log entries.
- Prevent infinite endpoint fallback, retry loops, and tool loops.
- Preserve valid session state after failures or cancellation.
- Mark partial responses explicitly.
- Avoid duplicate writes or external side effects during retries.
- Handle process signals and ensure pending atomic session writes complete safely where possible.

## Packaging and platform requirements

- Define a supported Node version, preferably Node 20 LTS or newer.
- Use modern vanilla JavaScript and ECMAScript modules directly on the supported Node runtime.
- Do not require TypeScript, Babel, or another transpilation/build layer for normal development or execution.
- Use consistent JSDoc for modules, exported APIs, shared object contracts, and complex internal behavior without making dense annotations a barrier to reading or modifying the code.
- Validate configuration, provider payloads, normalized events, tool arguments, and session data at runtime where external or persisted data crosses a boundary.
- Add a proper `bin` entry and complete package metadata.
- Declare every runtime dependency, including diff support if retained.
- Define start, test, lint, format, and development scripts.
- Keep POSIX and Windows entry points working during migration.
- Harmonize Linux, Windows, and WSL installation behavior.
- Avoid truncating or corrupting Windows PATH values.
- Provide a supported update mechanism on all supported platforms.
- Do not download and execute an unpinned script from a moving branch.
- Prefer normal package releases or verified, versioned release artifacts.
- Support update checks without forcing automatic installation.

## Testing and quality requirements

Automated coverage must include:

- configuration precedence and validation
- provider prefix and alias resolution
- no-prefix default-provider behavior
- prohibition of silent cross-provider failover
- model capability and protocol selection
- Responses, Chat Completions, and legacy Completions payloads
- non-streaming and streaming normalization
- model-not-found and model-access-denied errors
- OpenAI `429` rate, token, quota, budget, billing, and retry behavior
- `Retry-After` handling and retry exhaustion
- failures before and during streaming
- history limits for `-1`, `0`, and positive values
- history trimming without breaking tool-call groups
- full session retention with limited outbound history
- context-limit handling and compaction boundaries
- session migrations, atomic writes, and corruption recovery
- tool schema validation and loop limits
- workspace containment and symlink safety
- permission modes and approval caching
- output-size limits and secret redaction
- cancellation and terminal-state restoration
- stdout/stderr contracts and raw/JSON/JSONL modes
- LM Studio-compatible discovery and request fixtures
- fleet profile inheritance and explicit list merge semantics
- strict director and worker model allowlists
- OpenAI-only, LM Studio-only, and mixed-provider fleets
- fleet context isolation, concurrency, budgets, cancellation, and partial worker failures
- prohibition of unlisted model substitution and cross-provider recovery
- installer and launcher smoke tests on supported platforms

Quality gates must include formatting, linting, tests, and continuous integration across supported Node versions and operating systems.

Quality checks must also validate required JSDoc coverage for exported APIs and reject malformed JSDoc. Documentation-comment enforcement should focus on meaningful public and complex contracts rather than requiring low-value comments for every trivial helper.

## Documentation requirements

Documentation must be rewritten to match the implemented product and must no longer disclaim itself as potentially inaccurate AI-generated text.

Required documentation includes:

- installation and upgrade guide
- quick start
- command reference
- configuration schema and precedence
- OpenAI setup and API-billing distinction
- LM Studio setup and troubleshooting
- provider-prefix and default-provider behavior
- model discovery and protocol selection
- director/fleet profiles, model allowlists, provider restrictions, budgets, and project overrides
- Responses, Chat Completions, and legacy Completions compatibility
- history-limit semantics
- session format and migration behavior
- tool and permission safety model
- output modes and shell-pipeline examples
- error and exit-code reference
- update and security model
- migration guide from the current CLI

The migration guide should focus on canonical replacements for removed flags, commands, configuration keys, and session behavior. It should not imply that removed interfaces remain supported.

For implementation-specific rationale and known documentation mismatches, refer to the audit.

## Completion criteria

The overhaul is complete when:

- OpenAI and LM Studio operate independently through explicit provider profiles.
- `oai:`/`openai:` and `lms:`/`lmstudio:` addressing works, and unprefixed models use the configured default provider.
- Cross-provider failover never occurs silently.
- Responses, Chat Completions, and legacy Completions are distinct, tested adapters.
- One-shot and interactive modes share one streaming-capable conversation engine.
- Nonexistent or inaccessible models produce actionable errors without crashing.
- OpenAI `429` errors distinguish temporary rate limits from quota, budget, and billing failures and retry only when appropriate.
- History limits support unlimited, no-prior-history, turn limits, and token limits while full sessions remain intact.
- Configuration and sessions are versioned, validated, safe to write, and migratable.
- Tools use a shared registry and workspace-aware permission engine.
- Optional Director/Fleet orchestration uses explicit global/project model allowlists, bounded context and budgets, and no unlisted model substitution.
- Terminal output is polished for humans and predictable in shell pipelines.
- Diagnostics explain effective provider, model, protocol, configuration, and failures without exposing secrets.
- Clean installs contain every dependency and pass the supported test matrix.
- Installation and updates are consistent, versioned, and safe across supported platforms.
- User-facing documentation accurately describes the final behavior.
