import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { checkSpawn, refuse, resolve, type Actor, type Role } from "../../governance/authority/policy.js";
import { checkWorkerCap } from "../../governance/authority/protocol.js";
import { callerClaim, CliError, type CliEnv, type CommandRun } from "../../cli/index.js";
import { kind as configKind, orchestratorCap, PROJECT_CAP_KEY, purposeKind, resolveSpawn, setting, workerCap, type WorkerCap } from "../../governance/config/index.js";
import { DB_FILE, openDb } from "../../core/db/index.js";
import { CliHerdr, promptLanded, type HerdrClient, type Reply } from "../herdr/index.js";
import { HerdrPeers, ownUid } from "../../governance/identity/peer.js";
import { today } from "../../governance/memory/journal.js";
import { RpcError } from "../../core/rpc/index.js";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import type { SpawnCommandDeps } from "./deps.js";
import { spawn, spawnRooted } from "./spawn.js";

export const WORKER_USAGE = "usage: worker spawn [--base <ref>] [--purpose <p>] [--review] [--solo <reason>] <name> [<kind>] <repo-path>";
export const LEAD_USAGE = "usage: lead spawn <slug> [--task <kickoff>]";
export interface Ctx {
  db: DatabaseSync; herdr: HerdrClient; deps: SpawnCommandDeps; runsDir: string;
  caller?: string | null; anchor?: string | null; nowMs: number;
}
export interface WorkerSpawned { name: string; kind: string; pane: string; worktree: string; branch: string }
export interface LeadSpawned { name: string; kind: string; pane: string; integBranch: string; kickoffSent: boolean; next?: string }
export interface Placed {
  name: string; kind: string; repo: string; branch: string; base: string; recordBase?: string;
  review: boolean; projectId: number | null; spawnerId: number | null; owner: string; slug: string;
}

const message = (err: unknown) => err instanceof Error ? err.message : String(err);
const fail = (msg: string): never => { throw new CliError(1, msg); };
function wrap<T>(fn: () => T, prefix = ""): T {
  try { return fn(); } catch (err) {
    if (err instanceof CliError) throw err;
    return fail(prefix + message(err));
  }
}
function git(dir: string, args: readonly string[]): string {
  const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) return fail(`git could not be run: ${message(result.error)}`);
  if (result.status !== 0) return fail(`git ${args.join(" ")}: ${result.stderr.trim()}`);
  return result.stdout.trim();
}
function gitOk(dir: string, args: readonly string[]): boolean {
  try { git(dir, args); return true; } catch { return false; }
}
const baseName = (p: string) => path.basename(p) || "repo";
const worktreeOf = (repo: string, name: string) => path.join(path.dirname(repo), ".wt", name);
function ensureWorktree(repo: string, wt: string, branch: string, base: string): void {
  if (fs.existsSync(wt) && gitOk(wt, ["rev-parse", "--git-dir"])) return;
  gitOk(repo, ["worktree", "prune"]);
  git(repo, gitOk(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])
    ? ["worktree", "add", wt, branch] : ["worktree", "add", "-b", branch, wt, base]);
}
function blockPush(repo: string, worktree: string): void {
  if (!gitOk(repo, ["remote", "get-url", "origin"])) return;
  gitOk(repo, ["config", "extensions.worktreeConfig", "true"]);
  gitOk(worktree, ["config", "--worktree", "remote.origin.pushurl", "no_push"]);
}
function field(reply: Reply, obj: "agent" | "pane"): string | undefined {
  try {
    const result = JSON.parse(reply.body)?.result;
    const pane = (result?.[obj] ?? result)?.pane_id;
    return typeof pane === "string" ? pane : undefined;
  } catch { return undefined; }
}
export async function existingPane(herdr: HerdrClient, name: string): Promise<string | undefined> {
  const reply = await herdr.agentGet(name).catch(() => undefined);
  return reply?.ok ? field(reply, "agent") : undefined;
}
async function newPane(ctx: Ctx, cwd: string): Promise<string> {
  if (ctx.anchor == null) return fail("no anchor pane to split: run inside herdr (HERDR_PANE_ID)");
  const reply = await ctx.herdr.paneSplitIn(ctx.anchor, "right", cwd)
    .catch((err: unknown) => fail(`herdr could not split a pane: ${message(err)}`));
  if (!reply.ok) return fail(`herdr refused the split: ${reply.errorCode() ?? reply.body}`);
  return field(reply, "pane") ?? fail("herdr split reply has no pane id");
}
/** A pane this spawn landed on: `created` says whether the split that made it was this spawn's. */
interface PreparedPane { pane: string; created: boolean }
/**
 * Closes a pane this spawn opened, and says so when the close itself fails. The fork's own error
 * is what the operator needs to read, so a pane that outlived it is a footnote on that error.
 */
