import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "../../core/db/sqlite.js";

/** Subdirectory of the farm's runs dir, beside the database, that holds one home per worker. */
export const LOOKUP_DIR = "lookup";

/**
 * How long a lookup home may sit without an open agent row before a sweep may remove it.
 *
 * A spawn writes its home (and Serena starts filling it) before `herdr.agentStart` returns, and
 * the agent row that makes it visible is only inserted after the start and trust dialog. That
 * window is bounded by the spawn timeouts; anything younger than this grace is treated as a
 * spawn in flight, not as an orphan.
 */
export const LOOKUP_HOME_GRACE_MS = 10 * 60_000;

const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));
const codeOf = (err: unknown) => (err as { code?: string } | null | undefined)?.code;

/**
 * The directory that holds the farm database. The lookup homes live in `lookup/` beside it, so
 * spawn and cleanup both derive the location from here rather than from a second hardcoded path.
 */
export function lookupBase(db: DatabaseSync): string | undefined {
  try {
    const file = db.prepare("PRAGMA database_list").all().find((row) => row.name === "main")?.file;
    return typeof file === "string" && file ? path.dirname(path.resolve(file)) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where one worker's code-lookup home lives, or undefined when `name` cannot address a home.
 * Only a single path segment directly under `<base>/lookup` is ever produced.
 */
export function lookupHome(base: string, name: string): string | undefined {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) return undefined;
  const dir = path.resolve(base, LOOKUP_DIR);
  const home = path.resolve(dir, name);
  return path.dirname(home) === dir && path.basename(home) === name ? home : undefined;
}

function removeEntry(home: string, stats: fs.Stats): void {
  if (stats.isSymbolicLink()) fs.unlinkSync(home);
  else fs.rmSync(home, { recursive: true, force: true });
}

/**
 * Remove one worker's lookup home. Returns the path it removed, or undefined when there was
 * nothing to remove (no home, or a name that cannot address one). Throws when the removal fails.
 */
export function removeLookupHome(base: string, name: string): string | undefined {
  const home = lookupHome(base, name);
  if (home === undefined) return undefined;
  let stats: fs.Stats;
  try { stats = fs.lstatSync(home); }
  catch (err) {
    if (codeOf(err) === "ENOENT") return undefined;
    throw err;
  }
  removeEntry(home, stats);
  return home;
}

export interface Swept {
  removed: string[];
  errors: string[];
}

/**
 * Reclaim lookup homes left behind by workers that are no longer open: any name without an open
 * agent row, whose home has not been touched for LOOKUP_HOME_GRACE_MS. Names of open agents are
 * never touched, and neither is anything outside `<base>/lookup`.
 */
export function sweepLookupHomes(db: DatabaseSync, nowMs: number = Date.now()): Swept {
  const swept: Swept = { removed: [], errors: [] };
  const base = lookupBase(db);
  if (base === undefined) return swept;
  let entries: string[];
  try { entries = fs.readdirSync(path.resolve(base, LOOKUP_DIR)); } catch { return swept; }
  let open: Set<string>;
  try {
    open = new Set(db.prepare("SELECT DISTINCT name FROM agent WHERE ended_ms IS NULL").all().map((row) => String(row.name)));
  } catch (err) {
    return { removed: [], errors: [`could not read open agents: ${describe(err)}`] };
  }
  const cutoff = nowMs - LOOKUP_HOME_GRACE_MS;
  for (const name of entries) {
    if (open.has(name)) continue;
    const home = lookupHome(base, name);
    if (home === undefined) continue;
    try {
      const stats = fs.lstatSync(home);
      if (stats.mtimeMs > cutoff) continue;
      removeEntry(home, stats);
      swept.removed.push(name);
    } catch (err) {
      if (codeOf(err) !== "ENOENT") swept.errors.push(`${home}: ${describe(err)}`);
    }
  }
  return swept;
}
