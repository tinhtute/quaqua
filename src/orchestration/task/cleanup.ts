import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import type { DaemonHost } from "../../core/contracts/index.js";
import { strArg } from "../../daemon/types.js";
import type { HerdrClient } from "../herdr/index.js";
import { cleanup as journalCleanup, today } from "../../governance/memory/journal.js";
import { RpcError, type JsonValue } from "../../core/rpc/index.js";
import type { CleanupRunDeps, GridCleanupDeps, GridPane, GridPaneOps, GridScope } from "./deps.js";
import { LOOKUP_DIR, lookupBase, lookupHome, removeLookupHome, sweepLookupHomes } from "./lookup.js";
import { liveHarness } from "./spawn.js";

export class OpsError extends Error {
  constructor(readonly kind: "no_agent" | "not_stopped" | "unverified" | "peers_open" | "dirty"
    | "wrong_repo" | "no_project" | "remains" | "git" | "other", message: string) {
    super(message);
    this.name = "OpsError";
  }
}
export interface Target { repo: string; worktree: string; runsDir: string; name: string; allowDirty: boolean }

const message = (err: unknown) => err instanceof Error ? err.message : String(err);
const noAgent = (name: string) => new OpsError("no_agent", `no open agent '${name}'`);
const notStopped = (name: string) => new OpsError("not_stopped", `'${name}' did not stop`);
const remainsError = (items: readonly string[]) => new OpsError("remains", `not cleaned, still present: ${items.join(", ")}`);
const dirtyError = (items: readonly string[]) => new OpsError("dirty", `worktree is dirty (pass --allow-dirty to discard): ${items.join(", ")}`);
function git(repo: string, args: readonly string[]): string {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new OpsError("git", message(result.error));
  if (result.status !== 0) throw new OpsError("git", result.stderr.trim());
  return result.stdout.trimEnd();
}
function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}
function canon(p: string): string {
  try { return fs.realpathSync(p); } catch { return p; }
}
const worktreeOf = (repo: string, name: string) => path.join(path.dirname(repo), ".wt", name);
const same = (a: string | null | undefined, b: string | null | undefined) => a == null || b == null || a === b;
function admitted(scope: GridScope, pane: GridPane, lead: boolean): boolean {
  return (pane.role == null || pane.role === "worker" || (lead && pane.role === "lead"))
    && same(scope.owner, pane.owner) && same(scope.farm, pane.farm);
}
interface Released { closed?: string; unverified?: string }

