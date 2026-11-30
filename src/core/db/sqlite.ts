import { Database, constants, type SQLQueryBindings, type Statement } from "bun:sqlite";

export type SQLInputValue = string | number | bigint | Uint8Array | null;

export interface DatabaseSyncOptions {
  readOnly?: boolean;
  readonly?: boolean;
  enableForeignKeyConstraints?: boolean;
}

export interface RunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

function convertRowBigInts(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = typeof v === "number" && Number.isInteger(v) ? BigInt(v) : v;
  }
  return out;
}

export class StatementSync {
  private readonly stmt: Statement;
  private readBigInts = false;

  constructor(stmt: Statement) {
    this.stmt = stmt;
  }

  setReadBigInts(enabled: boolean): void {
    this.readBigInts = enabled;
  }

  run(...params: unknown[]): RunResult {
    return this.stmt.run(...(params as SQLQueryBindings[])) as RunResult;
  }

  get(...params: unknown[]): Record<string, unknown> | undefined {
    const row = this.stmt.get(...(params as SQLQueryBindings[])) as
      | Record<string, unknown>
      | null
      | undefined;
    if (row === null || row === undefined) return undefined;
    return this.readBigInts ? convertRowBigInts(row) : row;
  }

  all(...params: unknown[]): Record<string, unknown>[] {
    const rows = this.stmt.all(...(params as SQLQueryBindings[])) as Record<string, unknown>[];
    return this.readBigInts ? rows.map(convertRowBigInts) : rows;
  }
}

/**
 * Thin `DatabaseSync`-compatible wrapper over `bun:sqlite` so all modules work
 * natively under Bun while preserving the synchronous SQLite contract.
 */
export class DatabaseSync {
  private readonly db: Database;
  private _open = true;

  constructor(location: string | URL, options?: DatabaseSyncOptions) {
    const isReadOnly = options?.readOnly === true || options?.readonly === true;
    const isUri = location instanceof URL || location.startsWith("file:");
    if (isUri) {
      const uri = location instanceof URL ? location.href : location;
      const flags = isReadOnly
        ? constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI
        : constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE | constants.SQLITE_OPEN_URI;
      this.db = new Database(uri, flags);
    } else {
      this.db = isReadOnly
        ? new Database(location, { readonly: true, strict: true })
        : new Database(location, { strict: true });
    }
    if (!isReadOnly && options?.enableForeignKeyConstraints === false) {
      this.db.exec("PRAGMA foreign_keys = OFF");
    }
  }

  get isOpen(): boolean {
    return this._open;
  }

  get isTransaction(): boolean {
    return this.db.inTransaction;
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  prepare(sql: string): StatementSync {
    return new StatementSync(this.db.prepare(sql));
  }

  close(): void {
    this._open = false;
    this.db.close();
  }
}
