import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function json(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

export function count(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

export function readOptional(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export function writeAtomic(path: string, bytes: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, bytes, { flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Whether git repository metadata covers `dir`. It has to be answered without
 * asking git: a broken `HEAD`, a dubious-ownership refusal and a plain
 * directory all make `git rev-parse` say "not a git repository", so reading
 * its message would skip the ignore step on a real worktree. `.git` is a
 * directory in a clone and a file in a linked worktree; a workspace root that
 * `quaqua init` seeded has neither.
 */
function inRepository(dir: string): boolean {
  for (let current = resolve(dir); ;) {
    if (existsSync(join(current, ".git"))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

export function excludeFromGit(worktree: string, rel: string): void {
  // A workspace root need not be in a git repository (`quaqua init` never runs
  // `git init`): with no metadata there is nothing to ignore and nothing that
  // could commit the hook, so the file is left where it is. Everywhere else a
  // git failure is real and must fail the install rather than overwrite a
  // tracked hook.
  if (!inRepository(worktree)) return;
  const gitPath = (args: string[]) =>
    execFileSync("git", ["-C", worktree, "rev-parse", ...args], { encoding: "utf8" }).trim();
  const trackedPath = join(worktree, rel);
  const tracked = execFileSync("git", ["-C", worktree, "ls-files", "--", trackedPath], { encoding: "utf8" });
  if (tracked) throw new Error(`refusing to install hook over tracked file: ${trackedPath}`);
  const path = resolve(worktree, gitPath(["--git-path", "info/exclude"]));
  const pattern = `/${rel}`;
  const text = readOptional(path) ?? "";
  if (text.split(/\r?\n/).includes(pattern)) return;
  writeAtomic(path, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${pattern}\n`);
}
