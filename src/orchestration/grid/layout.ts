import { basename, dirname } from "node:path";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import type { MoveTo } from "../herdr/index.js";
import { takeGridLock } from "./lock.js";

export const PER_TAB = 4;

export type Dir = "right" | "down";

export interface Pane {
  id: string;
  tab: string;
  harness?: string;
  role?: string;
  owner?: string;
  farm?: string;
  tabId: string;
  workspace: string;
  workspaceId: string;
  status?: string;
  gridTab?: string;
  group?: string;
}

export interface Scope {
  owner?: string;
  farm?: string;
}

export interface PaneOps {
  panes(): Promise<Pane[]>;
  createTab(label: string): Promise<Pane>;
  split(anchor: string, dir: Dir): Promise<Pane>;
  closePane(id: string): Promise<void>;
  claim(pane: string, scope: Scope): Promise<void>;
  movePane?(pane: string, to: MoveTo): Promise<string | undefined>;
}

export function farmId(runsDir: string): string | undefined {
  const root = basename(dirname(runsDir));
  return !root || root === "." || root === ".." ? undefined : root.toLowerCase().replace(/[^a-z0-9_-]/gu, "-");
}

export function scopeFromRunsDir(runsDir: string): Scope {
  return { owner: process.env.QUAQUA_OWNER || undefined, farm: farmId(runsDir) };
}

function admits(scope: Scope, pane: Pane): boolean {
  return (pane.role === undefined || pane.role === "worker") &&
    (scope.owner === undefined || pane.owner === undefined || scope.owner === pane.owner) &&
    (scope.farm === undefined || pane.farm === undefined || scope.farm === pane.farm);
}

export function tabLabel(repo: string, index: number): string {
  return index === 0 ? `${repo}-workers` : `${repo}-workers-${index + 1}`;
}

export function place(repo: string, occupied: readonly number[]): { tabIndex: number; tab: string; newTab: boolean } {
  const next = occupied.findIndex((n) => n < PER_TAB);
  const tabIndex = next < 0 ? occupied.length : next;
  return { tabIndex, tab: tabLabel(repo, tabIndex), newTab: next < 0 };
}

const taken = (pane: Pane) => pane.harness !== undefined || pane.role === "worker";

export function occupancy(repo: string, panes: readonly Pane[]): number[] {
  const counts = new Map<string, number>();
  for (const pane of panes) counts.set(pane.tab, (counts.get(pane.tab) ?? 0) + Number(taken(pane)));
  const result: number[] = [];
  for (let i = 0; counts.has(tabLabel(repo, i)); i++) result.push(counts.get(tabLabel(repo, i))!);
  return result;
}

export function cut(n: number): [number, Dir] {
  if (n === 1) return [0, "right"];
  if (n === 2) return [1, "down"];
  return [0, "down"];
}

export async function acquire(ops: PaneOps, repo: string, scope: Scope, lockDir: string): Promise<string> {
  const lock = await takeGridLock(lockDir);
  try {
    const panes = await ops.panes();
    const target = place(repo, occupancy(repo, panes));
    const inTab = panes.filter((p) => p.tab === target.tab);
    const free = inTab.find((p) => !taken(p) && admits(scope, p));
    let id: string;
    if (target.newTab || inTab.length === 0) id = (await ops.createTab(target.tab)).id;
    else if (free) id = free.id;
    else {
      const [anchor, dir] = cut(inTab.length);
      id = (await ops.split((inTab[anchor] ?? inTab[0]!).id, dir)).id;
    }
    await ops.claim(id, scope);
    return id;
  } finally {
    lock.release();
  }
}

export interface Recorded {
  name: string;
  pane: string;
  open: boolean;
}

export interface Filter {
  only?: readonly string[];
  tab?: string;
}

export interface Close {
  kind: "close";
  id: string;
}

export function recordedPanes(db: DatabaseSync): Recorded[] {
  return db.prepare(
    "SELECT name, pane_id, ended_ms IS NULL AS open FROM agent WHERE pane_id IS NOT NULL AND pane_id != ''",
  ).all().map((row) => ({ name: String(row.name), pane: String(row.pane_id), open: row.open === 1 }));
}

export function reconcilePlan(
  panes: readonly Pane[], recorded: readonly Recorded[], scope: Scope, filter: Filter = {},
): Close[] {
  const open = new Set<string>();
  const ended = new Set<string>();
  const selected = new Set<string>();
  const names = new Set(filter.only);
  for (const r of recorded) {
    (r.open ? open : ended).add(r.pane);
    if (names.has(r.name)) selected.add(r.pane);
  }
  return panes.filter((p) => (filter.tab === undefined || p.tab === filter.tab)
    && (names.size === 0 || selected.has(p.id)) && ended.has(p.id) && !open.has(p.id) && admits(scope, p))
    .map(({ id }) => ({ kind: "close", id }));
}

export async function reconcile(ops: PaneOps, db: DatabaseSync, scope: Scope, filter: Filter = {}): Promise<Close[]> {
  const plan = reconcilePlan(await ops.panes(), recordedPanes(db), scope, filter);
  for (const op of plan) await ops.closePane(op.id);
  return plan;
}
