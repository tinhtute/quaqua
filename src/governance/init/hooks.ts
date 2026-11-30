import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { outputWithin } from "../../core/proc.js";
import { errorMessage, setMode, writeFile } from "./files.js";
import { PRE_COMMIT_TEMPLATE } from "./pre-commit.js";

async function git(root: string, args: string[]): Promise<string | null> {
  try {
    const out = await outputWithin("git", ["-C", root, ...args], 5000);
    return out.code === 0 ? out.stdout.toString("utf8").trimEnd() : null;
  } catch {
    return null;
  }
}

async function hooksDir(root: string): Promise<string> {
  const dir = await git(root, ["rev-parse", "--absolute-git-dir"]);
  return dir ? join(dir, "quaqua-hooks") : join(root, ".git", "quaqua-hooks");
}

export async function wireGitHooks(root: string): Promise<string | null> {
  if (await git(root, ["rev-parse", "--git-dir"]) === null) return null;
  const dir = await hooksDir(root);
  const have = await git(root, ["config", "--get", "core.hooksPath"]) ?? "";
  const ours = have === dir || have === dir + "/" || have === ".git/quaqua-hooks" || have === ".git/quaqua-hooks/" ||
    (!isAbsolute(have) && resolve(root, have) === dir);
  if (have && !ours) {
    throw new Error("core.hooksPath is already '" + have + "' in " + root + " — left unchanged (unset it to install the hook)");
  }
  const path = join(dir, "pre-commit");
  let current: string | undefined;
  try { current = readFileSync(path, "utf8"); } catch { /* install below */ }
  if (current === PRE_COMMIT_TEMPLATE) setMode(path, 0o755);
  else writeFile(path, PRE_COMMIT_TEMPLATE, 0o755);
  if (have) return "";
  if (await git(root, ["config", "core.hooksPath", dir]) === null) throw new Error("failed to set core.hooksPath to " + dir);
  return "git hooks: core.hooksPath=" + dir;
}

export async function runGitHooks(repo: string): Promise<string> {
  let root: string;
  try {
    root = realpathSync.native(repo);
  } catch (err) {
    throw new Error("init --git-hooks: cannot resolve " + repo + ": " + errorMessage(err));
  }
  try {
    if (await wireGitHooks(root) === null) throw new Error(root + " is not a git repository");
    return "git hooks: " + root + " -> " + await hooksDir(root);
  } catch (err) {
    throw new Error("init --git-hooks: " + errorMessage(err));
  }
}
