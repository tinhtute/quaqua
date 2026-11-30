import { existsSync } from "node:fs";
import path from "node:path";

/**
 * The PreToolUse gate a spawned worker's hook runs. It is the workspace's own
 * shim (`quaqua init` installs it 0755), never a path inside the worktree: a
 * worker is spawned on any git repository, and a repository with no
 * `scripts/hooks` directory has no gate to run, which makes Claude treat every
 * refused tool as a missing command and lock the worker out of its shell.
 *
 * The shim is the right indirection on purpose — it resolves `$QUAQUA_BIN` or
 * `quaqua` on PATH and keeps a fail-closed text fallback when the binary is
 * gone, so a broken install still blocks pushes instead of vanishing.
 */
export const GATE_REL = path.posix.join("scripts", "hooks", "herdr-gate.sh");

/** The engine's own copy, for a daemon run straight from an engine checkout. */
const TEMPLATE_REL = path.posix.join("templates", "workspace", GATE_REL);

/**
 * Absolute path of the gate script the workspace (`<runs dir>/..`) owns, or a
 * thrown error naming what is missing: a spawn must fail loudly rather than
 * install a hook whose command does not exist.
 */
export function gateScript(workspace: string, exists: (file: string) => boolean = existsSync): string {
  for (const rel of [GATE_REL, TEMPLATE_REL]) {
    const candidate = path.join(workspace, rel);
    if (exists(candidate)) return candidate;
  }
  throw new Error(
    `${path.join(workspace, GATE_REL)} is missing: run \`quaqua init\` in ${workspace} (the worker gate must be a command that exists)`,
  );
}
