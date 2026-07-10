/**
 * Enforces workspace containment and permission modes for filesystem, process,
 * network, and Git tools. Decisions are local and never send approval context to
 * a model or provider.
 *
 * @module tools/policy
 */

import fs from "node:fs";
import path from "node:path";

export const PERMISSION_MODES = Object.freeze(["plan", "read-only", "ask", "workspace-write", "full-access"]);

export class PolicyError extends Error {
  constructor(message) { super(message); this.name = "PolicyError"; this.category = "permission"; }
}

function nearestExistingParent(target) {
  let current = path.resolve(target);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return fs.realpathSync(current);
}

/** Resolves a path and proves that existing or future targets remain in a root. */
export function resolveWorkspacePath(target, roots = [process.cwd()]) {
  const absolute = path.resolve(target);
  const existingParent = nearestExistingParent(absolute);
  const allowed = roots.some((root) => {
    const realRoot = fs.realpathSync(path.resolve(root));
    const relative = path.relative(realRoot, existingParent);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  });
  if (!allowed) throw new PolicyError(`Path is outside configured workspace roots: ${absolute}`);
  return absolute;
}

/** Returns an allow/deny/ask decision for a classified tool operation. */
export function evaluatePermission({ mode, risk, path: targetPath, roots }) {
  if (!PERMISSION_MODES.includes(mode)) throw new PolicyError(`Unknown permission mode '${mode}'.`);
  if (targetPath) resolveWorkspacePath(targetPath, roots);
  if (mode === "full-access") return "allow";
  if (mode === "plan") return risk === "inspect" ? "allow" : "deny";
  if (mode === "read-only") return risk === "inspect" ? "allow" : "deny";
  if (mode === "ask") return risk === "inspect" ? "allow" : "ask";
  if (mode === "workspace-write") return ["inspect", "workspace-write"].includes(risk) ? "allow" : "ask";
  return "deny";
}