async function releasePane(db: DatabaseSync, panes: GridPaneOps, live: HerdrClient | undefined,
  scope: GridScope, name: string, lead: boolean): Promise<Released> {
  const row = db.prepare("SELECT pane_id, ended_ms IS NOT NULL AS ended FROM agent WHERE name = ? ORDER BY id DESC LIMIT 1").get(name);
  const recorded = typeof row?.pane_id === "string" && !row.ended && row.pane_id ? row.pane_id : undefined;
  let fromHerdr: string | undefined, lookupFailed = false;
  if (live) {
    const reply = await live.agentGet(name).catch(() => undefined);
    if (reply?.ok) {
      try {
        const result = JSON.parse(reply.body)?.result;
        const id = (result?.agent ?? result)?.pane_id;
        if (typeof id === "string" && id) fromHerdr = id;
      } catch { /* malformed reply */ }
      lookupFailed = fromHerdr === undefined;
    } else {
      const code = reply?.errorCode();
      lookupFailed = code !== "agent_not_found" && code !== "not_found";
    }
  }
  const pane = fromHerdr ?? recorded;
  if (pane === undefined) return lookupFailed ? { unverified: "pane unknown (herdr lookup failed)" } : {};
  if (db.prepare("SELECT 1 FROM agent WHERE pane_id = ? AND ended_ms IS NULL AND name != ? LIMIT 1").get(pane, name)) return {};
  const found = (await panes.panes()).find((p) => p.id === pane);
  if (found && admitted(scope, found, lead)) {
    await panes.closePane(found.id);
    return { closed: found.id };
  }
  if (found && fromHerdr) return {
    unverified: `pane ${found.id} (out of scope: owner ${found.owner ?? "-"}, farm ${found.farm ?? "-"}, role ${found.role ?? "-"})`,
  };
  return !found && lookupFailed ? { unverified: `pane ${pane} (herdr lookup failed; cannot tell whether it is gone)` } : {};
}
async function paneRemains(panes: GridPaneOps, release: Released): Promise<string[]> {
  const remains: string[] = [];
  if (release.closed && (await panes.panes()).some((p) => p.id === release.closed)) remains.push(`pane ${release.closed}`);
  if (release.unverified) remains.push(release.unverified);
  return remains;
}
function repoOf(db: DatabaseSync, name: string): string | undefined {
  const repo = db.prepare(`SELECT p.repo_path FROM agent a JOIN project p ON p.id = a.project_id
    WHERE a.name = ? ORDER BY a.id DESC LIMIT 1`).get(name)?.repo_path;
  return typeof repo === "string" ? repo : undefined;
}
const namesOneFile = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** The repo `spawn` recorded for a worker on disk (`runs/<name>.repo`), if the name can address one. */
function recordedRepo(runs: string, name: string): string | undefined {
  if (!namesOneFile.test(name)) return undefined;
  try {
    const repo = fs.readFileSync(path.join(runs, `${name}.repo`), "utf8").trim();
    return repo === "" ? undefined : repo;
  } catch { return undefined; }
}
/**
 * A recorded path only counts when a project row already names that same repo. The answer is the real
 * path, not the row's spelling: an alias row (a symlink in another directory) matches the same repo,
 * and its dirname would put the worktree somewhere the worker never was.
 */
function registeredRepo(db: DatabaseSync, candidate: string): string | undefined {
  const want = canon(candidate);
  for (const { repo_path } of db.prepare("SELECT repo_path FROM project").all()) {
    if (typeof repo_path === "string" && repo_path !== "" && canon(repo_path) === want) return want;
  }
  return undefined;
}
/**
 * The repo to clean `name` under: the agent row's project, else the repo its spawn record names — but
 * only when a project row vouches for that path, so a stale or hostile record cannot aim cleanup at
 * a directory outside every registered project.
 */
function targetRepo(db: DatabaseSync, runs: string, name: string): string | undefined {
  const fromAgent = repoOf(db, name);
  if (fromAgent !== undefined) return fromAgent;
  const recorded = recordedRepo(runs, name);
  return recorded === undefined ? undefined : registeredRepo(db, recorded);
}
function removeSidecars(runs: string, name: string): void {
  const remove = (file: string) => { try { fs.unlinkSync(path.join(runs, file)); } catch { /* best effort */ } };
  try {
    for (const file of fs.readdirSync(runs)) if (file.startsWith(`.${name}.`)) remove(file);
  } catch { /* best effort */ }
  remove(`${name}.base`);
}
/**
 * The spawn record is the proof a dead orphan was cleaned under, and the only thing that can find its
 * repo once the agent row is gone. It goes only after the cleanup is confirmed complete, so a run that
 * stops half way (a pane that would not close, a home that would not go) can be retried.
 */
function dropSpawnRecord(runs: string, name: string): void {
  try { fs.unlinkSync(path.join(runs, `${name}.repo`)); } catch { /* best effort */ }
}
/** The branch a worktree of `repo` has checked out, read from the repo's own worktree list. */
function branchOf(repo: string, worktree: string): string | undefined {
  try {
    for (const block of git(repo, ["worktree", "list", "--porcelain"]).split("\n\n")) {
      const lines = block.split(/\r?\n/);
      const tree = lines.find((line) => line.startsWith("worktree "))?.slice(9);
      if (tree === undefined || canon(tree) !== canon(worktree)) continue;
      return lines.find((line) => line.startsWith("branch "))?.slice(7).trim();
    }
    return undefined;
  } catch { return undefined; }
}
function dirtyPaths(tree: string): string[] {
  const status = git(tree, ["status", "--porcelain", "--untracked-files=all"]);
  return status ? status.split(/\r?\n/).map((line) => line.length >= 3 ? line.slice(3) : line) : [];
}
/**
 * Remove the cleaned worker's code-lookup home. Returns a reason when it could not be removed,
 * so the caller can refuse to report a cleanup that left the home behind. The reason carries the
 * manual fix: the row stays open, and an open name is exempt from the sweep, so nothing else will
 * ever retry this home.
 */
