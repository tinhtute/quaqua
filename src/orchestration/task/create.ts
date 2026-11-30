import path from "node:path";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import { checkOrchestration } from "../../governance/authority/policy.js";
import { CliError, rpcCall, type CliEnv, type Install } from "../../cli/index.js";
import { kind } from "../../governance/config/index.js";
import type { DaemonHost } from "../../core/contracts/index.js";
import { internalError } from "../../daemon/types.js";
import { DB_FILE, defaultRunsDir, openDb } from "../../core/db/index.js";
import { BAD_REQUEST, RpcError, type JsonValue, type RpcRequest } from "../../core/rpc/index.js";
import { addParent, DEFAULT_DISPOSITION, DISPOSITIONS } from "./graph.js";

export const VERB = "task.create";
const USAGE = "usage: quaqua task create <project> <title> [--kind K] [--disposition D] [--repo PATH] [--parent ID]...";

export function createTask(db: DatabaseSync, req: RpcRequest, nowMs = Date.now()): JsonValue {
  const args = req.args && typeof req.args === "object" && !Array.isArray(req.args) ? req.args : {};
  const optional = (key: string): string | undefined => {
    const value = args[key];
    return typeof value === "string" ? value : undefined;
  };
  const required = (key: string) => {
    const value = optional(key);
    if (!value?.trim()) throw new RpcError(BAD_REQUEST, `missing string argument '${key}'`);
    return value;
  };
  const slug = required("project");
  const title = required("title");
  const taskKind = optional("kind");
  const disposition = optional("disposition") ?? DEFAULT_DISPOSITION;
  if (!DISPOSITIONS.includes(disposition)) {
    throw new RpcError(BAD_REQUEST, `disposition must be one of ${JSON.stringify(DISPOSITIONS).replaceAll(",", ", ")}`);
  }
  const parents = args.parents ?? [];
  if (!Array.isArray(parents) || !parents.every((id) => typeof id === "number" && Number.isSafeInteger(id))) {
    throw new RpcError(BAD_REQUEST, "parents must be a list of task ids");
  }
  const repo = optional("repo");
  if (req.caller != null) {
    const decision = checkOrchestration(db, req.caller, "task_create", "fenced");
    if (decision.kind === "refused") {
      const { caller, target, reason } = decision.refusal;
      throw new RpcError("refused", `${caller} -> ${target}: ${reason}`);
    }
  }
  if (taskKind !== undefined && !kind(db, taskKind)) {
    throw new RpcError("no_such_kind", `no kind '${taskKind}'`);
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    let project = db.prepare("SELECT id FROM project WHERE slug = ?").get(slug)?.id as number | undefined;
    if (project === undefined) {
      if (repo === undefined) throw new RpcError("no_such_project", `no project '${slug}' (pass repo to create it)`);
      project = Number(db.prepare("INSERT INTO project (slug, repo_path, created_ms) VALUES (?, ?, ?)")
        .run(slug, repo, nowMs).lastInsertRowid);
    }
    let id = db.prepare("SELECT id FROM task WHERE project_id = ? AND title = ? ORDER BY id LIMIT 1")
      .get(project, title)?.id as number | undefined;
    const created = id === undefined;
    id ??= Number(db.prepare(`INSERT INTO task (project_id, title, kind, disposition, state, created_ms)
      VALUES (?, ?, ?, ?, 'open', ?)`).run(project, title, taskKind ?? null, disposition, nowMs).lastInsertRowid);
    for (const parent of parents as number[]) {
      try {
        addParent(db, id, parent);
      } catch (err) {
        throw new RpcError("bad_parent", err instanceof Error ? err.message : String(err));
      }
    }
    db.exec("COMMIT");
    return { task_id: id, project_id: project, created };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function register(daemon: Pick<DaemonHost, "registerVerb">, runsDir: string): void {
  daemon.registerVerb(VERB, (_ctx, req) => {
    try {
      const db = openDb(path.join(runsDir, DB_FILE));
      try {
        return createTask(db, req);
      } finally {
        db.close();
      }
    } catch (err) {
      throw err instanceof RpcError ? err : internalError(err);
    }
  });
}

export async function createCli(env: CliEnv, args: readonly string[]): Promise<string> {
  const usage = () => new CliError(2, USAGE);
  if (args[0] !== "create") throw usage();
  const pos: string[] = [];
  const call: Record<string, JsonValue> = {};
  const parents: number[] = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--kind" || arg === "--disposition" || arg === "--repo") {
      const value = args[++i];
      if (value === undefined) throw usage();
      call[arg.slice(2)] = value;
    } else if (arg === "--parent") {
      const value = args[++i];
      if (value === undefined || !/^[+-]?[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) throw usage();
      parents.push(Number(value));
    } else {
      pos.push(arg);
    }
  }
  if (pos.length !== 2) throw usage();
  call.project = pos[0]!;
  call.title = pos[1]!;
  if (parents.length) call.parents = parents;
  return JSON.stringify(await rpcCall(env, VERB, call), null, 2);
}

export const INSTALL: Install = (cli, daemon) => {
  if (daemon) register(daemon, defaultRunsDir());
  cli.register({
    name: "task",
    help: "task create <project> <title> [--kind K] [--disposition D] [--repo PATH] [--parent ID]...: write a task row; a task starts once its parents are verified",
    run: createCli,
  });
};
