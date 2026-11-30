import type { DatabaseSync } from "../../core/db/sqlite.js";
import { setting } from "../../governance/config/store.js";
import type { MoveTo } from "../herdr/index.js";
import { cut, PER_TAB, recordedPanes, type Filter, type Pane, type PaneOps, type Scope } from "./layout.js";

export const DEFAULT_DEFERRED = ["working"] as const;

export interface Only {
  panes?: readonly string[];
  tab?: string;
}

export interface Arranged {
  moved: [string, string][];
  deferred: string[];
  unplaced: string[];
}

function inFamily(tab: string, base: string): boolean {
  if (tab === base) return true;
  if (!tab.startsWith(`${base}-`)) return false;
  const suffix = tab.slice(base.length + 1);
  return /^\+?\d+$/.test(suffix) && Number(suffix) >= 2;
}

function workspaceFor(pane: Pane, panes: readonly Pane[]): string | undefined {
  if (pane.role === "lead") return pane.group;
  return panes.find((p) => p.role === "lead" && p.group !== undefined && `${p.group}-lead` === pane.owner)?.group;
}

function destination(pane: Pane, panes: readonly Pane[]): MoveTo {
  const base = pane.gridTab!;
  const workspace = workspaceFor(pane, panes) ?? pane.workspace;
  const workspaceId = panes.find((p) => p.workspace === workspace)?.workspaceId;
  if (workspaceId === undefined) return { kind: "new_workspace", label: workspace, tabLabel: base };
  for (let i = 0; ; i++) {
    const label = i === 0 ? base : `${base}-${i + 1}`;
    const members = panes.filter((p) => p.workspaceId === workspaceId && p.tab === label && p.id !== pane.id);
    if (members.length === 0) {
      return { kind: "new_tab", workspace: workspaceId === pane.workspaceId ? undefined : workspaceId, label };
    }
    if (members.length < PER_TAB) {
      const [index, dir] = cut(members.length);
      const anchor = members[index] ?? members[0]!;
      return { kind: "split", tab: anchor.tabId, anchor: anchor.id, dir };
    }
  }
}

export async function arrange(
  ops: PaneOps,
  farm: string | undefined,
  only: Only = {},
  deferred: readonly string[] = DEFAULT_DEFERRED,
  onMove?: (old: string, now: string) => void,
): Promise<Arranged> {
  const ids = only.panes === undefined ? undefined : new Set(only.panes);
  const tries = new Map<string, number>();
  const skip = new Set<string>();
  const result: Arranged = { moved: [], deferred: [], unplaced: [] };
  let panes = await ops.panes();
  const due = () => panes.filter((p) => p.gridTab !== undefined
    && (p.role === "lead" || p.role === "worker")
    && (farm === undefined || p.farm === undefined || farm === p.farm)
    && (only.tab === undefined || only.tab === p.tab || only.tab === p.gridTab)
    && (ids === undefined || ids.has(p.id))
    && ((workspaceFor(p, panes) ?? p.workspace) !== p.workspace || !inFamily(p.tab, p.gridTab)));
  const waiting = (p: Pane) => p.status !== undefined && deferred.includes(p.status);
  const budget = panes.length * 3 + 8;
  for (let i = 0; i < budget; i++) {
    const pending = due().filter((p) => !waiting(p) && !skip.has(p.id));
    const next = pending.find((p) => p.role === "lead") ?? pending[0];
    if (!next) break;
    if (!ops.movePane) throw new Error("pane move not supported by this client");
    const now = await ops.movePane(next.id, destination(next, panes));
    if (now === undefined) {
      skip.add(next.id);
      continue;
    }
    if (ids?.delete(next.id)) ids.add(now);
    const count = (tries.get(now) ?? 0) + 1;
    tries.set(now, count);
    if (count >= 2) skip.add(now);
    result.moved.push([next.id, now]);
    onMove?.(next.id, now);
    panes = await ops.panes();
  }
  for (const pane of due()) (waiting(pane) ? result.deferred : result.unplaced).push(pane.id);
  return result;
}

export function deferredStatuses(db: DatabaseSync): string[] {
  try {
    const value = setting(db, "grid.deferred_statuses");
    if (Array.isArray(value)) return value.filter((item) => typeof item === "string");
  } catch {
    // Keep the default for unreadable settings.
  }
  return [...DEFAULT_DEFERRED];
}

export function arrangeFiltered(
  ops: PaneOps, db: DatabaseSync, scope: Scope, filter: Filter = {},
): Promise<Arranged> {
  const names = new Set(filter.only);
  const panes = names.size > 0 ? recordedPanes(db).filter((r) => names.has(r.name)).map((r) => r.pane) : undefined;
  return arrange(ops, scope.farm, { panes, tab: filter.tab }, deferredStatuses(db), (old, now) => {
    if (old !== now) {
      db.prepare("UPDATE agent SET pane_id = ? WHERE pane_id = ? AND ended_ms IS NULL").run(now, old);
    }
  });
}
