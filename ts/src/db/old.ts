import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { liveDbOpenRefused } from "./path.js";

export class OldDbError extends Error {
  readonly kind: "sqlite" | "io" | "live_db" | "not_found" | "pre_bus";
  readonly path?: string;

  constructor(
    kind: "sqlite" | "io" | "live_db" | "not_found" | "pre_bus",
    message: string,
    p?: string,
  ) {
    super(message);
    this.name = "OldDbError";
    this.kind = kind;
    this.path = p;
  }
}

export interface OldEvent {
  workflow_id: string;
  seq: number;
  ts_ms: number;
  kind: string;
  payload_json: string;
}

export interface OldSnapshot {
  workflow_id: string;
  seq: number;
  state_json: string;
}

export interface OldThread {
  id: string;
  owner: string;
  state: string;
  last_trigger_ms: number;
}

export interface OldTrigger {
  id: number;
  ts_ms: number;
  source: string;
  kind: string;
  actor: string;
  to_name: string | null;
  thread_id: string;
  summary: string;
  reference: string | null;
  payload_json: string | null;
  dedupe_key: string | null;
  farm: string;
}

export interface OldSubscription {
  thread_id: string;
  consumer: string;
  until_ms: number;
}

export interface OldCursor {
  consumer: string;
  trigger_id: number;
}

export interface OldAck {
  trigger_id: number;
  acked_ms: number;
  acked_by: string | null;
}

export interface OldSourceState {
  source: string;
  value: string;
}

export class OldDb {
  private readonly db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  static open(dbPath: string): OldDb {
    if (liveDbOpenRefused(dbPath)) {
      throw new OldDbError("live_db", `refused to open live database ${dbPath}`, dbPath);
    }
    let isFile = false;
    try {
      isFile = fs.statSync(dbPath).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      throw new OldDbError("not_found", `no database at ${dbPath}`, dbPath);
    }
    const db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA query_only = ON");
    const instance = new OldDb(db);
    if (
      !instance.hasTable("triggers") &&
      (instance.hasTable("farm_events") || instance.hasTable("mail"))
    ) {
      db.close();
      throw new OldDbError("pre_bus", "pre-bus database schema is not read");
    }
    return instance;
  }

  close(): void {
    this.db.close();
  }

  private hasTable(name: string): boolean {
    const row = this.db
      .prepare("SELECT COUNT(*) as c FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) as { c: number } | undefined;
    return (row?.c ?? 0) > 0;
  }

  private rows<T>(table: string, sql: string): T[] {
    if (!this.hasTable(table)) return [];
    return this.db.prepare(sql).all() as unknown as T[];
  }

  events(): OldEvent[] {
    return this.rows<OldEvent>(
      "events",
      "SELECT workflow_id, seq, ts_ms, kind, payload_json FROM events ORDER BY workflow_id, seq",
    );
  }

  snapshots(): OldSnapshot[] {
    return this.rows<OldSnapshot>(
      "snapshots",
      "SELECT workflow_id, seq, state_json FROM snapshots ORDER BY workflow_id, seq",
    );
  }

  threads(): OldThread[] {
    return this.rows<OldThread>(
      "threads",
      "SELECT id, owner, state, last_trigger_ms FROM threads ORDER BY id",
    );
  }

  triggers(): OldTrigger[] {
    return this.rows<OldTrigger>(
      "triggers",
      "SELECT id, ts_ms, source, kind, actor, to_name, thread_id, summary, ref as reference, payload_json, dedupe_key, farm FROM triggers ORDER BY id",
    );
  }

  subscriptions(): OldSubscription[] {
    return this.rows<OldSubscription>(
      "subscriptions",
      "SELECT thread_id, consumer, until_ms FROM subscriptions ORDER BY thread_id, consumer",
    );
  }

  cursors(): OldCursor[] {
    return this.rows<OldCursor>(
      "cursors",
      "SELECT consumer, trigger_id FROM cursors ORDER BY consumer",
    );
  }

  acks(): OldAck[] {
    return this.rows<OldAck>(
      "trigger_acks",
      "SELECT trigger_id, acked_ms, acked_by FROM trigger_acks ORDER BY trigger_id",
    );
  }

  sourceState(): OldSourceState[] {
    return this.rows<OldSourceState>(
      "source_state",
      "SELECT source, value FROM source_state ORDER BY source",
    );
  }
}

export interface RunsRow {
  worker: string;
  file: string;
  content: string;
}

const SIDECARS = new Set([
  "owner",
  "grid",
  "repo",
  "pipeline",
  "review",
  "base",
  "layout_role",
]);

export function readRunsDir(runsDir: string): RunsRow[] {
  const out: RunsRow[] = [];
  for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    const dot = name.lastIndexOf(".");
    if (dot === -1) continue;
    const stem = name.slice(0, dot);
    const ext = name.slice(dot + 1);
    let worker: string;
    let file: string;
    if (stem.startsWith(".")) {
      const w = stem.slice(1);
      if (ext === "state" && w.length > 0) {
        worker = w;
        file = "state";
      } else {
        continue;
      }
    } else if (SIDECARS.has(ext) && stem.length > 0) {
      worker = stem;
      file = ext;
    } else {
      continue;
    }
    const content = fs.readFileSync(path.join(runsDir, name), "utf8");
    out.push({ worker, file, content });
  }
  out.sort((a, b) =>
    a.worker !== b.worker ? a.worker.localeCompare(b.worker) : a.file.localeCompare(b.file),
  );
  return out;
}
