# Migrating to Amnestic CLI

On Linux, run `./installer/install.sh -y` to install `~/.local/bin/amnestic`.
It removes older installer-managed PATH entries for this checkout from
`~/.profile`. The original `gpt` launcher remains available via `./cli/gpt`
or `npm link`.
New configurations use `$XDG_CONFIG_HOME/amnestic/config.json` (normally
`~/.config/amnestic/config.json`) and `.amnestic/config.json` in the project.
When a new path is absent, the CLI continues using the corresponding
`gpt-cli/config.json` or `.gpt/config.json` file. Use `amnestic config sources`
to check the active paths. The `AMNESTIC_` variables take precedence over
the corresponding `GPT_` variables.

## Model addressing

Use `oai:` for OpenAI, `lms:` for LM Studio and `opr:` for OpenRouter.
Full provider names also work. Set `OPENROUTER_API_KEY` for OpenRouter.
Unprefixed models use `defaultProvider`, initially `openai`. Provider
failures never silently move a request to another provider.

## Configuration and sessions

Configuration is versioned and follows CLI, environment, project, user, then
built-in precedence. Legacy array and object `.gptp` sessions are migrated.
New writes use an atomic versioned schema and never contain API credentials.

## Protocols and reasoning

Use `--protocol auto|responses|chat-completions|completions`. Explicit
selections do not fall through to another endpoint. Historical two-pass
reasoning is not hidden chain-of-thought and adds another provider request.

## Safety

Tool permission modes are `plan`, `read-only`, `ask`,
`workspace-write`, and `full-access`. Workspace paths are checked using real
paths and symlink escapes are rejected. Full access is never selected implicitly.

