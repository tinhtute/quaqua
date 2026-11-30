import { existsSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import { checkOrchestration, refuse, resolve, type Decision } from "../../governance/authority/policy.js";
import { CliError, rpcCall, type CliEnv, type Registry } from "../../cli/index.js";
import { resolveSpawn } from "../../governance/config/store.js";
import type { Daemon } from "../../daemon/index.js";
import { internalError, type FullDaemonCtx, type FullVerbHandler } from "../../daemon/types.js";
import { DB_FILE, openDb } from "../../core/db/index.js";
import { ActivityError, SqliteJournal, type Activity, type ActivityRequest, type ActivityResult, type EventRecord } from "../../core/engine/index.js";
import type { HerdrClient } from "../herdr/index.js";
import { BAD_REQUEST, RpcError, type JsonValue } from "../../core/rpc/index.js";
import { builderName, newPipelineState, PIPELINE_KIND, PipelineFlow, pipelineInput, type PipelineInput, type ReviewContract } from "./pipeline.js";
import { checkReviewPair } from "./review_pair.js";
import { promptWorker, readWorkerReport, stringField } from "./worker_flow.js";
import { errorMessage, journalInput, taskDriver } from "./workflow_driver.js";

export const PIPELINE_VERB = "pipeline";
type MaybeAsync<T> = T | Promise<T>;

export interface TaskGraph {
  unverifiedParents(db: DatabaseSync, taskId: number): number[];
  settle(db: DatabaseSync, taskId: number, outcome: string): void;
}

export interface PlacedWorker {
  name: string;
  kind: string;
  repo: string;
  branch: string;
  base: string;
  recordBase: string | null;
  review: boolean;
  projectId: number | null;
  spawnerId: number | null;
  owner: string;
  slug: string;
}

export interface MergeRequest {
  repo: string;
  integ: string;
  entries: { branch: string; sha?: string }[];
  check?: string;
}

export interface PipelineDeps {
  herdr: HerdrClient;
  runsDir: string;
  graph: TaskGraph;
  review: ReviewContract;
  watch(workflow: string, path: string): MaybeAsync<void>;
  existingPane(name: string): MaybeAsync<string | null>;
  spawnPlaced(db: DatabaseSync, anchor: string, worker: PlacedWorker): MaybeAsync<unknown>;
  resolveRef(repo: string, ref: string): MaybeAsync<string | undefined>;
  protectedInteg(repo: string, integ: string): MaybeAsync<boolean>;
  merge(request: MergeRequest): Promise<{ branch: string; head: string; merged_now: boolean }[]>;
}

function slugOf(db: DatabaseSync, projectId: number | null): string {
  if (projectId === null) return "pipeline";
  const row = db.prepare("SELECT slug FROM project WHERE id = ?").get(projectId);
  return typeof row?.slug === "string" ? row.slug : "pipeline";
}

export class PipelineEffects implements Activity {
  constructor(private readonly deps: PipelineDeps, private readonly input: PipelineInput) {}

  private async arm(path: string): Promise<ActivityResult> {
    if (existsSync(path)) {
      try { await rename(path, `${path}.stale-${Date.now()}`); } catch (error) {
        return { ReportFile: { ArmFailed: `stale report not moved: ${errorMessage(error)}` } };
      }
    }
    try {
      await this.deps.watch(`pipeline:${this.input.task}`, path);
      return { ReportFile: { Exists: true } };
    } catch (error) {
      return { ReportFile: { ArmFailed: errorMessage(error) } };
    }
  }

  private async tip(branch: string): Promise<string> {
    try { return await this.deps.resolveRef(this.input.repo, `refs/heads/${branch}`) ?? ""; } catch { return ""; }
  }

  private async spawnReviewer(name: string, kind: string): Promise<ActivityResult> {
    try {
      const db = openDb(join(this.deps.runsDir, DB_FILE));
      try {
        checkReviewPair(db, this.input.builder_kind, kind);
        const open = db.prepare("SELECT kind FROM agent WHERE name = ? AND ended_ms IS NULL").get(name);
        if (open?.kind !== kind) {
          const i = this.input;
          const anchor = await this.deps.existingPane(builderName(i)) || i.pane;
          if (!anchor) throw new Error("no pane to split the reviewer from");
          const candidate = await this.tip(i.branch);
          await this.deps.spawnPlaced(db, anchor, { name, kind, repo: i.repo,
            branch: `quaqua/${name}`, base: candidate || i.branch, recordBase: candidate || null,
            review: true, projectId: i.project_id, spawnerId: null, owner: "cos", slug: slugOf(db, i.project_id) });
        }
      } finally { db.close(); }
      return { Herdr: { Spawned: { name } } };
    } catch (error) {
      return { Herdr: { SpawnFailed: { name, cause: errorMessage(error) } } };
    }
  }

  async execute(request: ActivityRequest): Promise<ActivityResult> {
    if (request !== "Unknown") {
      if ("Herdr" in request && request.Herdr !== "Unknown") {
        if ("Prompt" in request.Herdr) {
          const { name, task } = request.Herdr.Prompt;
          return promptWorker(this.deps.herdr, name, task);
        }
        if ("Spawn" in request.Herdr) {
          const { name, kind } = request.Herdr.Spawn;
          return this.spawnReviewer(name, kind);
        }
      }
      if ("ReportFile" in request) {
        if ("Exists" in request.ReportFile) return this.arm(request.ReportFile.Exists.path);
        if ("Read" in request.ReportFile) return readWorkerReport(request.ReportFile.Read.path);
      }
      if ("Git" in request) {
        const { branch, integ, repo, check } = this.input;
        if (request.Git === "CurrentSha") {
          return { Git: { Sha: `${await this.tip(branch)} ${await this.tip(integ)}` } };
        }
        if (typeof request.Git === "object" && "Merge" in request.Git) {
          try {
            const entries = await this.deps.merge({ repo, integ, entries: [{ branch, sha: request.Git.Merge.branch }],
              ...(check !== null ? { check } : {}) });
            return { Git: { Merged: { sha: entries.at(-1)?.head ?? "" } } };
          } catch (error) {
            return { Git: { Sha: `${stringField(error, "code") ?? "merge_failed"}: ${errorMessage(error)}` } };
          }
        }
      }
    }
    throw new ActivityError("ExecutionFailed", `pipeline runs no ${JSON.stringify(request)}`);
  }
}

function readJournal<T>(runs: string, read: (journal: SqliteJournal) => T): T {
  const journal = SqliteJournal.open(join(runs, DB_FILE));
  try { return read(journal); } finally { journal.close(); }
}

function payload(event: EventRecord): unknown {
  try { return JSON.parse(event.payload_json); } catch { return null; }
}

function openPause(events: readonly EventRecord[], after = 0): string | null {
  const last = events.findLast((event) => {
    if (event.kind === "pause_for_approval" || event.kind === "approval_resolved") return true;
    if (event.kind !== "signal") return false;
    const data = payload(event);
    return stringField(data, "source") === PIPELINE_KIND && stringField(data, "name") === "resume";
  });
  if (!last || last.kind !== "pause_for_approval" || last.seq <= after) return null;
  return stringField(payload(last), "reason");
}

function escalation(events: readonly EventRecord[]): string | null {
  const reason = openPause(events);
  switch (reason?.split("the report ends in ")[1]?.trim()) {
    case "REOPEN_REQUEST": return "reopen_request";
    case "DEPENDENCY_REQUEST": return "dependency_request";
    case "BLOCKED":
    case "DISPUTED": return "reported_blocked";
    default: return null;
  }
}

function bad(message: string): RpcError { return new RpcError(BAD_REQUEST, message); }

function requireAllowed(decision: Decision): void {
  if (decision.kind === "refused") {
    const { caller, target, reason } = decision.refusal;
    throw new RpcError("refused", `${caller} -> ${target}: ${reason}`);
  }
}

function checkKinds(db: DatabaseSync, builder: string, reviewer: string): void {
  for (const [role, kind] of [["builder", builder], ["reviewer", reviewer]] as const) {
    try { resolveSpawn(db, kind); } catch (error) { throw bad(`${role} kind: ${errorMessage(error)}`); }
  }
  const row = db.prepare("SELECT can_review FROM kind WHERE name = ?").get(reviewer);
  if (row?.can_review !== 1) throw new RpcError("not_a_reviewer", `kind '${reviewer}' cannot review`);
  try { checkReviewPair(db, builder, reviewer); } catch (error) { throw new RpcError("same_model", errorMessage(error)); }
}

function approveControl(
  ctx: FullDaemonCtx,
  id: string,
  caller: string | null | undefined,
  action: "cancel" | "resume",
): void {
  const denied = (why: string) => new RpcError("refused", `${action} ${id}: ${why}`);
  if (!caller) throw denied("no caller named");
  const actor = resolve(ctx.db, caller);
  if (!actor) throw denied(`${caller} is not an active agent`);
  if (actor.role === "cos" || actor.role === "supervisor") return;
  if (actor.role === "peer") throw denied(`${caller} is a peer; only the Lead approves`);
  let project: number | null;
  try { project = pipelineInput(journalInput(ctx.store.journal(), id)).project_id; } catch (error) {
    throw internalError(`${id}: cannot read the flow's project: ${errorMessage(error)}`);
  }
  if (project === null || project !== actor.projectId) throw denied(`${caller} leads another project`);
}

const compareKeys = ["brief", "branch", "builder_kind", "reviewer_kind", "repo", "integ", "check", "plan", "task_id", "pane"] as const;

function pipelineHandler(deps: PipelineDeps): FullVerbHandler {
  return async (ctx, req): Promise<JsonValue> => {
    const args = req.args;
    const cancel = stringField(args, "cancel");
    const resume = stringField(args, "resume");
    if (cancel !== null || resume !== null) {
      const id = `pipeline:${cancel ?? resume}`;
      if (!ctx.supervisor.isRunning(id)) throw new RpcError("not_found", `${id} is not running`);
      if (cancel !== null) {
        approveControl(ctx, id, req.caller, "cancel");
        ctx.supervisor.signal(id, PIPELINE_KIND, "cancel", null);
        return { workflow: id, cancelled: true };
      }
      approveControl(ctx, id, req.caller, "resume");
      const rounds = (args as { rounds?: unknown }).rounds;
      const n = typeof rounds === "number" && Number.isSafeInteger(rounds) && rounds >= 0 ? rounds : null;
      if (n === 0) throw bad("--rounds must be an integer >= 1");
      ctx.supervisor.signal(id, PIPELINE_KIND, "resume", n !== null ? { rounds: n } : null);
      return { workflow: id, resumed: true };
    }
    let input: PipelineInput;
    try {
      input = pipelineInput({ plan: true, ...(args as object), runs_dir: deps.runsDir, pane: stringField(args, "pane") ?? "" });
    } catch (error) { throw bad(errorMessage(error)); }
    const id = `pipeline:${input.task}`;
    const caller = req.caller;
    if (!caller) throw new RpcError("refused", "a pipeline needs an identified caller");
    requireAllowed(checkOrchestration(ctx.db, caller, "merge", "fenced"));
    if (await deps.protectedInteg(input.repo, input.integ)) {
      requireAllowed(refuse(ctx.db, caller, "pipeline", input.integ, "integ is the repo's main or default branch"));
    }
    checkKinds(ctx.db, input.builder_kind, input.reviewer_kind);
    const current = ctx.store.workflow(id);
    if (!current && input.task_id !== null) {
      const waiting = deps.graph.unverifiedParents(ctx.db, input.task_id);
      if (waiting.length) {
        const reason = `task ${input.task_id} waits for unverified parents [${waiting.join(", ")}]`;
        refuse(ctx.db, caller, "start", `task:${input.task_id}`, reason);
        throw new RpcError("parents_unverified", reason);
      }
    }
    if (current) {
      let old: PipelineInput;
      try { old = pipelineInput(journalInput(ctx.store.journal(), id)); } catch (error) {
        throw internalError(`${id}: cannot compare with the journaled input: ${errorMessage(error)}`);
      }
      if (!compareKeys.every((key) => old[key] === input[key])) throw new RpcError("conflict", `${id} already runs another task`);
      if (current.finished_ms !== null) return { workflow: id, finished: true };
      if (ctx.supervisor.isRunning(id)) return { workflow: id, running: true };
    }
    const anchor = input.pane || req.caller_pane;
    if (!anchor) throw bad("no anchor pane: pass 'pane' or call from a herdr pane");
    const name = builderName(input);
    try {
      await deps.spawnPlaced(ctx.db, anchor, { name, kind: input.builder_kind, repo: input.repo,
        branch: input.branch, base: input.integ, recordBase: input.integ, review: false,
        projectId: input.project_id, spawnerId: null, owner: caller, slug: slugOf(ctx.db, input.project_id) });
    } catch (error) { throw new RpcError("spawn_failed", errorMessage(error)); }
    if ((args as { place_only?: unknown }).place_only === true) return { placed: name, workflow: null };
    try { await ctx.supervisor.start(PIPELINE_KIND, id, { ...input }); } catch (error) {
      throw new RpcError("workflow_start_refused", errorMessage(error));
    }
    if (ctx.supervisor.isRunning(id)) ctx.supervisor.signal(id, PIPELINE_KIND, "start", null);
    return { workflow: id };
  };
}

export function registerPipeline(daemon: Daemon, deps: PipelineDeps): void {
  daemon.registerKind(PIPELINE_KIND, (id: string, raw?: JsonValue) => {
    const input = raw === undefined
      ? readJournal(deps.runsDir, (journal) => pipelineInput(journalInput(journal, id))) : pipelineInput(raw);
    return taskDriver(id, new PipelineFlow(deps.review), raw === undefined ? undefined : newPipelineState(input),
      new PipelineEffects(deps, input), (journal, result) => {
        if (input.task_id === null) return;
        const status = result.kind === "Completed" ? result.output.status : null;
        const outcome = status === "merged" ? "verified" : status === "no_changes" ? "no_changes"
          : result.kind === "Blocked" ? escalation(journal.loadEvents(id, 0)) : null;
        if (outcome) {
          const db = openDb(join(deps.runsDir, DB_FILE));
          try { deps.graph.settle(db, input.task_id, outcome); } finally { db.close(); }
        }
      });
  });
  daemon.registerVerb(PIPELINE_VERB, pipelineHandler(deps));
}

const USAGE = "usage: pipeline '<json>' [--rounds <N>] [--wait] | pipeline --resume <task> [<repo>] [--rounds <N>] [--wait] | pipeline --cancel <task> [--wait]";

export function pipelineArgs(args: readonly string[]): JsonValue {
  let rounds: number | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg !== "--rounds" && !arg.startsWith("--rounds=")) { rest.push(arg); continue; }
    const value = arg === "--rounds" ? args[++i] : arg.slice("--rounds=".length);
    if (value === undefined) throw new CliError(1, USAGE);
    rounds = Number(value);
    if (!/^\+?\d+$/.test(value) || !Number.isSafeInteger(rounds) || rounds < 1) {
      throw new CliError(1, "--rounds must be an integer >= 1");
    }
  }
  const [verb, task] = rest;
  if (verb === "--cancel" && rest.length === 2 && rounds === undefined) return { cancel: task! };
  if (verb === "--resume" && (rest.length === 2 || rest.length === 3)) {
    return { resume: task!, ...(rounds === undefined ? {} : { rounds }) };
  }
  if (rest.length === 1 && verb !== undefined && !verb.startsWith("--")) {
    let value: JsonValue;
    try { value = JSON.parse(verb) as JsonValue; } catch (error) { throw new CliError(1, `bad json: ${errorMessage(error)}`); }
    if (rounds === undefined) return value;
    if (value !== null && (typeof value !== "object" || Array.isArray(value))) throw new CliError(1, USAGE);
    return { ...value, max_rounds: rounds };
  }
  throw new CliError(1, USAGE);
}