function dropLookupHome(db: DatabaseSync, name: string): string | undefined {
  const base = lookupBase(db);
  if (base === undefined) return undefined;
  const home = lookupHome(base, name) ?? path.join(base, LOOKUP_DIR, name);
  try {
    removeLookupHome(base, name);
    return undefined;
  } catch (err) {
    return `lookup home ${home}: ${message(err)} (the row stays open and the sweep skips open names:`
      + ` fix by hand with \`chmod -R u+w ${home} && rm -rf ${home}\`, then retry)`;
  }
}
/** Reclaim homes of workers that are no longer open; never one that is open. */
function reclaimLookupHomes(db: DatabaseSync, nowMs: number): void {
  for (const err of sweepLookupHomes(db, nowMs).errors) console.error(`lookup sweep: ${err}`);
}
function endAgent(db: DatabaseSync, name: string, nowMs: number): void {
  db.prepare("UPDATE agent SET ended_ms = ? WHERE name = ? AND ended_ms IS NULL").run(nowMs, name);
}
type Capture = Pick<CleanupRunDeps, "openSpawned" | "closeRun">;
async function capture(deps: Capture, db: DatabaseSync, live: HerdrClient, name: string, nowMs: number) {
  try { return await deps.openSpawned(db, live, name, nowMs); } catch { return undefined; }
}
async function worker(db: DatabaseSync, panes: GridPaneOps, live: HerdrClient | undefined,
  scope: GridScope, target: Target, nowMs: number, deps?: Capture): Promise<void> {
  const { repo, name, worktree } = target;
  const repoOk = isDir(repo);
  let registered = false, hasBranch = false;
  if (repoOk) {
    registered = git(repo, ["worktree", "list", "--porcelain"]).split(/\r?\n/)
      .some((line) => line.startsWith("worktree ") && canon(line.slice(9)) === canon(worktree));
    try { git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/quaqua/${name}`]); hasBranch = true; } catch { /* absent */ }
  }
  if (!isDir(worktree) && !registered && !hasBranch) {
    // A dead orphan leaves no worktree and no branch; the spawn record is the only proof left that
    // this repo is the one it came from.
    const evidence = repoOf(db, name) ?? recordedRepo(target.runsDir, name);
    if (evidence === undefined || canon(evidence) !== canon(repo)) {
      throw new OpsError("wrong_repo", `nothing to remove in ${repo}: no worktree ${worktree} and no branch quaqua/${name} (wrong repo?)`);
    }
  }
  // With no agent row the repo came from the spawn record, which only picks a repo; the branch spawn
  // checked out is the one fact on disk that says a worktree belongs to this worker. Without it the
  // tree is refused, not guessed at, so a hand-edited record cannot remove someone else's worktree.
  if (repoOf(db, name) === undefined && repoOk && isDir(worktree)
    && branchOf(repo, worktree) !== `refs/heads/quaqua/${name}`) {
    throw new OpsError("wrong_repo",
      `worktree ${worktree} is not on branch quaqua/${name}: it is not this worker's (refusing to remove it)`);
  }
  const dirty = repoOk && isDir(worktree) ? dirtyPaths(worktree) : [];
  if (dirty.length && !target.allowDirty) throw dirtyError(dirty);
  const spend = live && deps ? await capture(deps, db, live, name, nowMs) : undefined;
  const release = await releasePane(db, panes, live, scope, name, false);
  if (repoOk && isDir(worktree)) {
    if (dirty.length) fs.rmSync(worktree, { recursive: true });
    else git(repo, ["worktree", "remove", worktree]);
  }
  if (repoOk) git(repo, ["worktree", "prune"]);
  removeSidecars(target.runsDir, name);
  // The pane is checked before the home goes: an unverified release means a process may still be
  // running in that home, and a home taken out from under a live Serena is worse than one left
  // behind for the next sweep.
  const remains = await paneRemains(panes, release);
  const strayHome = remains.length ? undefined : dropLookupHome(db, name);
  if (fs.existsSync(worktree)) remains.push(`worktree ${worktree}`);
  if (strayHome !== undefined) remains.push(strayHome);
  if (remains.length) throw remainsError(remains);
  dropSpawnRecord(target.runsDir, name);
  if (spend != null) await deps!.closeRun(db, spend, "cleaned_up", nowMs);
  endAgent(db, name, nowMs);
}
async function checked<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (err) {
    if (err instanceof OpsError) throw err;
    throw new OpsError("other", message(err));
  }
}
export function cleanupWorker(db: DatabaseSync, panes: GridPaneOps, scope: GridScope, target: Target, nowMs: number): Promise<void> {
  return checked(() => worker(db, panes, undefined, scope, target, nowMs));
}
export function cleanupWorkerLive(db: DatabaseSync, panes: GridPaneOps, live: HerdrClient, scope: GridScope,
  target: Target, nowMs: number, deps: Capture): Promise<void> {
  return checked(() => worker(db, panes, live, scope, target, nowMs, deps));
}

