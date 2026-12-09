import type { DatabaseSync } from "../../core/db/sqlite.js";
import { allowed, AuthError, authQuery, refuse, type Decision } from "./policy.js";

/**
 * The per-project cap is a config setting now (`projects.<slug>.max_workers`,
 * `limits.max_workers_per_project`, `limits.max_workers_ceiling`): this module only turns the number
 * into the authority decision a spawn records. It counts every live Peer of the project, whatever
 * spawned it — a per-project cap, wider in scope than `limits.max_workers_per_orchestrator` (one
 * orchestrator, weighted by kind).
 */
export interface CapRefusal { cap: number; key: string }

export function checkWorkerCap(
  db: DatabaseSync, caller: string, project: number, cap: CapRefusal,
): Decision {
  if (!Number.isSafeInteger(cap.cap) || cap.cap < 0) throw new AuthError(`worker cap must be an integer >= 0 (got ${cap.cap})`);
  const row = authQuery(() => db.prepare(
    "SELECT COUNT(*) AS active FROM agent WHERE project_id = ? AND role = 'peer' AND ended_ms IS NULL",
  ).get(project));
  const active = Number(row?.active);
  return active >= cap.cap
    ? refuse(db, caller, "spawn", "peer", `worker cap ${cap.cap} reached (${active} active, ${cap.key})`)
    : allowed;
}