async function waitPipeline(env: CliEnv, id: string, after: number, result: JsonValue): Promise<string> {
  let gone = 0;
  for (;;) {
    const status = await rpcCall(env, "status", null) as { workflows?: Array<{ id: string; finished_ms: number | null; state?: string; loop?: boolean }> } | null;
    const row = status?.workflows?.find((workflow) => workflow.id === id);
    if (!row) throw new CliError(1, `${id}: no such workflow`);
    let events: EventRecord[];
    try { events = readJournal(env.runsDir, (journal) => journal.loadEvents(id, 1)); } catch (error) {
      throw new CliError(1, `${id}: cannot read the journal: ${errorMessage(error)}`);
    }
    if (row.finished_ms !== null) {
      const state = row.state ?? "completed";
      const done = events.find((event) => event.kind === "workflow_completed");
      const outcome = done ? stringField(payload(done), "status") : null;
      const out = JSON.stringify({ ...(result as object), state, status: outcome }, null, 2);
      if (state === "failed") throw new CliError(1, `${out}\npipeline failed`);
      if (outcome === "merged" || outcome === "no_changes") return out;
      if (outcome === "cancelled") throw new CliError(3, `${out}\npipeline cancelled`);
      if (outcome) throw new CliError(4, `${out}\npipeline ended: ${outcome}`);
      throw new CliError(1, `${out}\npipeline ended with no recorded status`);
    }
    const paused = openPause(events, after);
    if (paused !== null) {
      const out = JSON.stringify({ ...(result as object), status: "paused", paused }, null, 2);
      throw new CliError(5, `${out}\npipeline paused: ${paused}`);
    }
    gone = row.loop === false ? gone + 1 : 0;
    if (gone >= 2) throw new CliError(1, "pipeline loop stopped");
    await delay(500);
  }
}

export function registerPipelineCli(cli: Registry): void {
  cli.register({ name: PIPELINE_VERB, help: USAGE, async run(env, args) {
    const wait = args.includes("--wait");
    const request = pipelineArgs(args.filter((arg) => arg !== "--wait"));
    const resume = stringField(request, "resume");
    let after = 0;
    if (wait && resume !== null) {
      try {
        after = readJournal(env.runsDir, (journal) => journal.loadEvents(`pipeline:${resume}`, 1)
          .findLast((event) => event.kind === "pause_for_approval")?.seq ?? 0);
      } catch { /* no prior pause */ }
    }
    const result = await rpcCall(env, PIPELINE_VERB, request);
    if (!wait) return JSON.stringify(result, null, 2);
    const id = stringField(result, "workflow");
    if (id === null) throw new CliError(1, "the daemon named no workflow to wait for");
    return waitPipeline(env, id, after, result);
  } });
}
