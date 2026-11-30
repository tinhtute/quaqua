import fs from "node:fs";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import { setTimeout } from "node:timers/promises";
import { harness, resolveSpawn, type Harness } from "../../governance/config/index.js";
import { JOURNAL_SCHEMA_SQL } from "../../core/engine/journal_sqlite.js";
import type { HerdrClient, Reply } from "../herdr/index.js";
import type { SpawnDeps, SpawnDriver } from "./deps.js";
import { lookupBase, lookupHome } from "./lookup.js";

export type Role = "lead" | "peer";
export function parseRole(text: string): Role | undefined {
  return text === "lead" || text === "peer" ? text : undefined;
}

export interface SpawnSpec {
  name: string;
  kind: string;
  role: Role;
  pane: string;
  projectId: number | null;
  spawnerId: number | null;
}

export interface Spawned {
  agentId: number;
  harness: string;
  model: string;
  effort: string | null;
}

export class SpawnError extends Error {
  constructor(readonly kind: "config" | "no_driver" | "herdr" | "io" | "db" | "conflict" | "pane_busy", message: string) {
    super(message);
    this.name = "SpawnError";
  }
}

const describe = (err: unknown) => err instanceof Error ? err.message : String(err);

export function liveHarness(db: DatabaseSync, id: number): Harness | undefined {
  try {
    const row = db.prepare("SELECT harness, kind FROM agent WHERE id = ?").get(id);
    if (typeof row?.harness === "string") return harness(db, row.harness) ?? undefined;
    return typeof row?.kind === "string" ? resolveSpawn(db, row.kind).harness : undefined;
  } catch {
    return undefined;
  }
}

export type Trust = "no_dialog" | "ready" | "not_ready";
export interface Ready {
  polls: number;
  pollMs: number;
  settlePolls: number;
  settleMs: number;
}
export const DEFAULT_READY: Readonly<Ready> = { polls: 60, pollMs: 500, settlePolls: 10, settleMs: 100 };

export async function acceptTrustDialog(herdr: HerdrClient, name: string, pane: string, ready: Ready): Promise<Trust> {
  let drawn = "";
  for (let i = 0; i <= ready.settlePolls; i++) {
    const reply = await herdr.paneRead(pane, 40).catch(() => undefined);
    if (reply?.ok && reply.body.trim()) {
      drawn = reply.body;
      break;
    }
    if (i < ready.settlePolls) await setTimeout(ready.settleMs);
  }
  if (!drawn.includes("trust")) return "no_dialog";
  if (!(await herdr.agentSendKeys(name, ["down", "enter"]).catch(() => undefined))?.ok) return "not_ready";
  for (let i = 0; i < ready.polls; i++) {
    const reply = await herdr.paneRead(pane, 12).catch(() => undefined);
    if (reply?.ok && reply.body.trim() && !reply.body.includes("trust")
      && (await herdr.agentWait(name, ["idle"], 1_000).catch(() => undefined))?.ok) return "ready";
    if (i + 1 < ready.polls) await setTimeout(ready.pollMs);
  }
  return "not_ready";
}

/**
 * Mark a lookup home as in use for the rest of the spawn. A worker respawned under a name that
 * still has a home keeps that directory, and rewriting `mcp.json` inside it does not bump the
 * directory's mtime, so a concurrent sweep would read the home as abandoned and remove it
 * between here and the agent row. Touching it puts the home inside LOOKUP_HOME_GRACE_MS, which
 * covers the whole start: `herdr.agentStart` (60 s) plus the trust dialog.
 */
function holdLookupHome(home: string): void {
  try {
    const when = new Date();   // filesystem time is the real clock, whatever nowMs the caller was given
    fs.utimesSync(home, when, when);
  } catch { /* no home on disk (no language, or already gone): nothing to hold */ }
}

