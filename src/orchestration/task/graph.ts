import type { DatabaseSync } from "../../core/db/sqlite.js";

export const DISPOSITIONS: readonly string[] = ["engineer", "architect", "reviewer", "scout"];
export const DEFAULT_DISPOSITION = "engineer";
export const VERIFIED = "verified";
export const BLOCKED = "blocked";
export const REOPEN_REQUEST = "reopen_request";
export const DEPENDENCY_REQUEST = "dependency_request";

export function endState(outcome: string): string | undefined {
  switch (outcome) {
    case VERIFIED: case "no_changes": return VERIFIED;
    case REOPEN_REQUEST: return REOPEN_REQUEST;
    case DEPENDENCY_REQUEST: return DEPENDENCY_REQUEST;
    case "reported_blocked": case BLOCKED: return BLOCKED;
    default: return undefined;
  }
}

export function settle(db: DatabaseSync, taskId: number, outcome: string): void {
  const state = endState(outcome);
  if (state !== undefined) db.prepare("UPDATE task SET state = ? WHERE id = ?").run(state, taskId);
}

export function disposition(db: DatabaseSync, taskId: number): string | undefined {
  return db.prepare("SELECT disposition FROM task WHERE id = ?").get(taskId)?.disposition as string | undefined;
}

export function addParent(db: DatabaseSync, task: number, parent: number): void {
  const project = (id: number) => {
    const row = db.prepare("SELECT project_id FROM task WHERE id = ?").get(id);
    if (!row) throw new Error(`no task ${id}`);
    return row.project_id;
  };
  if (task === parent) throw new Error(`task ${task} cannot be its own parent`);
  if (project(task) !== project(parent)) {
    throw new Error(`task ${parent} belongs to another project than task ${task}`);
  }
  const cycle = db.prepare(`WITH RECURSIVE below(id) AS (
    SELECT task_id FROM task_dep WHERE parent_id = ?
    UNION
    SELECT d.task_id FROM task_dep d JOIN below b ON d.parent_id = b.id
  ) SELECT EXISTS (SELECT 1 FROM below WHERE id = ?) AS cycle`).get(task, parent)?.cycle;
  if (cycle) throw new Error(`task ${parent} already depends on task ${task}: a cycle`);
  db.prepare("INSERT OR IGNORE INTO task_dep (task_id, parent_id) VALUES (?, ?)").run(task, parent);
}

export function unverifiedParents(db: DatabaseSync, task: number): number[] {
  return db.prepare(`SELECT p.id FROM task_dep d JOIN task p ON p.id = d.parent_id
    WHERE d.task_id = ? AND p.state <> ? ORDER BY p.id`).all(task, VERIFIED).map((row) => row.id as number);
}
