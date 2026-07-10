# Overhaul migration guide

The overhaul favors one canonical interface over compatibility aliases. The
executable remains `gpt`; management features now use the `models`,
`providers`, `config`, `sessions`, `inspect-request`, and `doctor`
commands.

## Model addressing

Use `oai:` or `openai:` for OpenAI and `lms:` or `lmstudio:` for LM
Studio. Unprefixed models use `defaultProvider`, initially `openai`. Provider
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