async function closeFreshPane(herdr: HerdrClient, pane: string): Promise<string> {
  try {
    const reply = await herdr.paneClose(pane);
    return reply.ok ? "" : ` (pane ${pane} was left open: ${reply.errorCode() ?? reply.body})`;
  } catch (err) {
    return ` (pane ${pane} was left open: ${message(err)})`;
  }
}
async function preparePane(ctx: Ctx, name: string, cwd: string, tokens: readonly (readonly [string, string])[], display?: string): Promise<PreparedPane> {
  const farm = ctx.deps.farmId(ctx.runsDir);
  const existing = await existingPane(ctx.herdr, name);
  const pane = existing ?? await newPane(ctx, cwd);
  const created = existing === undefined;
  const all = farm != null ? [...tokens, ["grid_farm", farm] as const] : tokens;
  let now = pane;   // after any move: the id this spawn now owns
  // A move that lands can renumber the pane before a later read or move throws, so each landed
  // move updates the id the rollback will close. Other panes move through the same callback; only
  // a move of the id this spawn holds follows it.
  const track = (old: string, moved: string): void => { if (old === now) now = moved; };
  try {
    const reply = await ctx.herdr.paneReportMetadata(pane, "quaqua", all, display)
      .catch((err: unknown) => { throw new Error(`herdr could not tag the pane: ${message(err)}`); });
    if (!reply.ok) throw new Error(`herdr refused the pane tokens: ${reply.errorCode() ?? reply.body}`);
    const placed = await ctx.deps.arrangePane(ctx.herdr, ctx.db, farm, pane, created, track)
      .catch((err: unknown) => { throw new Error(`herdr could not place the pane: ${message(err)}`); });
    // Replaying the reported moves applies the same rule when a caller answers without the callback.
    now = placed.moved.reduce((id, [old, moved]) => (old === id ? moved : id), now);
    if (placed.unplaced.includes(now)) throw new Error(`herdr could not place pane ${now} in its grid tab (the move changed nothing)`);
  } catch (err) {
    // A pane this spawn split is this spawn's to take back, whatever failed before the start; a
    // reused one belongs to the agent already in it. `now` follows every move that landed, so a
    // placement that threw after a move still closes the id the pane holds, and reports if not.
    fail(`${message(err)}${created ? await closeFreshPane(ctx.herdr, now) : ""}`);
  }
  return { pane: now, created };
}
/**
 * Starts the agent on a prepared pane, and takes the pane back when this spawn split it and the
 * start then failed: herdr can refuse (`agent_pane_busy`, `timeout`, `agent_name_taken`) or the
 * call can throw, and either way a pane nothing ever started in would stay open for good.
 */
async function startInPane<T>(ctx: Ctx, prepared: PreparedPane, start: () => Promise<T>): Promise<T> {
  try {
    return await start();
  } catch (err) {
    return fail(message(err) + (prepared.created ? await closeFreshPane(ctx.herdr, prepared.pane) : ""));
  }
}

const openAgent = (db: DatabaseSync, name: string) => wrap(() => db.prepare(
  "SELECT id FROM agent WHERE name = ? AND ended_ms IS NULL").get(name)?.id, "database: ");