export function stopWorker(db: DatabaseSync, herdr: HerdrClient, name: string, deps: Pick<CleanupRunDeps, "stopKeys">): Promise<void> {
  return checked(async () => {
    const row = db.prepare("SELECT id FROM agent WHERE name = ? AND ended_ms IS NULL").get(name);
    if (!row) throw noAgent(name);
    const harness = liveHarness(db, Number(row.id));
    if (!harness) throw new OpsError("other", `cannot resolve the harness of '${name}'`);
    const keys = deps.stopKeys(harness);
    if (!keys?.length || keys.some((key) => key.includes("ctrl+c"))) {
      throw new OpsError("unverified", `no verified stop sequence for harness '${harness.name}'; nothing sent`);
    }
    const state = await herdr.agentGet(name).catch(() => undefined);
    if (state?.ok) {
      let idle = false;
      try {
        const result = JSON.parse(state.body)?.result;
        const agent = result?.agent ?? result;
        idle = (agent?.agent_status ?? agent?.status) === "idle";
      } catch { /* malformed reply */ }
      if (idle) return;
    }
    if (!(await herdr.agentSendKeys(name, keys).catch(() => undefined))?.ok
      || !(await herdr.agentWait(name, ["idle"], 5000).catch(() => undefined))?.ok) throw notStopped(name);
  });
}

function leadWorktrees(repo: string, name: string): string[] {
  const trees: string[] = [];
  if (isDir(repo)) {
    const branch = `branch refs/heads/quaqua/${name}`;
    for (const block of git(repo, ["worktree", "list", "--porcelain"]).split("\n\n")) {
      const lines = block.split(/\r?\n/);
      const tree = lines.find((line) => line.startsWith("worktree "))?.slice(9);
      if (tree && lines.includes(branch) && canon(tree) !== canon(repo)) trees.push(tree);
    }
  }
  const conventional = worktreeOf(repo, name);
  if (isDir(conventional) && !trees.some((tree) => canon(tree) === canon(conventional))) trees.push(conventional);
  return trees;
}
/**
 * Worktrees a Lead name still owns, for the orphan probe below only: there a repo that is not a git
 * checkout yields none instead of failing a cleanup with nothing to do. Names the agent table lists
 * still call `leadWorktrees` directly, so a git failure on their repo is still reported.
 */
