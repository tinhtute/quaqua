import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "./sqlite.js";
import { DbError, migrate } from "./migrate.js";
import { liveDbOpenRefused } from "./path.js";

export * from "./migrate.js";
export * from "./old.js";
export * from "./path.js";
export * from "./sqlite.js";

const BUSY_TIMEOUT_MS = 5000;

function isLockError(err: unknown): boolean {
  const msg = String(err);
  return msg.includes("database is locked") || msg.includes("database is busy");
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function retryWhileBusy<T>(op: () => T): T {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      return op();
    } catch (err) {
      if (isLockError(err) && Date.now() < deadline) {
        sleepSync(10);
        continue;
      }
      throw err;
    }
  }
}

/**
 * The one opener: live-DB guard, mkdirp, WAL, busy_timeout, foreign_keys ON, then migrate.
 */
export function openDb(dbPath: string): DatabaseSync {
  if (liveDbOpenRefused(dbPath)) {
    throw DbError.liveDb(dbPath);
  }
  const dir = path.dirname(dbPath);
  if (dir && dir !== ".") {
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  retryWhileBusy(() => db.exec("PRAGMA journal_mode = WAL"));
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db);
  return db;
}
