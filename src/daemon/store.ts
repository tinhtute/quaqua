import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "../core/db/sqlite.js";
import { openDb } from "../core/db/index.js";
import type { JsonValue } from "../core/rpc/index.js";

/** One durable workflow event row in the `events` table. */
export interface EventRecord {
  seq: number;
  ts_ms: number;
  kind: string;
  payload_json: string;
}

/** One durable workflow snapshot row in the `snapshots` table. */
export interface SnapshotRecord {
  seq: number;
  state_json: string;
}

export class JournalError extends Error {
  readonly code: "sequence_conflict" | "storage_error";

  constructor(code: "sequence_conflict" | "storage_error", message: string) {
    super(message);
    this.name = "JournalError";
    this.code = code;
  }
}

/**
 * Minimal Journal interface structurally compatible with T1 (`engine/journal`).
 */
export interface Journal {
  appendEvent(workflowId: string, event: EventRecord): number;
  appendSnapshot(workflowId: string, snapshot: SnapshotRecord): void;
  loadEvents(workflowId: string, sinceSeq: number): EventRecord[];
  loadLatestSnapshot(workflowId: string): SnapshotRecord | null;
}

export const JOURNAL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS events (
    workflow_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    ts_ms INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (workflow_id, seq)
);

CREATE TABLE IF NOT EXISTS snapshots (
    workflow_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    state_json TEXT NOT NULL,
    PRIMARY KEY (workflow_id, seq)
);
`;

/**
 * SQLite-backed persistent journal implementing `Journal`.
 */
export class SqliteJournal implements Journal {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string, db: DatabaseSync) {
    this.dbPath = dbPath;
    this.db = db;
  }

  static open(dbPath: string): SqliteJournal {
    const dir = path.dirname(dbPath);
    if (dir && dir !== ".") {
      fs.mkdirSync(dir, { recursive: true });
    }
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(JOURNAL_SCHEMA_SQL);
    return new SqliteJournal(dbPath, db);
  }

  appendEvent(workflowId: string, event: EventRecord): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE workflow_id = ?")
        .get(workflowId) as { max_seq: number } | undefined;
      const nextSeq = (row?.max_seq ?? 0) + 1;
      let assignedSeq: number;
      if (event.seq === 0) {
        assignedSeq = nextSeq;
      } else if (event.seq !== nextSeq) {
        throw new JournalError(
          "sequence_conflict",
          `workflow ${workflowId}: expected seq ${nextSeq}, got ${event.seq}`,
        );
      } else {
        assignedSeq = event.seq;
      }
      this.db
        .prepare(
          "INSERT INTO events (workflow_id, seq, ts_ms, kind, payload_json) VALUES (?, ?, ?, ?, ?)",
        )
        .run(workflowId, assignedSeq, event.ts_ms, event.kind, event.payload_json);
      this.db.exec("COMMIT");
      return assignedSeq;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      if (err instanceof JournalError) throw err;
      throw new JournalError("storage_error", err instanceof Error ? err.message : String(err));
    }
  }

  appendSnapshot(workflowId: string, snapshot: SnapshotRecord): void {
    try {
      this.db
        .prepare("INSERT INTO snapshots (workflow_id, seq, state_json) VALUES (?, ?, ?)")
        .run(workflowId, snapshot.seq, snapshot.state_json);
    } catch (err) {
      throw new JournalError("storage_error", err instanceof Error ? err.message : String(err));
    }
  }

  loadEvents(workflowId: string, sinceSeq: number): EventRecord[] {
    try {
      const rows = this.db
        .prepare(
          "SELECT seq, ts_ms, kind, payload_json FROM events WHERE workflow_id = ? AND seq > ? ORDER BY seq ASC",
        )
        .all(workflowId, sinceSeq) as unknown as EventRecord[];
      return rows;
    } catch (err) {
      throw new JournalError("storage_error", err instanceof Error ? err.message : String(err));
    }
  }

  loadLatestSnapshot(workflowId: string): SnapshotRecord | null {
    try {
      const row = this.db
        .prepare(
          "SELECT seq, state_json FROM snapshots WHERE workflow_id = ? ORDER BY seq DESC LIMIT 1",
        )
        .get(workflowId) as unknown as SnapshotRecord | undefined;
      return row ?? null;
    } catch (err) {
      throw new JournalError("storage_error", err instanceof Error ? err.message : String(err));
    }
  }

  close(): void {
    this.db.close();
  }
}

const WATCH_STREAM = "watch:";
const REPORT_STREAM = "watch-report:";

/** One row of the `workflow` table. */
export interface WorkflowRow {
  id: string;
  kind: string;
  state: string;
  started_ms: number;
  updated_ms: number;
  finished_ms: number | null;
}

export function workflowRowToJson(row: WorkflowRow): Record<string, JsonValue> {
  return {
    id: row.id,
    kind: row.kind,
    state: row.state,
    started_ms: row.started_ms,
    updated_ms: row.updated_ms,
    finished_ms: row.finished_ms,
  };
}

/**
 * The daemon's one database door: holds the migrated entity DB connection
 * and the journal connection on the same `runs/qq.db` file.
 */
export class Store {
  readonly db: DatabaseSync;
  private readonly _journal: SqliteJournal;

  private constructor(db: DatabaseSync, journal: SqliteJournal) {
    this.db = db;
    this._journal = journal;
  }

  static open(dbPath: string): Store {
    const db = openDb(dbPath);
    db.exec(JOURNAL_SCHEMA_SQL);
    const journal = SqliteJournal.open(dbPath);
    return new Store(db, journal);
  }

  journal(): SqliteJournal {
    return this._journal;
  }

  withConn<T>(fn: (db: DatabaseSync) => T): T {
    return fn(this.db);
  }

  /** Remembers that `agent` is watched for `workflow`. Idempotent. */
  rememberAgentWatch(workflow: string, agent: string, nowMs: number): void {
    this.db
      .prepare(
        "INSERT INTO events (workflow_id, seq, ts_ms, kind, payload_json) " +
          "VALUES (?, 1, ?, 'watch_agent', ?) ON CONFLICT DO NOTHING",
      )
      .run(`${WATCH_STREAM}${workflow}:${agent}`, nowMs, JSON.stringify({ workflow, agent }));
  }

  /** Remembers that report `filePath` is watched for `workflow`. Idempotent. */
  rememberReportWatch(workflow: string, filePath: string, nowMs: number): void {
    this.db
      .prepare(
        "INSERT INTO events (workflow_id, seq, ts_ms, kind, payload_json) " +
          "VALUES (?, 1, ?, 'watch_report', ?) ON CONFLICT DO NOTHING",
      )
      .run(
        `${REPORT_STREAM}${workflow}:${filePath}`,
        nowMs,
        JSON.stringify({ workflow, path: filePath }),
      );
  }

  private watchPayloads(kind: string, prefix: string): Array<Record<string, unknown>> {
    const rows = this.db
      .prepare(
        "SELECT payload_json FROM events WHERE kind = ? " +
          "AND substr(workflow_id, 1, length(?)) = ? ORDER BY ts_ms, workflow_id",
      )
      .all(kind, prefix, prefix) as Array<{ payload_json: string }>;
    const out: Array<Record<string, unknown>> = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.payload_json) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          out.push(parsed as Record<string, unknown>);
        }
      } catch {
        // skip malformed
      }
    }
    return out;
  }

  agentWatches(): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    for (const v of this.watchPayloads("watch_agent", WATCH_STREAM)) {
      if (typeof v.workflow === "string" && typeof v.agent === "string") {
        out.push([v.workflow, v.agent]);
      }
    }
    return out;
  }

  reportWatches(): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    for (const v of this.watchPayloads("watch_report", REPORT_STREAM)) {
      if (typeof v.workflow === "string" && typeof v.path === "string") {
        out.push([v.workflow, v.path]);
      }
    }
    return out;
  }

  /** Records a workflow once; returns true when the row is new. */
  registerWorkflow(id: string, kind: string, nowMs: number): boolean {
    const res = this.db
      .prepare(
        "INSERT INTO workflow (id, kind, state, started_ms, updated_ms) " +
          "VALUES (?, ?, 'running', ?, ?) ON CONFLICT(id) DO NOTHING",
      )
      .run(id, kind, nowMs, nowMs);
    return Number(res.changes) === 1;
  }

  /** Moves a workflow to a terminal `state`; a repeat keeps the first finish time. */
  finishWorkflow(id: string, state: string, nowMs: number): void {
    this.db
      .prepare(
        "UPDATE workflow SET state = ?, updated_ms = ?, " +
          "finished_ms = COALESCE(finished_ms, ?) WHERE id = ?",
      )
      .run(state, nowMs, nowMs, id);
  }

  workflow(id: string): WorkflowRow | null {
    return this.workflows().find((w) => w.id === id) ?? null;
  }

  workflows(): WorkflowRow[] {
    const rows = this.db
      .prepare(
        "SELECT id, kind, state, started_ms, updated_ms, finished_ms " +
          "FROM workflow ORDER BY started_ms, id",
      )
      .all() as unknown as WorkflowRow[];
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      state: r.state,
      started_ms: Number(r.started_ms),
      updated_ms: Number(r.updated_ms),
      finished_ms: r.finished_ms === null ? null : Number(r.finished_ms),
    }));
  }

  close(): void {
    this._journal.close();
    this.db.close();
  }
}
