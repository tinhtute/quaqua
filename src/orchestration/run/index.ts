import type { DatabaseSync } from "../../core/db/sqlite.js";
import type { Install } from "../../cli/index.js";
import { runCommand } from "./show.js";

export const INSTALL: Install = (registry) => registry.register({
  name: "run", help: "run show <workflow|id> | run list [--project <slug>]", run: runCommand,
});

export interface NewRun {
  workflowId: string;
  agentId: number;
  taskId: number | null;
  kind: string;
  harness: string;
  model: string;
  effort: string | null;
  base: string | null;
  nowMs: number;
}

export interface RunRow {
  id: number;
  workflowId: string;
  agent: string;
  role: string;
  kind: string;
  harness: string;
  model: string;
  effort: string | null;
  candidateSha: string | null;
  endedMs: number | null;
  outcome: string | null;
  costState: string;
  costUsd: number | null;
}

export function transaction<T>(conn: DatabaseSync, action: () => T): T {
  conn.exec("BEGIN");
  try {
    const value = action();
    conn.exec("COMMIT");
    return value;
  } catch (error) {
    conn.exec("ROLLBACK");
    throw error;
  }
}

export function open(conn: DatabaseSync, run: NewRun): number {
  return transaction(conn, () => {
    const existing = conn.prepare("SELECT id FROM run WHERE workflow_id = ?").get(run.workflowId);
    if (existing) return existing.id as number;
    const { lastInsertRowid: id } = conn.prepare(`
      INSERT INTO run (task_id, agent_id, kind, workflow_id, harness, model, effort, started_ms, cost_state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown')
    `).run(run.taskId, run.agentId, run.kind, run.workflowId, run.harness, run.model, run.effort, run.nowMs);
    if (run.base !== null) {
      conn.prepare("INSERT INTO run_artifact (run_id, kind, path) VALUES (?, 'base', ?)").run(id, run.base);
    }
    return Number(id);
  });
}

export function close(
  conn: DatabaseSync, workflowId: string, outcome: string, candidateSha: string | null, nowMs: number,
): boolean {
  return conn.prepare(`
    UPDATE run SET ended_ms = ?, outcome = ?, candidate_sha = ?
    WHERE workflow_id = ? AND ended_ms IS NULL
  `).run(nowMs, outcome, candidateSha, workflowId).changes === 1;
}

export function byWorkflow(conn: DatabaseSync, workflowId: string): RunRow | null {
  const row = conn.prepare(`
    SELECT r.id, r.workflow_id AS workflowId, a.name AS agent, a.role, r.kind, r.harness, r.model, r.effort,
      r.candidate_sha AS candidateSha, r.ended_ms AS endedMs, r.outcome,
      r.cost_state AS costState, r.cost_usd AS costUsd
    FROM run r JOIN agent a ON a.id = r.agent_id WHERE r.workflow_id = ?
  `).get(workflowId);
  return row === undefined ? null : { ...row } as unknown as RunRow;
}