function lookupLaunchArgs(
  db: DatabaseSync, deps: SpawnDeps, driver: SpawnDriver, spec: SpawnSpec, nowMs: number, codeRoot?: string,
): readonly string[] {
  if (spec.role !== "peer") return [];
  const skip = (reason: string) => {
    console.error(`code-lookup skipped for ${spec.name}: ${reason}`);
    try {
      db.exec(JOURNAL_SCHEMA_SQL);
      db.prepare(`INSERT INTO events (workflow_id, seq, ts_ms, kind, payload_json)
        SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, 'code_lookup_skipped', ? FROM events WHERE workflow_id = ?`)
        .run(`lookup:${spec.name}`, nowMs, JSON.stringify({ worker: spec.name, reason }), `lookup:${spec.name}`);
    } catch { /* best effort */ }
    return [];
  };
  if (driver.harness !== "claude") return skip(`harness '${driver.harness}' has no lookup wiring`);
  let root = codeRoot;
  if (root === undefined && spec.projectId !== null) {
    try {
      root = db.prepare("SELECT repo_path FROM project WHERE id = ?").get(spec.projectId)?.repo_path as string | undefined;
    } catch { /* best effort */ }
  }
  if (root == null) return skip("no worktree and no project repo to root the lookup");
  const base = lookupBase(db);
  if (base === undefined) return skip("no database path to place the lookup home beside");
  const home = lookupHome(base, spec.name);
  if (home === undefined) return skip(`'${spec.name}' cannot name a lookup home`);
  let args: readonly string[] | undefined;
  try {
    args = deps.codeLookupArgs(driver, root, home);
  } catch (err) {
    return skip(`lookup setup failed for ${root}: ${describe(err)}`);
  }
  if (!args) return skip(`no supported language among tracked files in ${root}`);
  holdLookupHome(home);
  return args;
}

export async function spawnWith(
  db: DatabaseSync, herdr: HerdrClient, deps: SpawnDeps, spec: SpawnSpec, nowMs: number, ready: Ready, codeRoot?: string,
): Promise<Spawned> {
  let target;
  try { target = resolveSpawn(db, spec.kind); }
  catch (err) { throw new SpawnError("config", `config: ${describe(err)}`); }
  const driver = deps.resolve(target.harness);
  if (!driver) throw new SpawnError("no_driver", `no driver for harness '${target.harness.name}'`);
  let open, host;
  try {
    open = db.prepare("SELECT id, role, kind, project_id FROM agent WHERE name = ? AND ended_ms IS NULL").get(spec.name);
    if (open && (open.role !== spec.role || open.kind !== spec.kind || open.project_id !== spec.projectId)) {
      const project = open.project_id == null ? "None" : `Some(${open.project_id})`;
      throw new SpawnError("conflict", `agent '${spec.name}' is already open as ${open.role}/${open.kind ?? "-"}/project ${project}`);
    }
    host = db.prepare("SELECT name FROM agent WHERE pane_id = ? AND name <> ? AND ended_ms IS NULL")
      .get(spec.pane, spec.name)?.name;
  } catch (err) {
    if (err instanceof SpawnError) throw err;
    throw new SpawnError("db", `database: ${describe(err)}`);
  }
  if (host !== undefined) {
    throw new SpawnError("pane_busy", `pane ${spec.pane} already hosts open agent '${host}'; '${spec.name}' needs its own pane`);
  }
  const args = [...driver.launchArgs(target.model, target.effort), ...lookupLaunchArgs(db, deps, driver, spec, nowMs, codeRoot)];
  let reply: Reply;
  try { reply = await herdr.agentStart(spec.name, driver.herdrKind, spec.pane, 60_000, args); }
  catch (err) { throw new SpawnError("io", `herdr could not be run: ${describe(err)}`); }
  const code = reply.errorCode();
  if (!reply.ok && code !== "agent_not_ready") throw new SpawnError("herdr", `herdr refused the start: ${code ?? reply.body}`);
  const trust = driver.trustsFolderDialog ? await acceptTrustDialog(herdr, spec.name, spec.pane, ready) : "no_dialog";
  if (reply.ok ? trust === "not_ready" : trust !== "ready") {
    throw new SpawnError("herdr", `herdr refused the start: ${code ?? "agent_not_ready"}`);
  }
  let agentId: number;
  try {
    agentId = Number(open?.id ?? db.prepare(`INSERT INTO agent (name, role, kind, project_id, spawner_id, started_ms, pane_id,
      harness, model, effort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(spec.name, spec.role, spec.kind, spec.projectId, spec.spawnerId, nowMs, spec.pane,
        target.harness.name, target.model, target.effort).lastInsertRowid);
  } catch (err) {
    throw new SpawnError("db", `database: ${describe(err)}`);
  }
  return { agentId, harness: target.harness.name, model: target.model, effort: target.effort };
}

export function spawn(db: DatabaseSync, herdr: HerdrClient, deps: SpawnDeps, spec: SpawnSpec, nowMs: number): Promise<Spawned> {
  return spawnWith(db, herdr, deps, spec, nowMs, DEFAULT_READY);
}

export function spawnRooted(
  db: DatabaseSync, herdr: HerdrClient, deps: SpawnDeps, spec: SpawnSpec, nowMs: number, codeRoot: string,
): Promise<Spawned> {
  return spawnWith(db, herdr, deps, spec, nowMs, DEFAULT_READY, codeRoot);
}