function checkAuthority(ctx: Ctx, role: Role, project: number | null): Actor | undefined {
  if (ctx.caller == null) return;
  const caller = ctx.caller;
  const result = wrap(() => checkSpawn(ctx.db, caller, role, project));
  if (result.kind === "refused") return fail(`refused: ${result.refusal.reason}`);
  return wrap(() => resolve(ctx.db, caller));
}
/** Patterns Pi's confirm-guard lets through without a dialog ("all", a comma list, or "" to leave the variable alone). */
export const CONFIRM_GUARD_KEY = "limits.pi_confirm_guard_allow";
function safeSetting(db: DatabaseSync, key: string) {
  try { return setting(db, key); } catch { return undefined; }
}
const uint = (value: unknown) => typeof value === "number" && value >= 0 && Number.isSafeInteger(value) ? value : undefined;

export function checkReviewModel(ctx: Pick<Ctx, "db" | "deps">, base: string | undefined, reviewer: string): void {
  if (!base?.startsWith("quaqua/")) return;
  const builder = wrap(() => ctx.db.prepare(
    "SELECT kind FROM agent WHERE name = ? AND kind IS NOT NULL ORDER BY id DESC LIMIT 1").get(base.slice(7))?.kind, "database: ");
  if (typeof builder === "string") wrap(() => ctx.deps.checkReviewPair(ctx.db, builder, reviewer));
}
function projectFor(db: DatabaseSync, repo: string, leadProject: number | undefined, nowMs: number): { id: number; slug: string } {
  const found = (leadProject === undefined ? undefined : db.prepare("SELECT id, slug FROM project WHERE id = ?").get(leadProject))
    ?? db.prepare("SELECT id, slug FROM project WHERE repo_path = ?").get(repo);
  if (found) return { id: found.id as number, slug: found.slug as string };
  const base = baseName(repo).toLowerCase().replace(/[^a-z0-9]/gu, "-");
  for (let n = 1; n <= 1000; n++) {
    const slug = n === 1 ? base : `${base}-${n}`;
    const old = db.prepare("SELECT id, repo_path FROM project WHERE slug = ?").get(slug);
    if (old?.repo_path === repo) return { id: old.id as number, slug };
    if (old) continue;
    return { id: Number(db.prepare("INSERT INTO project (slug, repo_path, created_ms) VALUES (?, ?, ?)")
      .run(slug, repo, nowMs).lastInsertRowid), slug };
  }
  return fail(`no free project slug for '${base}'`);
}
function checkCap(db: DatabaseSync, caller: Actor | undefined, owner: string, kind: string): void {
  const { max, key } = wrap(() => orchestratorCap(db, caller?.role), "config: ");
  const weights = safeSetting(db, "limits.weights");
  const weight = (k: string) => weights && typeof weights === "object" && !Array.isArray(weights)
    ? uint(weights[k]) ?? uint(weights.default) ?? 1 : 1;
  const used = wrap(() => db.prepare("SELECT kind FROM agent WHERE role = 'peer' AND ended_ms IS NULL AND spawner_id IS ?")
    .all(caller?.id ?? null), "database: ").reduce((sum, row) => sum + weight(typeof row.kind === "string" ? row.kind : ""), 0);
  const need = weight(kind);
  if (used + need > max) fail(`worker cap exceeded: ${owner} holds ${used} worker slots, this spawn needs ${need} (limit ${max}, ${key})`);
}
/** Repos that still carry the retired WORKSPACE_PROTOCOL.md: never read, and never a silent lowering. */
const staleProtocolWarned = new Set<string>();
export const STALE_PROTOCOL_FILE = "WORKSPACE_PROTOCOL.md";
function staleProtocolPath(repo: string): string {
  return path.join(repo, STALE_PROTOCOL_FILE);
}
function hasStaleProtocol(repo: string): boolean {
  try { return fs.existsSync(staleProtocolPath(repo)); } catch { return false; }
}
/**
 * A project with no cap row of its own whose repo still carries WORKSPACE_PROTOCOL.md would fall from
 * the file's worker_cap to `limits.max_workers_per_project`, so it refuses instead and names the row
 * to set. With a row in place the file is only noise: warn once per process.
 */
