import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "./sqlite.js";

export class DbError extends Error {
  readonly kind: "sqlite" | "io" | "live_db" | "too_new";
  readonly path?: string;
  readonly found?: number;
  readonly known?: number;

  constructor(
    kind: "sqlite" | "io" | "live_db" | "too_new",
    message: string,
    extra: { path?: string; found?: number; known?: number; cause?: unknown } = {},
  ) {
    super(message, extra.cause ? { cause: extra.cause } : undefined);
    this.name = "DbError";
    this.kind = kind;
    this.path = extra.path;
    this.found = extra.found;
    this.known = extra.known;
  }

  static liveDb(p: string): DbError {
    return new DbError("live_db", `refused to open live database ${p}`, { path: p });
  }

  static tooNew(found: number, known: number): DbError {
    return new DbError("too_new", `database schema v${found} is newer than v${known}`, {
      found,
      known,
    });
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SQL_DIR = path.join(__dirname, "sql");

const MIGRATION_FILES: readonly [number, string][] = [
  [1, "0001_config.sql"],
  [2, "0002_entities.sql"],
  [3, "0003_run_capture.sql"],
  [4, "0004_mail.sql"],
  [5, "0005_agent_pane.sql"],
  [6, "0006_grant.sql"],
  [7, "0007_memory_journal.sql"],
  [8, "0008_agent_pin.sql"],
  [9, "0009_schedule_source.sql"],
  [10, "0010_schedule_jobs.sql"],
  [11, "0011_proposal_surface.sql"],
  [12, "0012_cos_bind.sql"],
];

let cachedLadder: readonly [number, string][] | null = null;

export function getLadder(): readonly [number, string][] {
  if (!cachedLadder) {
    cachedLadder = MIGRATION_FILES.map(([v, file]) => [
      v,
      fs.readFileSync(path.join(SQL_DIR, file), "utf8"),
    ]);
  }
  return cachedLadder;
}

export function latestVersion(): number {
  const last = MIGRATION_FILES[MIGRATION_FILES.length - 1];
  return last ? last[0] : 0;
}

export function readVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
  return row ? Number(row.user_version) : 0;
}

/**
 * Brings the database to the latest version inside an IMMEDIATE transaction.
 */
export function migrate(db: DatabaseSync): void {
  const latest = latestVersion();
  if (readVersion(db) === latest) {
    return;
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const found = readVersion(db);
    if (found > latest) {
      db.exec("ROLLBACK");
      throw DbError.tooNew(found, latest);
    }
    for (const [version, sql] of getLadder()) {
      if (version > found) {
        db.exec(sql);
        db.exec(`PRAGMA user_version = ${version}`);
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // already rolled back
    }
    throw err;
  }
}
