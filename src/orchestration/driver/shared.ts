import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

export function excludeFromGit(worktree: string, rel: string): void {
  const gitPath = (args: string[]) =>
    execFileSync("git", ["-C", worktree, "rev-parse", ...args], { encoding: "utf8" }).trim();
  // A workspace root need not be a git worktree (`quaqua init` never runs `git
  // init`): with no index there is nothing to ignore and nothing to commit, so
  // the hook is left where it is instead of failing the start.
  let inside = "";
  try {
    inside = execFileSync("git", ["-C", worktree, "rev-parse", "--is-inside-work-tree"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch { return; }
  if (inside !== "true") return;
  const trackedPath = join(worktree, rel);
  const tracked = execFileSync("git", ["-C", worktree, "ls-files", "--", trackedPath], { encoding: "utf8" });
  if (tracked) throw new Error(`refusing to install hook over tracked file: ${trackedPath}`);
  const path = resolve(worktree, gitPath(["--git-path", "info/exclude"]));
  const pattern = `/${rel}`;
  const text = readOptional(path) ?? "";
  if (text.split(/\r?\n/).includes(pattern)) return;
  writeAtomic(path, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${pattern}\n`);
}
