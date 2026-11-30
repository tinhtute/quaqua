import type { DatabaseSync } from "../../core/db/sqlite.js";

export { install } from "./verbs.js";

export const SURFACES = ["rule", "skill", "config", "protocol"] as const;
export type Surface = typeof SURFACES[number];
export type Risk = "low" | "high";
export type Decider = "cos" | "owner";

export interface Change {
  reversible: boolean;
  projects: number;
  surfaces: readonly Surface[];
  externalEffect: boolean;
}

export interface Text {
  observation?: string | null;
  evidence?: string | null;
  suspectedMechanism?: string | null;
  impact?: string | null;
  question?: string | null;
  recommendation?: string | null;
}

export interface NewProposal {
  loop: number;
  projectId: number | null;
  change: Change;
  protocolFloor?: Risk | null;
  text: Text;
}

export function classify(change: Change, protocolFloor?: Risk | null): Risk {
  return protocolFloor !== "high" && change.reversible && change.projects === 1 &&
    change.surfaces.length === 0 && !change.externalEffect ? "low" : "high";
}

export class BacklogError extends Error {
  constructor(readonly kind: "missing" | "closed" | "owner" | "unapproved" | "project", id: number) {
    super({
      missing: `no proposal ${id}`, closed: `proposal ${id} is not open`,
      owner: `proposal ${id} is high risk and waits for anh iu`,
      unapproved: `proposal ${id} is not approved`, project: `proposal ${id} names no project`,
    }[kind]);
  }
}

export function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

export function file(db: DatabaseSync, p: NewProposal, nowMs: number): number {
  const t = p.text;
  return Number(db.prepare(
    "INSERT INTO proposal (loop, risk, project_id, observation, evidence, suspected_mechanism, " +
      "impact, question, recommendation, created_ms, surface) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(p.loop, p.projectId === null ? "high" : classify(p.change, p.protocolFloor), p.projectId,
    t.observation ?? null, t.evidence ?? null, t.suspectedMechanism ?? null, t.impact ?? null,
    t.question ?? null, t.recommendation ?? null, nowMs, p.change.surfaces[0] ?? null).lastInsertRowid);
}

export function decide(db: DatabaseSync, id: number, by: Decider, approve: boolean, note: string | null, nowMs: number): void {
  transaction(db, () => {
    const row = db.prepare("SELECT risk, status FROM proposal WHERE id = ?").get(id);
    if (!row) throw new BacklogError("missing", id);
    if (row.status !== "open") throw new BacklogError("closed", id);
    if (by === "cos" && row.risk !== "low") throw new BacklogError("owner", id);
    db.prepare("INSERT INTO decision (proposal_id, decider_role, verdict, note, ts_ms) VALUES (?, ?, ?, ?, ?)")
      .run(id, by, approve ? "approve" : "reject", note, nowMs);
    db.prepare("UPDATE proposal SET status = ? WHERE id = ?").run(approve ? "approved" : "rejected", id);
  });
}

export function taskFromProposal(db: DatabaseSync, id: number, title: string, disposition: string, kind: string | null, nowMs: number): number {
  return transaction(db, () => {
    const row = db.prepare("SELECT status, project_id FROM proposal WHERE id = ?").get(id);
    if (!row) throw new BacklogError("missing", id);
    if (row.status !== "approved") throw new BacklogError("unapproved", id);
    const existing = db.prepare("SELECT id FROM task WHERE proposal_id = ? ORDER BY id LIMIT 1").get(id);
    if (existing) return Number(existing.id);
    if (row.project_id == null) throw new BacklogError("project", id);
    return Number(db.prepare(
      "INSERT INTO task (project_id, title, kind, disposition, state, proposal_id, created_ms) VALUES (?, ?, ?, ?, 'open', ?, ?)",
    ).run(row.project_id, title, kind, disposition, id, nowMs).lastInsertRowid);
  });
}

export function recordScore(db: DatabaseSync, runId: number, rubric: string, value: number, detailJson: string | null, nowMs: number): number {
  return Number(db.prepare("INSERT INTO score (run_id, rubric, value, detail_json, ts_ms) VALUES (?, ?, ?, ?, ?)")
    .run(runId, rubric, value, detailJson, nowMs).lastInsertRowid);
}