function tracedWorktrees(repo: string, name: string): string[] {
  try { return leadWorktrees(repo, name); } catch { return []; }
}
/**
 * The Leads to clean: the ones the agent table names, plus the conventional `<slug>-lead` when it left a
 * worktree behind with no row, so a Lead orphan is not invisible to cleanup.
 */
function leadNames(db: DatabaseSync, projectId: number, repo: string | undefined, slug: string): { name: string }[] {
  const listed = db.prepare("SELECT DISTINCT name FROM agent WHERE project_id = ? AND role = 'lead'").all(projectId)
    .map(({ name }) => ({ name: String(name) }));
  const conventional = `${slug}-lead`;
  // A project whose repo is gone enumerates nothing, as it did before orphans were traced at all.
  if (repo === undefined || !isDir(repo) || listed.some(({ name }) => name === conventional)) return listed;
  if (!tracedWorktrees(repo, conventional).length) return listed;
  // endAgent ends rows by name alone, so an open row of this name is a live Lead that may belong to
  // another project: refuse rather than remove its worktree and end its row.
  if (db.prepare("SELECT 1 FROM agent WHERE name = ? AND ended_ms IS NULL LIMIT 1").get(conventional)) {
    throw new OpsError("other", `lead '${conventional}' is open outside project '${slug}': stop and clean it there`);
  }
  return [...listed, { name: conventional }];
}
async function lead(db: DatabaseSync, panes: GridPaneOps, live: HerdrClient | undefined, scope: GridScope,
  project: string, nowMs: number): Promise<void> {
  const row = db.prepare("SELECT id, repo_path FROM project WHERE slug = ?").get(project);
  if (!row) throw new OpsError("no_project", `no project '${project}'`);
  const id = Number(row.id), repo = typeof row.repo_path === "string" ? row.repo_path : undefined;
  const peers = db.prepare("SELECT name FROM agent WHERE project_id = ? AND role = 'peer' AND ended_ms IS NULL").all(id);
  if (peers.length) throw new OpsError("peers_open", `open peers: ${peers.map((p) => p.name).join(", ")}`);
  const leads = leadNames(db, id, repo, project);
  const withTrees = leads.map(({ name }) => {
    const trees = repo === undefined ? [] : leadWorktrees(repo, name);
    if (repo !== undefined && isDir(repo)) for (const tree of trees.filter(isDir)) {
      const dirty = dirtyPaths(tree);
      if (dirty.length) throw dirtyError(dirty);
    }
    return { name, trees };
  });
  for (const { name, trees } of withTrees) {
    const remains = await paneRemains(panes, await releasePane(db, panes, live, scope, name, true));
    if (repo !== undefined && isDir(repo)) {
      for (const tree of trees.filter(isDir)) git(repo, ["worktree", "remove", tree]);
      git(repo, ["worktree", "prune"]);
    }
    remains.push(...trees.filter(fs.existsSync).map((tree) => `worktree ${tree}`));
    if (remains.length) throw remainsError(remains);
    endAgent(db, name, nowMs);
  }
}
export function cleanupLead(db: DatabaseSync, panes: GridPaneOps, scope: GridScope, project: string, nowMs: number): Promise<void> {
  return checked(() => lead(db, panes, undefined, scope, project, nowMs));
}
export function cleanupLeadLive(db: DatabaseSync, panes: GridPaneOps, live: HerdrClient, scope: GridScope,
  project: string, nowMs: number): Promise<void> {
  return checked(() => lead(db, panes, live, scope, project, nowMs));
}
export function cleanupOrphanLive(db: DatabaseSync, panes: GridPaneOps, live: HerdrClient, scope: GridScope,
  runs: string, name: string, nowMs: number, deps: Capture): Promise<void> {
  return checked(async () => {
    if (!db.prepare("SELECT 1 FROM agent WHERE name = ? LIMIT 1").get(name)) throw noAgent(name);
    const spend = await capture(deps, db, live, name, nowMs);
    const release = await releasePane(db, panes, live, scope, name, false);
    if (!release.closed && !release.unverified) throw noAgent(name);
    removeSidecars(runs, name);
    // Same order as worker(): the home is only dropped once the pane is confirmed gone.
    const remains = await paneRemains(panes, release);
    const strayHome = remains.length ? undefined : dropLookupHome(db, name);
    if (strayHome !== undefined) remains.push(strayHome);
    if (remains.length) throw remainsError(remains);
    dropSpawnRecord(runs, name);
    if (spend != null) await deps.closeRun(db, spend, "cleaned_up", nowMs);
    endAgent(db, name, nowMs);
  });
}

