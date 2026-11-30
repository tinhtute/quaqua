import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "../db/sqlite.js";

export const BUSY_TIMEOUT_MS = 5000;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

export function busyTimeoutMs(): number {
  const value = process.env.QUAQUA_BUSY_TIMEOUT_MS;
  if (value && /^\+?\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  return BUSY_TIMEOUT_MS;
}

export function isLockError(err: unknown): boolean {
  const code = err instanceof Error && "errcode" in err ? Number(err.errcode) & 0xff : 0;
  return code === 5 || code === 6 || /database (is locked|is busy|table is locked)/.test(String(err));
}

export function retryWhileBusy<T>(op: () => T): T {
  const deadline = performance.now() + busyTimeoutMs();
  for (;;) {
    try {
      return op();
    } catch (error) {
      if (!isLockError(error) || performance.now() >= deadline) throw error;
      Atomics.wait(sleepCell, 0, 0, 10);
    }
  }
}

export function openConn(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.min(busyTimeoutMs(), 0x7fffffff)}`);
    retryWhileBusy(() => db.exec("PRAGMA journal_mode = WAL"));
    db.exec("PRAGMA synchronous = NORMAL");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
