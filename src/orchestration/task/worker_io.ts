import { existsSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import { checkSpawn, refuse, resolve } from "../../governance/authority/policy.js";
import { resolveSpawn } from "../../governance/config/store.js";
import type { Daemon } from "../../daemon/index.js";
import type { Journal } from "../../daemon/store.js";
import { internalError, strArg } from "../../daemon/types.js";
import { DB_FILE, openDb } from "../../core/db/index.js";
import { type HerdrClient } from "../herdr/index.js";
import { BAD_REQUEST, RpcError, type JsonValue } from "../../core/rpc/index.js";
import type { TaskGraph } from "./pipeline_io.js";
import {
  newWorkerState, outcomeOf, stringField, WorkerActivities, WorkerFlow,
  WORKER_KIND, WORKER_TIMEOUT_MS, WORKER_VERB, type WorkerInput,
} from "./worker_flow.js";
import { errorMessage, journalInput, taskDriver } from "./workflow_driver.js";

interface WorkerSpawnSpec {
  name: string;
  kind: string;
  role: "lead" | "peer";
  pane: string;
  projectId: number | null;
  spawnerId: number | null;
}

interface RunRecord {
  workflowId: string;
  agentId: number;
  taskId: number | null;
  kind: string;
  harness: string;
  model: string;
  effort: string | null;
  base: string | null;
  nowMs: number;
}

export interface WorkerDeps {
  herdr: HerdrClient;
  runsDir: string;
  graph: TaskGraph;
  spawn(db: DatabaseSync, spec: WorkerSpawnSpec, now: number): Promise<{ agentId: number }>;
  acquirePane(repo: string, runsDir: string): Promise<string>;
  openRun(db: DatabaseSync, run: RunRecord): void;
  closeRun(db: DatabaseSync, id: string, outcome: string, sha: string | null, now: number): boolean;
  captureClosed(journal: Journal, dbPath: string, id: string): Promise<void>;
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function workerInput(value: unknown): WorkerInput {
  const name = stringField(value, "name");
  const kind = stringField(value, "kind");
  const prompt = stringField(value, "prompt");
  const report = stringField(value, "report");
  const timeout = integer((value as { timeout_ms?: unknown } | null | undefined)?.timeout_ms);
  if (name === null || kind === null || prompt === null || report === null || timeout === null || timeout < 0) {
    throw new Error("invalid worker input");
  }
  return { name, kind, prompt, report, timeout_ms: timeout };
}

async function placePane(db: DatabaseSync, deps: WorkerDeps, name: string, projectId: number | null): Promise<string> {
  try {
    const reply = await deps.herdr.agentGet(name);
    const body = JSON.parse(reply.body) as { result?: { agent?: { pane_id?: unknown } } };
    const pane = body.result?.agent?.pane_id;
    if (typeof pane === "string") return pane;
  } catch { /* fall through to grid placement */ }
  if (projectId === null) throw new RpcError(BAD_REQUEST, "a spawn needs 'pane' or a 'project_id' to place it");
  const row = db.prepare("SELECT repo_path FROM project WHERE id = ?").get(projectId);
  if (typeof row?.repo_path !== "string") throw new RpcError(BAD_REQUEST, `no project ${projectId} to place '${name}'`);
  try { return await deps.acquirePane(basename(row.repo_path) || row.repo_path, deps.runsDir); } catch (error) {
    throw new RpcError("place_failed", errorMessage(error));
  }
}

function recordEnd(db: DatabaseSync, deps: WorkerDeps, journal: Journal, id: string): void {
  for (const event of journal.loadEvents(id, 0)) {
    if (event.kind !== "workflow_completed" && event.kind !== "workflow_failed") continue;
    const data = JSON.parse(event.payload_json) as { code?: unknown };
    const code = integer(data?.code);
    const outcome = event.kind === "workflow_completed" ? stringField(data, "outcome") : code !== null ? outcomeOf(code) : null;
    if (outcome === null) continue;
    const sha = event.kind === "workflow_completed" ? stringField(data, "candidate_sha") : null;
    db.exec("BEGIN");
    try {
      if (deps.closeRun(db, id, outcome, sha, Date.now())) {
        const task = db.prepare("SELECT task_id FROM run WHERE workflow_id = ?").get(id);
        const taskId = integer(task?.task_id);
        if (taskId !== null) deps.graph.settle(db, taskId, outcome);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return;
  }
}

function settleRun(db: DatabaseSync, deps: WorkerDeps, journal: Journal, id: string, input: WorkerInput, base: string | null, taskId: number | null): void {
  const agent = db.prepare("SELECT id FROM agent WHERE name = ? ORDER BY id DESC LIMIT 1").get(input.name);
  const agentId = integer(agent?.id);
  if (agentId !== null) {
    const target = resolveSpawn(db, input.kind);
    deps.openRun(db, { workflowId: id, agentId, taskId, kind: input.kind, harness: target.harness.name,
      model: target.model, effort: target.effort ?? null, base, nowMs: Date.now() });
  }
  recordEnd(db, deps, journal, id);
}

export function registerWorkerFlow(daemon: Daemon, deps: WorkerDeps): void {
  const dbPath = join(deps.runsDir, DB_FILE);
  daemon.registerKind(WORKER_KIND, (id: string, raw?: JsonValue) => taskDriver(
    id, new WorkerFlow(), raw === undefined ? undefined : newWorkerState(workerInput(raw)), new WorkerActivities(deps.herdr),
    async (journal, outcome) => {
      if (outcome.kind === "Blocked") return;
      await deps.captureClosed(journal, dbPath, id);
      const db = openDb(dbPath);
      try { recordEnd(db, deps, journal, id); } finally { db.close(); }
    },
  ));
  daemon.registerVerb(WORKER_VERB, async (ctx, req): Promise<JsonValue> => {
    const args = req.args;
    const name = strArg(args, "name");
    const kind = strArg(args, "kind");
    const role = strArg(args, "role");
    if (role !== "lead" && role !== "peer") throw new RpcError(BAD_REQUEST, "role must be lead or peer");
    const id = `worker:${name}`;
    const object = args as { project_id?: unknown; task_id?: unknown; timeout_ms?: unknown };
    const projectId = integer(object.project_id);
    const taskId = integer(object.task_id);
    const base = stringField(args, "base");
    const reportArg = strArg(args, "report");
    const report = isAbsolute(reportArg) ? reportArg : join(deps.runsDir, reportArg);
    const timeout = integer(object.timeout_ms);
    const input = { name, kind, prompt: strArg(args, "prompt"), report,
      timeout_ms: timeout !== null && timeout >= 0 ? timeout : WORKER_TIMEOUT_MS };
    const journal = ctx.store.journal();
    const existing = ctx.store.workflow(id);
    if (existing) {
      if (journal.loadLatestSnapshot(id)) {
        let old: WorkerInput | undefined;
        try { old = workerInput(journalInput(journal, id)); } catch { /* no comparable worker input */ }
        if (old && (old.prompt !== input.prompt || old.report !== input.report || old.kind !== input.kind)) {
          throw new RpcError("conflict", `${id} already runs a different task`);
        }
      }
      if (existing.finished_ms !== null) {
        settleRun(ctx.db, deps, journal, id, input, base, taskId);
        return { workflow: id, finished: true };
      }
    } else {
      if (existsSync(report)) throw new RpcError("report_exists", `${report} already exists; archive it first`);
      if (taskId !== null) {
        const waiting = deps.graph.unverifiedParents(ctx.db, taskId);
        if (waiting.length) {
          const reason = `task ${taskId} waits for unverified parents [${waiting.join(", ")}]`;
          refuse(ctx.db, req.caller ?? "daemon", "start", `task:${taskId}`, reason);
          throw new RpcError("parents_unverified", reason);
        }
      }
    }
    const open = resolve(ctx.db, name);
    const caller = req.caller == null ? undefined : resolve(ctx.db, req.caller);
    const spawnerId = caller?.id ?? null;
    const ownRetry = open?.spawnerId != null && open.spawnerId === spawnerId;
    if (req.caller != null && !ownRetry) {
      const decision = checkSpawn(ctx.db, req.caller, role, projectId);
      if (decision.kind === "refused") {
        const row = decision.refusal;
        throw new RpcError("refused", `${row.caller} -> ${row.target}: ${row.reason}`);
      }
    }
    const pane = stringField(args, "pane") ?? await placePane(ctx.db, deps, name, projectId);
    let agentId: number;
    try {
      ({ agentId } = await deps.spawn(ctx.db, { name, kind, role, pane, projectId, spawnerId }, Date.now()));
    } catch (error) {
      throw new RpcError(stringField(error, "kind") === "conflict" ? "conflict" : "spawn_failed", errorMessage(error));
    }
    try { await ctx.supervisor.start(WORKER_KIND, id, input); } catch (error) {
      throw new RpcError("workflow_start_refused", errorMessage(error));
    }
    try { settleRun(ctx.db, deps, journal, id, input, base, taskId); } catch (error) {
      throw internalError(error);
    }
    if (ctx.supervisor.isRunning(id)) {
      ctx.supervisor.signal(id, "task", "launched", null);
      ctx.watchAgent(id, name);
      ctx.watchReport(id, report);
    }
    return { workflow: id, agent_id: agentId };
  });
}