export async function workerCleanupVerb(db: DatabaseSync, panes: GridPaneOps, herdr: HerdrClient, scope: GridScope,
  runs: string, name: string, allowDirty: boolean, deps: Capture, nowMs = Date.now()): Promise<JsonValue> {
  try {
    const repo = targetRepo(db, runs, name);
    if (repo === undefined) {
      await cleanupOrphanLive(db, panes, herdr, scope, runs, name, nowMs, deps);
      reclaimLookupHomes(db, nowMs);
      return { cleaned: name, journal: null, raw: null, journal_skipped: "no project repo" };
    }
    await cleanupWorkerLive(db, panes, herdr, scope, {
      repo, name, runsDir: runs, allowDirty, worktree: worktreeOf(repo, name),
    }, nowMs, deps);
    reclaimLookupHomes(db, nowMs);
    let sha;
    try { sha = git(repo, ["rev-parse", "--short", `quaqua/${name}`]); } catch { sha = "-"; }
    const result = journalCleanup(runs, repo, name, sha, today());
    return { cleaned: name, journal: result.line ?? null, raw: result.raw ?? null, journal_skipped: result.skipped ?? null };
  } catch (err) {
    if (err instanceof OpsError && err.kind === "no_agent") throw new RpcError("no_project", `'${name}' has no project repo`);
    throw new RpcError("failed", message(err));
  }
}

export function register<Ops extends GridPaneOps, Scope extends GridScope>(
  daemon: Pick<DaemonHost, "registerVerb">, grid: GridCleanupDeps<Ops, Scope>, deps: CleanupRunDeps,
): void {
  daemon.registerVerb("worker.stop", async (ctx, req) => {
    const name = strArg(req.args, "name");
    try { await stopWorker(ctx.db, ctx.herdr, name, deps); }
    catch (err) { throw new RpcError("not_stopped", message(err)); }
    return { stopped: name };
  });
  daemon.registerVerb("worker.cleanup", (ctx, req) => {
    const allowDirty = req.args && typeof req.args === "object" && !Array.isArray(req.args) && req.args.allow_dirty === true;
    return workerCleanupVerb(ctx.db, new grid.HerdrPanes(ctx.herdr), ctx.herdr, grid.scopeFromRunsDir(ctx.runsDir),
      ctx.runsDir, strArg(req.args, "name"), allowDirty === true, deps);
  });
  daemon.registerVerb("lead.cleanup", async (ctx, req) => {
    const project = strArg(req.args, "project");
    try { await cleanupLeadLive(ctx.db, new grid.HerdrPanes(ctx.herdr), ctx.herdr, grid.scopeFromRunsDir(ctx.runsDir), project, Date.now()); }
    catch (err) { throw new RpcError("refused", message(err)); }
    return { cleaned: project };
  });
  daemon.registerVerb("grid.reconcile", async (ctx) => {
    try {
      const ops = await grid.reconcile(new grid.HerdrPanes(ctx.herdr), ctx.db, grid.scopeFromRunsDir(ctx.runsDir));
      return { closed: ops.length };
    } catch (err) { throw new RpcError("failed", message(err)); }
  });
  daemon.registerVerb("grid.acquire", async (ctx, req) => {
    const repo = strArg(req.args, "repo");
    try {
      return { pane: await grid.acquire(new grid.HerdrPanes(ctx.herdr), repo, grid.scopeFromRunsDir(ctx.runsDir), ctx.runsDir) };
    } catch (err) { throw new RpcError("failed", message(err)); }
  });
}
