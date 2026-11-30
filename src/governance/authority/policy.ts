import type { DatabaseSync, SQLInputValue } from "../../core/db/sqlite.js";

export const JOURNAL_STREAM = "authority:refusals";
export const REFUSAL_KIND = "refusal";

export type Role = "cos" | "supervisor" | "lead" | "peer";
export type Fence = "fenced" | "unfenced";
export type Op = "spawn" | "merge" | "push" | "config_write" | "task_create";
export interface Refusal { caller: string; edge: string; target: string; reason: string }
export type Decision = { kind: "allowed" } | { kind: "refused"; refusal: Refusal };
export interface Actor { id: number; name: string; role: Role; projectId: number | null; spawnerId: number | null }

export class AuthError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`authority: ${message}`, options);
    this.name = "AuthError";
  }
}

const journalSchema = `
CREATE TABLE IF NOT EXISTS events (
  workflow_id TEXT NOT NULL, seq INTEGER NOT NULL, ts_ms INTEGER NOT NULL,
  kind TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY (workflow_id, seq)
);
CREATE TABLE IF NOT EXISTS snapshots (
  workflow_id TEXT NOT NULL, seq INTEGER NOT NULL, state_json TEXT NOT NULL,
  PRIMARY KEY (workflow_id, seq)
);`;

export const allowed: Decision = { kind: "allowed" };

export function authQuery<T>(read: () => T): T {
  try { return read(); }
  catch (err) {
    if (err instanceof AuthError) throw err;
    throw new AuthError(err instanceof Error ? err.message : String(err), { cause: err });
  }
}

export function fenceFor(driver: "native" | "generic"): Fence {
  return driver === "native" ? "fenced" : "unfenced";
}

export function resolve(db: DatabaseSync, name: string): Actor | undefined {
  const row = authQuery(() => db.prepare(`
    SELECT id, name, role, project_id, spawner_id FROM agent
    WHERE name = ? AND ended_ms IS NULL ORDER BY started_ms DESC, id DESC LIMIT 1
  `).get(name));
  if (!row || !["cos", "supervisor", "lead", "peer"].includes(String(row.role))) return undefined;
  return { id: Number(row.id), name: String(row.name), role: row.role as Role,
    projectId: row.project_id === null ? null : Number(row.project_id),
    spawnerId: row.spawner_id === null ? null : Number(row.spawner_id) };
}

function exists(db: DatabaseSync, statement: string, ...args: SQLInputValue[]): boolean {
  return authQuery(() => db.prepare(statement).get(...args) !== undefined);
}

function hasEdge(db: DatabaseSync, from: Role, to: Role, edge: string): boolean {
  return exists(db, "SELECT 1 FROM topology_edge WHERE from_role = ? AND to_role = ? AND edge = ?", from, to, edge);
}

export function refuse(db: DatabaseSync, caller: string, edge: string, target: string, reason: string): Decision {
  const refusal = { caller, edge, target, reason };
  const payload = JSON.stringify({ ...refusal, caller_role: resolve(db, caller)?.role ?? null });
  authQuery(() => {
    db.exec(journalSchema);
    db.prepare(`
      INSERT INTO events (workflow_id, seq, ts_ms, kind, payload_json)
      SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ? FROM events WHERE workflow_id = ?
    `).run(JOURNAL_STREAM, Date.now(), REFUSAL_KIND, payload, JOURNAL_STREAM);
  });
  return { kind: "refused", refusal };
}

export function refusals(db: DatabaseSync): Refusal[] {
  return authQuery(() => {
    db.exec(journalSchema);
    return db.prepare("SELECT payload_json FROM events WHERE workflow_id = ? AND kind = ? ORDER BY seq")
      .all(JOURNAL_STREAM, REFUSAL_KIND).map((row) => {
        const value = JSON.parse(String(row.payload_json));
        const text = (key: string) => typeof value?.[key] === "string" ? value[key] as string : "";
        return { caller: text("caller"), edge: text("edge"), target: text("target"), reason: text("reason") };
      });
  });
}

const inactive = (who: string) => `'${who}' is not an active agent`;
const supervisorPeer = "a Supervisor has no edge to Peers";

export function checkSpawn(db: DatabaseSync, caller: string, target: Role, project: number | null): Decision {
  const deny = (reason: string) => refuse(db, caller, "spawn", target, reason);
  const actor = resolve(db, caller);
  if (!actor) return deny(inactive(caller));
  if (actor.role === "peer") return deny("a Peer can spawn nothing");
  if (actor.role === "supervisor" && target === "peer") return deny(supervisorPeer);
  if (target === "lead" && project === null) return deny("a Lead needs a project");
  if (!hasEdge(db, actor.role, target, "spawn")) return deny(`no spawn edge ${actor.role} -> ${target}`);
  if (target === "lead" && exists(db,
    "SELECT id FROM agent WHERE project_id = ? AND role = 'lead' AND ended_ms IS NULL", project)) {
    return deny("one Lead per project");
  }
  return allowed;
}

function checkPair(db: DatabaseSync, caller: string, target: string, edge: "mail" | "prompt" | "question"): Decision {
  const deny = (reason: string) => refuse(db, caller, edge, target, reason);
  const c = resolve(db, caller);
  if (!c) return deny(inactive(caller));
  const t = resolve(db, target);
  if (!t) return deny(inactive(target));
  if (edge === "mail" && c.role === "peer") {
    if (t.role === "peer") return deny("Peer-to-Peer mail is refused");
    return c.spawnerId === t.id ? allowed : deny("a Peer mails only its spawner");
  }
  const noEdge = () => deny(`no ${edge} edge ${c.role} -> ${t.role}`);
  if (edge === "question") return t.role !== "peer" && hasEdge(db, c.role, t.role, edge) ? allowed : noEdge();
  if (edge === "prompt") {
    const value = authQuery(() => {
      const row = db.prepare("SELECT value_json FROM setting WHERE key = ?").get(`roles.${c.role}.can_prompt`);
      return row ? JSON.parse(String(row.value_json)) as unknown : null;
    });
    if (c.role === "supervisor" && t.role === "peer") return deny(supervisorPeer);
    return c.role !== "peer" && Array.isArray(value) && value.includes(t.role) ? allowed : noEdge();
  }
  if (c.role === "supervisor" && t.role === "peer") return deny(supervisorPeer);
  if (!["mail", "spawn", "report"].some((key) => hasEdge(db, c.role, t.role, key))) return noEdge();
  if (c.role === "lead" && t.role === "peer" && t.spawnerId !== c.id
      && (c.projectId === null || c.projectId !== t.projectId)) {
    return deny("a Lead mails only Peers of its own project");
  }
  return allowed;
}

export const checkMail = (db: DatabaseSync, caller: string, target: string): Decision => checkPair(db, caller, target, "mail");
export const checkPrompt = (db: DatabaseSync, caller: string, target: string): Decision => checkPair(db, caller, target, "prompt");
export const checkQuestion = (db: DatabaseSync, caller: string, target: string): Decision => checkPair(db, caller, target, "question");

export function checkOrchestration(db: DatabaseSync, caller: string, op: Op, fence: Fence): Decision {
  const actor = resolve(db, caller);
  if (!actor) return refuse(db, caller, "orchestration", op, inactive(caller));
  if (actor.role === "peer") return refuse(db, caller, "orchestration", op, "a Peer identity runs no orchestration call");
  if (op === "push" && fence === "unfenced") {
    return refuse(db, caller, "push", op, "an unfenced driver never pushes; ask a fenced Lead, or the owner pushes");
  }
  return allowed;
}
