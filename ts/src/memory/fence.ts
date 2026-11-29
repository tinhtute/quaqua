import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { TARGETS } from "./caps.js";
import { field, isFile, str } from "./text.js";

const FENCED_DIRS = ["crates", "tests", ".github"];
const REASON = "CoS never edits code or config (AGENTS.md '## Work'): assign it to a worker";
const MEMORY_REASON = "USER.md and memory/rules.md are written only through the cos-memory tools (memory_add, memory_replace, memory_remove), never directly";

export function isEligibleWorkspace(cwd: string, ws: string): boolean {
  if ([cwd, ws].some((path) => path.split(sep).includes(".wt") || isFile(join(path, ".git")))) {
    return false;
  }
  return (samePath(cwd, ws) && isFile(join(ws, "projects/INDEX.md"))) ||
    ["identity.md", ".cos/identity.md", "projects/INDEX.md", ".cos/projects/INDEX.md"]
      .some((marker) => isFile(join(cwd, marker)));
}

export function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

export function preToolOutput(kind: "ask" | "deny", reason: string) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: kind,
      permissionDecisionReason: reason,
    },
  };
}

function resolveExisting(path: string): string {
  const tail: string[] = [];
  for (let ancestor = path; ; ancestor = dirname(ancestor)) {
    try {
      return join(realpathSync(ancestor), ...tail.reverse());
    } catch {
      if (dirname(ancestor) === ancestor) return path;
      tail.push(basename(ancestor));
    }
  }
}

export function cosFence(doc: unknown): ReturnType<typeof preToolOutput> | undefined {
  const tool = str(doc, "tool_name");
  if (!tool || !["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(tool)) return;
  const cwd = str(doc, "cwd");
  const input = field(doc, "tool_input");
  const file = field(input, "file_path");
  const target = file === undefined ? str(input, "notebook_path") : file;
  if (typeof target !== "string" || !cwd || !isAbsolute(cwd) ||
      !isEligibleWorkspace(cwd, cwd) || !isFile(join(cwd, "projects/INDEX.md"))) return;
  const path = resolveExisting(resolve(cwd, target));
  const ws = resolveExisting(resolve(cwd));
  if (TARGETS.some(({ rel }) => path === join(ws, rel))) return preToolOutput("deny", MEMORY_REASON);
  const rel = relative(ws, path);
  if (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel) &&
      !existsSync(join(ws, ".git"))) return;
  for (let root = dirname(path); ; root = dirname(root)) {
    if (existsSync(join(root, ".git"))) {
      if (!samePath(root, ws) || FENCED_DIRS.some((dir) => dir === relative(root, path).split(sep)[0])) {
        return preToolOutput("ask", REASON);
      }
      return;
    }
    if (dirname(root) === root) return;
  }
}
