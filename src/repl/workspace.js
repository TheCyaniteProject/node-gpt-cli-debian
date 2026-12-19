import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resolveWorkspacePath } from "../tools/policy.js";

export function workspaceFiles(root = process.cwd()) {
  const result = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."],
    { cwd: root, encoding: "utf8", maxBuffer: 8_000_000 });
  if (result.status === 0) return result.stdout.split("\0").filter(Boolean);
  const files = [];
  function visit(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (files.length >= 10000) break;
      const name = path.join(dir, entry.name);
      if (entry.isFile()) files.push(name);
      else if (entry.isDirectory() && ![".git", "node_modules", ".venv", "dist"].includes(entry.name)) visit(name);
    }
  }
  visit("");
  return files;
}

export function fuzzyFiles(files, query) {
  const needle = query.toLowerCase();
  return files.flatMap(file => {
    const lower = file.toLowerCase();
    let i = -1;
    for (const ch of needle) {
      i = lower.indexOf(ch, i + 1);
      if (i < 0) return [];
    }
    return [{ file, score: (lower.includes(needle) ? 0 : 10000) + i + file.length }];
  }).sort((a, b) => a.score - b.score).slice(0, 30)
    .map(({ file }) => /\s/.test(file) ? '@"' + file + '"' : "@" + file);
}

export function attachFiles(prompt, root = process.cwd()) {
  const paths = new Set();
  for (const match of prompt.matchAll(/(?:^|\s)@(?:"([^"\n]+)"|([^\s"]+))/g)) {
    const name = match[1] || match[2];
    const file = path.resolve(root, name);
    if (!fs.existsSync(file)) continue;
    paths.add(resolveWorkspacePath(file, [root]));
  }
  let remaining = 200000;
  const attachments = [];
  for (const file of paths) {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > remaining) throw new Error("Attach regular text files totaling at most 200 KB.");
    const content = fs.readFileSync(file);
    if (content.includes(0)) throw new Error("Cannot attach binary file " + file);
    remaining -= content.length;
    attachments.push("File " + path.relative(root, file) + "\n" + content.toString("utf8"));
  }
  return [prompt, ...attachments].join("\n\n");
}

// Capture only successful writes through Amnestic's file tools, grouped by turn.
export function createUndo(root = process.cwd()) {
  let last = new Map(), current = new Map();
  function begin() { current = new Map(); }
  function write(file, text) {
    const target = resolveWorkspacePath(file, [root]);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink > 1)) throw new Error("Edits require a regular, unlinked file.");
    const before = stat ? fs.readFileSync(target) : null;
    const prior = current.get(target);
    if (prior && (!before || !prior.after.equals(before))) throw new Error("File changed during this turn.");
    const after = Buffer.from(text);
    fs.writeFileSync(target, after);
    current.set(target, { before: prior ? prior.before : before, after });
    last = current;
  }
  function undo() {
    if (!last.size) throw new Error("No file edits to undo in this session.");
    for (const [file, { after }] of last) {
      resolveWorkspacePath(file, [root]);
      if (!fs.existsSync(file) || !fs.lstatSync(file).isFile() || !after.equals(fs.readFileSync(file))) {
        throw new Error("Undo stopped because the file changed: " + file);
      }
    }
    const names = [...last.keys()];
    for (const [file, { before }] of last) {
      if (before === null) fs.unlinkSync(file);
      else fs.writeFileSync(file, before);
    }
    last.clear();
    return names;
  }
  function clear(nextRoot = root) {
    last.clear();
    begin();
    root = nextRoot;
  }
  return { begin, write, undo, clear, files: () => [...last.keys()] };
}

export function clipboard(text) {
  const commands = process.platform === "darwin" ? [["pbcopy"]] :
    process.platform === "win32" ? [["clip.exe"]] :
      [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"], ["clip.exe"]];
  for (const [bin, ...args] of commands) {
    const result = spawnSync(bin, args, { input: text, stdio: ["pipe", "ignore", "ignore"], timeout: 4000 });
    if (result.status === 0) return "system";
  }
  if (process.stdout.isTTY && process.env.TERM !== "dumb" && Buffer.byteLength(text) <= 74000) {
    process.stdout.write("\x1b]52;c;" + Buffer.from(text).toString("base64") + "\x07");
    return "terminal";
  }
  throw new Error("No working clipboard utility found. On Linux install wl-clipboard or xclip.");
}

export function projectGuide(root = process.cwd()) {
  const names = fs.readdirSync(root).filter(name => !name.startsWith(".") && name !== "node_modules");
  let scripts = [];
  if (names.includes("package.json")) scripts = Object.keys(JSON.parse(fs.readFileSync(path.join(root, "package.json"))).scripts || {});
  const dirs = names.filter(name => fs.lstatSync(path.join(root, name)).isDirectory());
  return [
    "# " + path.basename(root), "", "## Working in this repository", "",
    "Read the README and check the working tree before editing. Preserve unrelated local changes.",
    "Follow existing conventions and add regression tests for changes in behavior.", "",
    ...(dirs.length ? ["## Project directories", "", ...dirs.map(dir => "- `" + dir + "/`"), ""] : []),
    "## Verification", "",
    ...scripts.filter(s => ["check", "test", "lint", "build", "typecheck"].includes(s)).map(s => "- `npm run " + s + "`"),
    "Run the checks relevant to your changes and report any failures.", "",
  ].join("\n");
}

export function runProgram(bin, args, cwd, options = {}) {
  const result = spawnSync(bin, args, { cwd, encoding: "utf8", timeout: 60000, maxBuffer: 4000000, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || bin + " failed");
  return options.raw ? result.stdout : result.stdout.trim();
}

export async function updateCheckout(root, confirm) {
  const git = (...args) => runProgram("git", args, root, { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  if (!fs.existsSync(path.join(root, ".git"))) throw new Error("For npm installations, update Amnestic with your package manager.");
  if (git("status", "--porcelain")) throw new Error("The Amnestic checkout has local changes. Save them before updating.");
  git("fetch", "--quiet");
  const target = git("rev-parse", "@{upstream}");
  const commits = git("log", "--oneline", "HEAD.." + target);
  if (!commits) return "Amnestic is up to date.";
  if (!await confirm(commits + "\nFast-forward Amnestic and install dependencies?")) return "Update cancelled.";
  git("merge", "--ff-only", target);
  runProgram(process.platform === "win32" ? "npm.cmd" : "npm", ["install", "--include=optional", "--ignore-scripts", "--no-audit", "--no-fund"], root,
    { shell: process.platform === "win32", timeout: 180000 });
  return "Updated Amnestic to " + target.slice(0, 8) + ". Restart to apply.";
}
