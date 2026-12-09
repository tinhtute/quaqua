import type { DatabaseSync } from "../../core/db/sqlite.js";
import { capProblem, ConfigError, isCapKey } from "./parse.js";
import { settingOrDefault } from "./store.js";

/** The per-project override; `limits.max_workers_per_project` is the floor a project inherits. */
export const PROJECT_CAP_KEY = (slug: string): string => "projects." + slug + ".max_workers_per_orchestrator";
export const PROJECT_CAP = "limits.max_workers_per_project";
export const CAP_CEILING = "limits.max_workers_ceiling";
export const ORCHESTRATOR_CAP = "limits.max_workers_per_orchestrator";
export const LEAD_PEERS = "roles.lead.max_peers";
export { capProblem, isCapKey };

/** `roles.lead.max_peers = 0` is a legal answer (a Lead spawns nothing); other caps start at 1. */
function integer(db: DatabaseSync, key: string): number {
  const value = settingOrDefault(db, key);
  if (value === undefined) throw new ConfigError("no cap is configured: set " + key + " with `quaqua config set " + key + " <n>`");
  const problem = capProblem(key, value, key === LEAD_PEERS ? 0 : 1);
  if (problem !== null) throw new ConfigError(problem + " — set it with `quaqua config set " + key + " <n>`");
  return value as number;
}

function optional(db: DatabaseSync, key: string): number | undefined {
  const value = settingOrDefault(db, key);
  return value === undefined ? undefined : integer(db, key);
}

export interface WorkerCap {
  /** The number a spawn is held to. */
  cap: number;
  /** The key the number came from. */
  key: string;
  /** What that key asked for, before the ceiling. */
  requested: number;
  ceiling: { value: number; key: string };
}

/**
 * The per-project worker cap: `projects.<slug>.max_workers_per_orchestrator` when the project sets
 * one, `limits.max_workers_per_project` otherwise, never above `limits.max_workers_ceiling`.
 */
export function workerCap(db: DatabaseSync, slug: string): WorkerCap {
  const projectKey = PROJECT_CAP_KEY(slug);
  const own = optional(db, projectKey);
  const key = own === undefined ? PROJECT_CAP : projectKey;
  const requested = own ?? integer(db, PROJECT_CAP);
  const ceiling = { value: integer(db, CAP_CEILING), key: CAP_CEILING };
  return { cap: Math.min(requested, ceiling.value), key, requested, ceiling };
}

export interface OrchestratorCap {
  max: number;
  key: string;
}

/** A Lead's own `roles.lead.max_peers` when it is the tighter number, the global cap otherwise. */
export function orchestratorCap(db: DatabaseSync, role: string | undefined): OrchestratorCap {
  const global = integer(db, ORCHESTRATOR_CAP);
  const peers = integer(db, LEAD_PEERS);
  return role === "lead" && peers <= global ? { max: peers, key: LEAD_PEERS } : { max: global, key: ORCHESTRATOR_CAP };
}