function checkStaleProtocol(db: DatabaseSync, owner: string, repo: string, slug: string, cap: WorkerCap): void {
  if (!hasStaleProtocol(repo)) return;
  const key = PROJECT_CAP_KEY(slug);
  if (cap.source === "inherited") {
    const reason = `${staleProtocolPath(repo)} still sets a worker cap and ${key} is not in the config database: `
      + `run \`quaqua config set ${key} <n>\` with its worker_cap, then delete the file`;
    refuse(db, owner, "spawn", "peer", reason);
    fail(`refused: ${reason}`);
  }
  if (staleProtocolWarned.has(repo)) return;
  staleProtocolWarned.add(repo);
  console.error(`warning: ${staleProtocolPath(repo)} is no longer read: this project's cap is ${cap.cap} from ${cap.key}; delete the file`);
}
/** A row in the shape this branch first shipped still counts; say how to move it to the current key. */
function checkLegacyCap(slug: string, cap: WorkerCap): void {
  if (cap.source !== "legacy") return;
  console.error(`warning: ${cap.key} is the retired project-cap key; run \`quaqua config set ${PROJECT_CAP_KEY(slug)} ${cap.requested}\``);
}
function dayNumber(file: string): number | undefined {
  const match = /^(\d+)-(\d+)-(\d+)\.md$/.exec(file);
  if (!match) return;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return Number.isFinite(+date) ? Math.floor(+date / 86400000) : undefined;
}
function memoryDays(root: string, slug: string): number {
  const dir = path.join(root, "memory");
  let files: string[];
  try { files = fs.readdirSync(dir); } catch { return 0; }
  const days = new Set<number>();
  for (const file of files) {
    const day = dayNumber(file);
    if (day === undefined) continue;
    try {
      if (fs.readFileSync(path.join(dir, file), "utf8").split(/\r?\n/).some((l) => l.trimStart().startsWith(`- [${slug}]`))) {
        days.add(day);
      }
    } catch { /* ignore unreadable memory */ }
  }
  let best = 0, run = 0, prev: number | undefined;
  for (const day of [...days].sort((a, b) => a - b)) {
    run = prev === day - 1 ? run + 1 : 1;
    best = Math.max(best, run);
    prev = day;
  }
  return best;
}
function leadGate(ctx: Ctx, pid: number, slug: string, solo?: string): void {
  const live = wrap(() => {
    if (ctx.db.prepare("SELECT 1 FROM agent WHERE project_id = ? AND role = 'lead' AND ended_ms IS NULL").get(pid)) return undefined;
    const kinds = safeSetting(ctx.db, "strategy.build_kinds");
    if (!Array.isArray(kinds) || !kinds.every((k) => typeof k === "string")) return 0;
    const count = ctx.db.prepare("SELECT COUNT(*) AS n FROM agent WHERE project_id = ? AND role = 'peer' AND ended_ms IS NULL AND kind = ?");
    return kinds.reduce((n, k) => n + Number(count.get(pid, k)?.n), 0);
  }, "database: ");
  if (live === undefined) return;
  const root = path.dirname(ctx.runsDir);
  const signals: string[] = [];
  if (live >= 2) signals.push(`${live} live build workers (this is the next)`);
  try {
    const entry = fs.readFileSync(path.join(root, "docs/plans/active", `${slug}.md`), "utf8").split(/\r?\n/)
      .map((line) => line.trim()).find((line) => line.startsWith("phases_left:"))?.slice(12).trim();
    const phases = entry && /^\+?[0-9]+$/.test(entry) ? Number(entry) : 0;
    if (phases > 1 && phases <= 0xffff_ffff) signals.push(`${phases} phases left in the active plan`);
  } catch { /* plan is optional */ }
  const days = memoryDays(root, slug);
  if (days > 1) signals.push(`${days} consecutive days of project memory`);
  if (signals.length === 1) console.error(`warning: project '${slug}' is growing: ${signals[0]}`);
  else if (signals.length > 1) {
    if (solo === undefined) fail(`project '${slug}' needs a Lead:\n  - ${signals.join("\n  - ")}\nrun \`quaqua lead spawn ${slug}\`, or pass --solo "<reason>" to go on without one`);
    console.error(`solo override (${slug}): ${solo}`);
    wrap(() => {
      const dir = path.join(root, "memory");
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, `${today()}.md`), `- [${slug}] solo override: ${solo}\n`);
    }, "cannot record the solo override in memory/: ");
  }
}

