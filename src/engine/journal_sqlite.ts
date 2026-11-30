import type { DatabaseSync } from "../db/sqlite.js";
import { EventRecord, JournalError, SnapshotRecord, type Journal } from "./journal.js";
import { openConn, retryWhileBusy } from "./sqlite.js";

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

function storage<T>(op: () => T): T {
  try {
    return op();
  } catch (cause) {
    if (cause instanceof JournalError) throw cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new JournalError("StorageError", `journal storage error: ${message}`, undefined, { cause });
  }
}

export class SqliteJournal implements Journal {
  private constructor(private readonly conn: DatabaseSync, readonly path: string) {}

  static open(path: string): SqliteJournal {
    return storage(() => {
      const conn = openConn(path);
      try {
        retryWhileBusy(() => conn.exec(JOURNAL_SCHEMA_SQL));
        return new SqliteJournal(conn, path);
      } catch (error) {
        conn.close();
        throw error;
      }
    });
  }

  close(): void {
    this.conn.close();
  }

  appendEvent(workflowId: string, event: EventRecord): number {
    return storage(() => retryWhileBusy(() => {
      this.conn.exec("BEGIN IMMEDIATE");
      try {
        const head = this.conn.prepare(
          "SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE workflow_id = ?",
        ).get(workflowId);
        const seq = Number(head?.seq) + 1;
        if (event.seq !== 0 && event.seq !== seq) {
          throw JournalError.sequenceConflict(workflowId, seq, event.seq);
        }
        this.conn.prepare(
          "INSERT INTO events (workflow_id, seq, ts_ms, kind, payload_json) VALUES (?, ?, ?, ?, ?)",
        ).run(workflowId, seq, event.ts_ms, event.kind, event.payload_json);
        this.conn.exec("COMMIT");
        return seq;
      } catch (error) {
        if (this.conn.isTransaction) this.conn.exec("ROLLBACK");
        throw error;
      }
    }));
  }

  appendSnapshot(workflowId: string, snapshot: SnapshotRecord): void {
    storage(() => retryWhileBusy(() => this.conn.prepare(
      "INSERT INTO snapshots (workflow_id, seq, state_json) VALUES (?, ?, ?)",
    ).run(workflowId, snapshot.seq, snapshot.state_json)));
  }

  loadEvents(workflowId: string, sinceSeq: number): EventRecord[] {
    return storage(() => retryWhileBusy(() => this.conn.prepare(
      "SELECT seq, ts_ms, kind, payload_json FROM events WHERE workflow_id = ? AND seq >= ? ORDER BY seq",
    ).all(workflowId, sinceSeq).map(row => new EventRecord(
      row.seq as number, row.ts_ms as number, row.kind as string, row.payload_json as string,
    ))));
  }

  loadLatestSnapshot(workflowId: string): SnapshotRecord | undefined {
    return storage(() => retryWhileBusy(() => {
      const row = this.conn.prepare(
        "SELECT seq, state_json FROM snapshots WHERE workflow_id = ? ORDER BY seq DESC LIMIT 1",
      ).get(workflowId);
      return row && new SnapshotRecord(row.seq as number, row.state_json as string);
    }));
  }
}
