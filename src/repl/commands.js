export const commands = {
  login: "List OAuth logins or sign in with openai", logout: "Sign out of openai",
  cd: "Show or change the working directory · /cd <path> or /cd -",
  status: "Show workspace and session", new: "Start a fresh conversation",
  models: "Search models by provider", model: "Switch model or adjust settings",
  usage: "Session tokens, cost and account limits", context: "Inspect context and remaining space",
  compact: "Summarize older messages", resume: "Open a saved session", fork: "Branch this conversation",
  rename: "Rename the active session", export: "Save Markdown or JSON", copy: "Copy the last response",
  permissions: "Choose a tool permission mode", plan: "Toggle planning mode",
  review: "Review uncommitted Git changes", undo: "Revert the last file-editing turn",
  providers: "Show provider settings and credentials", config: "Browse and edit settings",
  init: "Create a project AGENTS.md", update: "Check for updates", version: "Show version and build",
  help: "Show commands and keyboard shortcuts", exit: "Close Amnestic", save: "Save session history",
  todo: "Manage tasks", perms: "Inspect or clear cached approvals", log: "Configure tool logging",
  debug: "Toggle diagnostics", retry: "Retry the latest prompt", edit: "Edit the previous prompt",
  reset: "Clear conversation history", restart: "Clear screen and permissions", clear: "Clear screen",
  diff: "Show tracked changes or adjust previews",
};

export const commandNames = Object.keys(commands).map(name => "/" + name);
