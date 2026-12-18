# Amnestic CLI and GUI migration to a shared engine

## What we're moving and why

We're moving application logic out of `amnestic-cli.js` and exposing it through
`src/conversation/engine.js` so the CLI and the separately maintained GUI can
share one implementation. Today, a feature implemented in the CLI may need to
be built again in the GUI. That duplicates work and makes it easy for defaults,
validation rules and bug fixes to drift apart.

The goal is feature parity. For example, the CLI's `/model temp` command and
the GUI's temperature slider should call the same engine method. A change to
the allowed range then applies to both clients, and we can test it in one place.

## What stays in the CLI

Keep argument parsing, slash command dispatch, terminal rendering, input, keyboard
shortcuts, approval dialogs, output formats, exit codes and CLI preferences in
`amnestic-cli.js`. Keep implementations in focused modules and expose them
through `src/conversation/engine.js`.

## Starting point

The package already exports `createChatEngine()` for stateful Node clients and
`createConversationEngine()` for lower-level requests. The CLI uses the chat
engine for turns, tools, history, compaction, usage, retries, edits, plan mode,
undo and to-dos. Active-session operations are partly shared. Standalone
management commands and several slash commands still bypass the engine.

## 1. Settings and model controls

- [ ] Start with `getConfigValue`, `assignConfigValue`, `editConfig`, the
  `config` subcommands and `/model` in `amnestic-cli.js`. Reuse
  `src/config/config.js` for loading, validation and persistence.
- [ ] Expose setting definitions with keys, types, allowed values or ranges,
  defaults, effective values and sources so the GUI can build controls.
- [ ] Separate runtime changes from saved user preferences. Support resetting
  overrides and reloading. Preserve precedence across client overrides,
  environment, project, user and defaults. Keep terminal flags client-side.
- [ ] Share model alias and default management, protocol compatibility,
  reasoning effort, deliberate mode, fallback, temperature, token limits,
  tool enablement and system prompt edits.
- [ ] Centralize logging, debug and diff preview preferences. Preserve their
  current lifetimes. Route permission changes through engine methods and
  invalidate cached approvals when required.
- [ ] Test that invalid changes leave disk and live state unchanged. Verify
  effective values after reload when a higher-priority source overrides a save.

## 2. Session management

- [ ] Unify `sessions` subcommands and interactive session operations using
  `src/sessions/session-store.js`. Cover discovery, extension handling, list,
  inspect, load, save, fork, rename, export and delete.
- [ ] Support operating on an inactive file without replacing the active chat.
  Preserve metadata, archive, usage, to-dos and settings. Document format and
  overwrite behavior for both export paths.
- [ ] Keep automatic startup selection and confirmation UI in the client.
  Have the engine enforce overwrite and deletion decisions. Test collisions,
  invalid files, unsaved work and approval clearing when switching sessions.

## 3. Providers, authentication and diagnostics

- [ ] Share provider status, connection tests, model discovery, filtering and
  catalog updates. Reuse `src/providers/discovery.js`. Ensure both clients get
  the same context windows and pricing.
- [ ] Share Codex login, logout and model transitions. Use callbacks for
  notices and cancellation. Leave login method selection to each interface.
- [ ] Return structured health checks and redacted request plans for
  `doctor` and `inspect-request`. Test that credentials never appear in them.

## 4. Workspace and permissions

- [ ] Move Git diff collection and review preparation out of `/review` and
  `/diff`. Preserve untracked-file consent, size limits, binary and symlink
  handling, and tool-free review turns.
- [ ] Expose project initialization, permission summaries and grant clearing.
  Reuse workspace helpers and existing undo and permission APIs.
- [ ] Keep explicit user shell commands separate from model-requested tools.
  If exposed to the GUI, run them in its trusted Node backend and preserve
  workspace boundaries, timeouts and explicit user intent.

## Completion checks

- [ ] For each area, add direct engine tests, then route CLI commands through
  the same methods. Replace direct writes to engine state, options, configuration,
  catalog and permission caches with public operations.
- [ ] Keep package imports free of terminal startup and argument parsing.
  Document the public API, events, errors, cancellation and approval callbacks.
- [ ] Run `npm run check` and verify both `amnestic` and `gpt` entry points.
  Compare CLI and direct engine results for the same settings and session files.
- [ ] In the separate GUI project, adopt the package in the Node backend and
  verify parity before removing each corresponding GUI implementation.
