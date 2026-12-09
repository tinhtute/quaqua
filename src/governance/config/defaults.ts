import type { JsonValue } from "../../core/rpc/index.js";
import { workspaceAsset } from "../init/assets.js";
import { parse } from "./parse.js";

/**
 * Settings the engine falls back on when the config database has no row for them. The numbers are
 * not here: they come from the shipped `templates/workspace/team.toml`, so the template is the one
 * place a cap default is written (a test holds this list and that file together). A workspace that
 * was seeded before a key reached the template still resolves it until the row is imported.
 */
export const DEFAULTED_KEYS: readonly string[] = [
  "limits.max_workers_per_project",
  "limits.max_workers_ceiling",
  "limits.max_workers_per_orchestrator",
  "roles.lead.max_peers",
];

let shipped: Map<string, JsonValue> | undefined;

function shippedSettings(): Map<string, JsonValue> {
  shipped ??= parse(workspaceAsset("team.toml").toString("utf8")).settings;
  return shipped;
}

export function engineDefault(key: string): JsonValue | undefined {
  return DEFAULTED_KEYS.includes(key) ? shippedSettings().get(key) : undefined;
}