export async function runWorker(ctx: Ctx, args: readonly string[]): Promise<WorkerSpawned> {
  let base: string | undefined, purpose: string | undefined, solo: string | undefined, review = false;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const f = args[i]!;
    if (f === "--review") review = true;
    else if (f === "--base" || f === "--purpose" || f === "--solo") {
      const val = args[++i] ?? fail(`${f} needs a value\n${WORKER_USAGE}`);
      if (f === "--base") base = val; else if (f === "--purpose") purpose = val; else solo = val;
    } else if (f.startsWith("--")) fail(`unknown flag ${f}\n${WORKER_USAGE}`);
    else pos.push(f);
  }
  if (solo !== undefined && [...solo.trim()].length < 10) fail(`--solo needs a reason of at least 10 characters (got '${solo.trim()}')`);
  const fromPurpose = purpose === undefined ? undefined :
    wrap(() => purposeKind(ctx.db, purpose), "config: ") ?? fail(`unknown purpose '${purpose}'`);
  if (pos.length === 1 && fromPurpose === undefined) return fail(`missing <kind> and <repo-path>\n${WORKER_USAGE}`);
  if (pos.length === 2 && fromPurpose === undefined) return fail(`missing <repo-path>\n${WORKER_USAGE}`);
  if (pos.length !== 3 && !(pos.length === 2 && fromPurpose !== undefined)) return fail(WORKER_USAGE);
  const name = pos[0]!, kind = pos.length === 3 ? pos[1]! : fromPurpose!, repoArg = pos.at(-1)!;
  if (fromPurpose !== undefined && fromPurpose !== kind) fail(`--purpose ${purpose} resolves to kind '${fromPurpose}', not '${kind}'`);
  if (!name.startsWith(`${kind}-`) || name.length === kind.length + 1) fail(`name '${name}' must be <kind>-<task> (kind '${kind}')`);
  if (!/^[a-z0-9-]{1,20}$/.test(name) || name.endsWith("-lead")) fail(`name '${name}' must be ascii [a-z0-9-], at most 20 characters, not ending in -lead`);
  const k = wrap(() => configKind(ctx.db, kind), "config: ") ?? fail(`unknown kind '${kind}'`);
  if (k.spawn_approval) fail(`kind '${kind}' needs approval (spawn = approve); --approve-kind is not supported here`);
  if (review && !k.can_review) fail(`--review needs a kind with can_review = true ('${kind}' has none)`);
  if (review) checkReviewModel(ctx, base, kind);
  const repo = wrap(() => fs.realpathSync(repoArg), `repo path '${repoArg}': `);
  if (!gitOk(repo, ["rev-parse", "--git-dir"])) fail(`'${repo}' is not a git repository`);
  if (base !== undefined && !gitOk(repo, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`])) fail(`--base '${base}' is not a known commit-ish`);
  const caller = checkAuthority(ctx, "peer", null);
  const { id, slug } = wrap(() => projectFor(ctx.db, repo, caller?.role === "lead" ? caller.projectId ?? undefined : undefined, ctx.nowMs), "database: ");
  const owner = caller?.name ?? "cos";
  if (openAgent(ctx.db, name) === undefined) {
    checkCap(ctx.db, caller, owner, kind);
    const cap = wrap(() => workerCap(ctx.db, slug), "config: ");
    checkLegacyCap(slug, cap);
    checkStaleProtocol(ctx.db, owner, repo, slug, cap);
    if (cap.cap !== cap.requested) {
      console.error(`warning: ${cap.key} is ${cap.requested}, above ${cap.ceiling.key} ${cap.ceiling.value}; ${name} is held to ${cap.cap}`);
    }
    const decision = wrap(() => checkWorkerCap(ctx.db, owner, id, cap));
    if (decision.kind === "refused") fail(`refused: ${decision.refusal.reason}`);
    if (!caller) leadGate(ctx, id, slug, solo);
  }
  return spawnPlaced(ctx, { name, kind, repo, branch: `quaqua/${name}`, base: base ?? "HEAD",
    recordBase: base, review, projectId: id, spawnerId: caller?.id ?? null, owner, slug });
}

export async function spawnPlaced(ctx: Ctx, p: Placed): Promise<WorkerSpawned> {
  const { name, repo, branch, kind } = p;
  const worktree = worktreeOf(repo, name);
  ensureWorktree(repo, worktree, branch, p.base);
  blockPush(repo, worktree);
  const target = wrap(() => resolveSpawn(ctx.db, kind));
  const allow = safeSetting(ctx.db, CONFIRM_GUARD_KEY);
  try { await ctx.deps.installHook(target.harness.name, worktree, path.dirname(ctx.runsDir), typeof allow === "string" ? allow : "all"); }
  catch (err) { fail(`cannot install the fence hook: ${message(err)}`); }
  wrap(() => fs.mkdirSync(ctx.runsDir, { recursive: true }));
  const side = (ext: string, data: string) => wrap(() => fs.writeFileSync(path.join(ctx.runsDir, `${name}.${ext}`), data),
    `cannot record ${name}.${ext}: `);
  side("repo", repo + "\n");
  if (p.recordBase !== undefined) side("base", p.recordBase + "\n");
  if (p.review) side("review", "1\n");
  const prepared = await preparePane(ctx, name, worktree, [
    ["grid_role", "worker"], ["grid_group", baseName(repo)], ["grid_owner", p.owner],
    ["grid_tab", `${p.slug}-workers`], ["grid_ready", "1"],
  ]);
  const { pane } = prepared;
  await startInPane(ctx, prepared, () => spawnRooted(ctx.db, ctx.herdr, ctx.deps, { name, kind, role: "peer", pane,
    projectId: p.projectId, spawnerId: p.spawnerId }, ctx.nowMs, worktree));
  return { name, kind, pane, worktree, branch };
}

export async function runLead(ctx: Ctx, args: readonly string[]): Promise<LeadSpawned> {
  let slug: string | undefined, task: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--task") task = args[++i] ?? fail(`--task needs a value\n${LEAD_USAGE}`);
    else if (arg.startsWith("--")) fail(`unknown flag ${arg}\n${LEAD_USAGE}`);
    else if (slug === undefined) slug = arg;
    else fail(LEAD_USAGE);
  }
  if (slug === undefined) return fail(LEAD_USAGE);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) fail(`slug '${slug}' must be ascii [a-z0-9-]`);
  const name = `${slug}-lead`;
  if (name.length > 32) fail(`lead name '${name}' is longer than 32 characters`);
  const row = wrap(() => ctx.db.prepare("SELECT id, repo_path FROM project WHERE slug = ?").get(slug!), "database: ")
    ?? fail(`unknown project '${slug}'`);
  if (openAgent(ctx.db, name) !== undefined) fail(`lead '${name}' already exists`);
  const repoPath = typeof row.repo_path === "string" ? row.repo_path : fail(`project '${slug}' has no repo path`);
  const repo = wrap(() => fs.realpathSync(repoPath), `repo path '${repoPath}': `);
  const value = safeSetting(ctx.db, "strategy.lead_kind");
  const kind = typeof value === "string" ? value : fail("strategy.lead_kind is not set in team.toml");
  const pid = Number(row.id), caller = checkAuthority(ctx, "lead", pid);
  const integBranch = `quaqua/${slug}-integ`;
  const wt = worktreeOf(repo, name);
  ensureWorktree(repo, wt, integBranch, "HEAD");
  wrap(() => ctx.db.prepare("UPDATE project SET integ_branch = ? WHERE id = ?").run(integBranch, pid), "database: ");
  const prepared = await preparePane(ctx, name, wt, [
    ["grid_role", "lead"], ["grid_group", slug], ["grid_owner", "cos"], ["grid_tab", name], ["grid_ready", "1"],
  ], name);
  const { pane } = prepared;
  await startInPane(ctx, prepared, () => spawn(ctx.db, ctx.herdr, ctx.deps, { name, kind, pane, role: "lead", projectId: pid,
    spawnerId: caller?.id ?? null }, ctx.nowMs));
  const readyEnv = process.env.QQ_LEAD_READY_MS ?? "";
  const ms = (/^\+?[0-9]+$/.test(readyEnv) && uint(Number(readyEnv))) || 300_000;
  if (!(await ctx.herdr.agentWait(name, ["idle", "done"], ms).catch(() => undefined))?.ok) {
    fail(`lead '${name}' was spawned but not ready within ${ms} ms; send its brief yourself: \`quaqua worker prompt ${name} "<brief>"\``);
  }
  const prompt = async (text: string) => {
    const { landing } = await promptLanded(ctx.herdr, name, text);
    if (landing.kind === "blocked") fail(`herdr refused the prompt to ${name}: agent_blocked`);
    if (landing.kind === "not_landed") fail(landing.cause);
  };
  await prompt(`You are the Lead of project ${slug} (repo ${repo}). Integrate on branch ${integBranch}. Plan the work, spawn peers with \`quaqua worker spawn\`, review and accept their reports, and report to the CoS with \`quaqua mail send --to cos\`.`);
  if (task !== undefined) await prompt(task);
  return { name, kind, pane, integBranch, kickoffSent: task !== undefined,
    next: task === undefined ? `NEXT: quaqua worker prompt ${name} "<kickoff>"` : undefined };
}

