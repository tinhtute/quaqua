import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DB_FILE = "qq.db";
export const OLD_DB_FILE = "quaqua.db";

/**
 * `QUAQUA_HOME`, then its alias `QUAQUA_ROOT`, then `<home>/quaqua`, else `.`.
 * Pure: no process env access.
 */
export function resolveWorkspaceRoot(
  quaquaHome?: string | null,
  quaquaRoot?: string | null,
  home?: string | null,
): string {
  if (quaquaHome) return quaquaHome;
  if (quaquaRoot) return quaquaRoot;
  if (home) return path.join(home, "quaqua");
  return ".";
}

function envPath(name: string): string | undefined {
  const v = process.env[name];
  return v && v.length > 0 ? v : undefined;
}

export function workspaceRoot(): string {
  return resolveWorkspaceRoot(
    envPath("QUAQUA_HOME"),
    envPath("QUAQUA_ROOT"),
    envPath("HOME"),
  );
}

/**
 * Real user home from the passwd database (independent of `$HOME`), falling back to `$HOME`.
 */
export function systemUserHome(): string | undefined {
  try {
    const info = os.userInfo();
    if (info.homedir) return info.homedir;
  } catch {
    // fallback below
  }
  return envPath("HOME");
}

export function liveRunsDir(): string | undefined {
  const home = systemUserHome();
  return home ? path.join(home, "quaqua", "runs") : undefined;
}

export function liveDbFiles(): string[] {
  const runs = liveRunsDir();
  if (!runs) return [];
  return [path.join(runs, DB_FILE), path.join(runs, OLD_DB_FILE)];
}

export function isTestEnvironment(): boolean {
  return (
    process.env.QUAQUA_TEST === "1" ||
    process.env.VITEST === "true" ||
    process.env.NODE_ENV === "test" ||
    process.env.NODE_TEST_CONTEXT !== undefined ||
    Object.keys(process.env).some((k) => k.startsWith("CARGO_BIN_EXE_"))
  );
}

function normalizePath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    const dir = path.dirname(p);
    const base = path.basename(p);
    try {
      return path.join(fs.realpathSync(dir), base);
    } catch {
      return path.resolve(p);
    }
  }
}

export function isLiveDb(target: string, live: readonly string[]): boolean {
  const want = normalizePath(target);
  return live.some((l) => target === l || want === normalizePath(l));
}

export function liveDbOpenRefused(target: string): boolean {
  if (!isTestEnvironment()) return false;
  const tmp = os.tmpdir();
  const normTarget = normalizePath(target);
  const normTmp = normalizePath(tmp);
  if (
    target.startsWith(tmp + path.sep) ||
    target === tmp ||
    normTarget.startsWith(normTmp + path.sep) ||
    normTarget === normTmp
  ) {
    return false;
  }
  return isLiveDb(target, liveDbFiles());
}

export function defaultRunsDir(): string {
  const explicit = envPath("QUAQUA_RUNS_DIR");
  if (explicit) return explicit;
  const runs = path.join(workspaceRoot(), "runs");
  if (
    isTestEnvironment() &&
    (liveDbOpenRefused(path.join(runs, DB_FILE)) ||
      liveDbOpenRefused(path.join(runs, OLD_DB_FILE)))
  ) {
    const dir = path.join(os.tmpdir(), `qq-test-runs-${process.pid}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  return runs;
}

export function defaultDbPath(): string {
  return path.join(defaultRunsDir(), DB_FILE);
}

export function oldDbPath(): string {
  return path.join(defaultRunsDir(), OLD_DB_FILE);
}
