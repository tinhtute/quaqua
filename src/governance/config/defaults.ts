import type { JsonValue } from "../../core/rpc/index.js";

/**
 * Engine defaults for settings a workspace's team.toml does not carry. A setting is read from the
 * config database first; this table is the fallback the engine supplies when the row is absent, so
 * `quaqua config get <key>` and `quaqua config diff` show the value a spawn actually uses.
 *
 * The two worker-cap numbers used to live in WORKSPACE_PROTOCOL.md (DEFAULT_CAP and CEILING); they
 * are here now, and a `quaqua config set` row overrides them.
 */
export const ENGINE_DEFAULTS: ReadonlyMap<string, JsonValue> = new Map<string, JsonValue>([
  ["limits.max_workers_per_project", 4],
  ["limits.max_workers_ceiling", 8],
  ["limits.max_workers_per_orchestrator", 8],
  ["roles.lead.max_peers", 4],
]);

export function engineDefault(key: string): JsonValue | undefined {
  return ENGINE_DEFAULTS.get(key);
}