async function liveWith<T>(env: CliEnv, deps: SpawnCommandDeps, herdr: HerdrClient, pid: number,
  anchor: string | null | undefined, claim: string | null | undefined, run: (ctx: Ctx) => Promise<T>): Promise<T> {
  const db = wrap(() => openDb(path.join(env.runsDir, DB_FILE)), "database: ");
  try {
    const who = await new HerdrPeers(herdr, env.runsDir).resolve({ pid, uid: ownUid() }).catch((err: unknown) =>
      fail(err instanceof RpcError ? err.toJSON().message : message(err)));
    if (claim != null && claim !== who) fail(`QQ_AGENT claims '${claim}' but this pane runs '${who}'`);
    return await run({ db, herdr, deps, runsDir: env.runsDir, caller: who === "cos" ? null : who, anchor, nowMs: Date.now() });
  } finally { db.close(); }
}

export function workerSpawnAs(env: CliEnv, deps: SpawnCommandDeps, herdr: HerdrClient, pid: number,
  anchor: string | null | undefined, claim: string | null | undefined, args: readonly string[]): Promise<WorkerSpawned> {
  return liveWith(env, deps, herdr, pid, anchor, claim, (ctx) => runWorker(ctx, args));
}
export function workerSpawnWith(env: CliEnv, deps: SpawnCommandDeps, herdr: HerdrClient, pid: number,
  anchor: string | null | undefined, args: readonly string[]): Promise<WorkerSpawned> {
  return workerSpawnAs(env, deps, herdr, pid, anchor, null, args);
}
export function workerSpawnCli(deps: SpawnCommandDeps): CommandRun {
  return async (env, args) => JSON.stringify(await workerSpawnAs(env, deps, new CliHerdr(), process.pid,
    process.env.HERDR_PANE_ID || undefined, callerClaim(), args));
}
export function leadSpawnCli(deps: SpawnCommandDeps): CommandRun {
  return async (env, args) => {
    const s = await liveWith(env, deps, new CliHerdr(), process.pid, process.env.HERDR_PANE_ID || undefined,
      callerClaim(), (ctx) => runLead(ctx, args));
    const body = JSON.stringify({ name: s.name, kind: s.kind, pane: s.pane, integ_branch: s.integBranch, kickoff_sent: s.kickoffSent });
    return s.next === undefined ? body : `${body}\n${s.next}`;
  };
}
