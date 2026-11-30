import { join } from "node:path";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import { CliError, type CliEnv } from "../../cli/index.js";
import { DB_FILE, openDb } from "../../core/db/index.js";

type Cost = { cost_state: string; cost_usd: number | null };
type Summary = Cost & {
  id: number; workflow: string; name: string; harness: string; model: string; outcome: string;
  tokens_in: number | null; tokens_out: number | null; sha: string;
};
type Header = Summary & {
  role: string; kind: string; effort: string; project: string; task_id: number | null;
  started_ms: number; ended_ms: number | null;
};
export interface Full {
  head: string;
  events: { seq: number; ts_ms: number; kind: string; payload_json: string }[];
  turns: { ts_ms: number; role: string; content: string }[];
  tools: { tool: string; args: string; result_json: string | null; ok: number | null }[];
  artifacts: { kind: string; path: string | null; sha: string | null }[];
}

function costText({ cost_state, cost_usd }: Cost): string {
  return cost_state === "reported" && cost_usd !== null ? `$${cost_usd.toFixed(4)}` : "unknown";
}

const SUMMARY = `r.id, COALESCE(r.workflow_id, '-') AS workflow, a.name, r.harness, r.model,
  COALESCE(r.outcome, 'running') AS outcome, r.tokens_in, r.tokens_out, r.cost_state, r.cost_usd,
  COALESCE(r.candidate_sha, 'none') AS sha`;
const FROM = `FROM run r JOIN agent a ON a.id = r.agent_id
  LEFT JOIN task t ON t.id = r.task_id LEFT JOIN project p ON p.id = COALESCE(t.project_id, a.project_id)`;

export function load(conn: DatabaseSync, key: string): Full | null {
  const row = conn.prepare(`
    SELECT id, workflow_id FROM run WHERE workflow_id = :key OR CAST(id AS TEXT) = :key
    ORDER BY (workflow_id = :key) DESC LIMIT 1
  `).get({ key }) as { id: number; workflow_id: string | null } | undefined;
  if (!row) return null;
  const r = conn.prepare(`
    SELECT ${SUMMARY}, a.role, r.kind, COALESCE(r.effort, '-') AS effort, COALESCE(p.slug, '-') AS project,
      r.task_id, r.started_ms, r.ended_ms
    ${FROM} WHERE r.id = ?
  `).get(row.id) as Header;
  const head = [
    `run ${r.workflow} (id ${r.id})`,
    `agent ${r.name} (${r.role}) kind ${r.kind} harness ${r.harness} model ${r.model} effort ${r.effort}`,
    `project ${r.project} task ${r.task_id ?? "-"}`,
    `started ${r.started_ms} ended ${r.ended_ms ?? "-"}`,
    `outcome ${r.outcome}`, `candidate_sha ${r.sha}`,
    `tokens in=${r.tokens_in ?? "unknown"} out=${r.tokens_out ?? "unknown"}`, `cost ${costText(r)}`,
  ].join("\n");
  const events = row.workflow_id !== null &&
    conn.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'").get()
    ? conn.prepare(`
        SELECT seq, ts_ms, kind, payload_json FROM events WHERE workflow_id = :wf
          OR (:wf LIKE 'worker:%' AND workflow_id = 'lookup:' || substr(:wf, 8))
        ORDER BY ts_ms, workflow_id, seq
      `).all({ wf: row.workflow_id }) as Full["events"] : [];
  const turns = conn.prepare("SELECT ts_ms, role, content FROM run_transcript WHERE run_id = ? ORDER BY seq")
    .all(row.id) as Full["turns"];
  const tools = conn.prepare(`
    SELECT tool, COALESCE(args_json, '') AS args, result_json, ok FROM run_tool_call WHERE run_id = ? ORDER BY seq
  `).all(row.id) as Full["tools"];
  const artifacts = conn.prepare("SELECT kind, path, sha FROM run_artifact WHERE run_id = ? ORDER BY id")
    .all(row.id) as Full["artifacts"];
  return { head, events, turns, tools, artifacts };
}

export function render(full: Full): string {
  return [
    full.head, `artifacts (${full.artifacts.length})`,
    ...full.artifacts.map(({ kind, path, sha }) => `  ${kind} ${path ?? "-"} ${sha ?? "-"}`),
    `events (${full.events.length})`,
    ...full.events.map(({ seq, ts_ms, kind, payload_json }) => `  ${seq} ${ts_ms} ${kind} ${payload_json}`),
    `transcript (${full.turns.length})`,
    ...full.turns.map(({ ts_ms, role, content }) => `  [${ts_ms}] ${role}: ${content}`),
    `tool calls (${full.tools.length})`,
    ...full.tools.map(({ tool, args, result_json, ok }) => {
      const status = ok === null ? "no result" : ok ? "ok" : "error";
      return `  ${tool} ${status} args=${args}${result_json === null ? "" : ` result=${result_json}`}`;
    }),
  ].join("\n");
}

export function list(conn: DatabaseSync, project: string | null = null): string[] {
  const rows = conn.prepare(`
    SELECT ${SUMMARY} ${FROM} WHERE (:project IS NULL OR p.slug = :project) ORDER BY r.id
  `).all({ project }) as Summary[];
  return rows.map((r) => `${r.id} ${r.workflow} ${r.name} ${r.harness} ${r.model} ${r.outcome} in=${r.tokens_in ?? "unknown"} out=${r.tokens_out ?? "unknown"} cost=${costText(r)} sha=${r.sha}`);
}

const USAGE = "usage: quaqua run show <workflow|id> | run list [--project <slug>]";

export function runCommand(env: CliEnv, args: readonly string[]): string {
  try {
    const conn = openDb(join(env.runsDir, DB_FILE));
    try {
      if (args[0] === "show" && args.length === 2) {
        const key = args[1]!;
        const full = load(conn, key);
        if (!full) throw new CliError(1, `run show: no run '${key}'`);
        return render(full);
      }
      if (args[0] === "list" && (args.length === 1 || (args.length === 3 && args[1] === "--project"))) {
        const project = args[2] ?? null;
        if (project !== null && !conn.prepare("SELECT 1 FROM project WHERE slug = ?").get(project)) {
          throw new CliError(1, `run list: no project '${project}'`);
        }
        return list(conn, project).join("\n");
      }
      throw new CliError(2, USAGE);
    } finally { conn.close(); }
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(1, error instanceof Error ? error.message : String(error));
  }
}
