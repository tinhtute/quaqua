import type { DatabaseSync } from "../../core/db/sqlite.js";
import { capMin, capProblem, ConfigError, isCapKey, isTable } from "./parse.js";
import { setting, settingOrDefault } from "./store.js";

/** The per-project override; `limits.max_workers_per_project` is the floor a project inherits. */
export const PROJECT_CAP_KEY = (slug: string): string => "projects." + slug + ".max_workers";
/** The key this branch first shipped, and the one an older import could still hold as a `[projects.x]` row. */
export const LEGACY_PROJECT_CAP = "max_workers_per_orchestrator";
export const LEGACY_PROJECT_CAP_KEY = (slug: string): string => "projects." + slug + "." + LEGACY_PROJECT_CAP;
export const PROJECT_CAP = "limits.max_workers_per_project";
export const CAP_CEILING = "limits.max_workers_ceiling";
export const ORCHESTRATOR_CAP = "limits.max_workers_per_orchestrator";
export const LEAD_PEERS = "roles.lead.max_peers";
export { capProblem, isCapKey };

function integer(db: DatabaseSync, key: string): number {
  const value = settingOrDefault(db, key);
  if (value === undefined) throw new ConfigError("no cap is configured: set " + key + " with `quaqua config set " + key + " <n>`");
  return valid(key, value);
}

function valid(key: string, value: unknown): number {
  const problem = capProblem(key, value, capMin(key));
  if (problem !== null) throw new ConfigError(problem + " — set it with `quaqua config set " + key + " <n>`");
  return value as number;
}

/** Where a project's number came from: its own row (new or retired shape), or the inherited default. */
export type CapSource = "project" | "legacy" | "inherited";

export interface OwnCap {
  value: number;
  key: string;
  source: "project" | "legacy";
}

/**
 * The project's own row, whatever shape it landed in: `projects.<slug>.max_workers`, the retired
 * `projects.<slug>.max_workers_per_orchestrator`, or a `[projects.<slug>]` table an older import
 * stored. Reading all three is the migration path — nothing is silently lowered to the default.
 */
function own(db: DatabaseSync, slug: string): OwnCap | undefined {
  const key = PROJECT_CAP_KEY(slug);
  const own = settingOrDefault(db, key);
  if (own !== undefined) return { value: valid(key, own), key, source: "project" };
  const retired = LEGACY_PROJECT_CAP_KEY(slug);
  const old = settingOrDefault(db, retired);
  if (old !== undefined) return { value: valid(retired, old), key: retired, source: "legacy" };
  const table = setting(db, "projects." + slug);
  if (table === undefined || !isTable(table)) return undefined;
  const field = table.max_workers === undefined ? LEGACY_PROJECT_CAP : "max_workers";
  if (table[field] === undefined) return undefined;
  const at = "projects." + slug + "." + field;
  return { value: valid(at, table[field]), key: at, source: "legacy" };
}

export interface WorkerCap {
  /** The number a spawn is held to. */
  cap: number;
  /** The key the number came from. */
  key: string;
  /** `inherited` means the project has no row of its own. */
  source: CapSource;
  /** What that key asked for, before the ceiling. */
  requested: number;
  ceiling: { value: number; key: string };
}

/**
 * The per-project worker cap: the project's own row when it has one, `limits.max_workers_per_project`
 * otherwise, never above `limits.max_workers_ceiling`. It counts every live Peer of the project,
 * whoever spawned it — a per-project cap, not a per-orchestrator one.
 */
export function workerCap(db: DatabaseSync, slug: string): WorkerCap {
  const ownCap = own(db, slug);
  const requested = ownCap?.value ?? integer(db, PROJECT_CAP);
  const ceiling = { value: integer(db, CAP_CEILING), key: CAP_CEILING };
  return {
    cap: Math.min(requested, ceiling.value),
    key: ownCap?.key ?? PROJECT_CAP,
    source: ownCap?.source ?? "inherited",
    requested,
    ceiling,
  };
}

export interface OrchestratorCap {
  max: number;
  key: string;
}

/**
 * A Lead's own `roles.lead.max_peers` when it is the tighter number, the global cap otherwise. A bad
 * `roles.lead.max_peers` is reported to a Lead only: no other caller reads it.
 */
export function orchestratorCap(db: DatabaseSync, role: string | undefined): OrchestratorCap {
  const global = integer(db, ORCHESTRATOR_CAP);
  if (role !== "lead") return { max: global, key: ORCHESTRATOR_CAP };
  const peers = integer(db, LEAD_PEERS);
  return peers <= global ? { max: peers, key: LEAD_PEERS } : { max: global, key: ORCHESTRATOR_CAP };
}
