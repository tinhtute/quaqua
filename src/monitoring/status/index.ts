import { join } from "node:path";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import { CliError, type CliEnv, type Install } from "../../cli/index.js";
import { DB_FILE, openDb } from "../../core/db/index.js";

export interface AgentRow {
  name: string;
  role: string;
  kind: string | null;
  project: string | null;
  open: boolean;
}

export interface RunRow {
  workflow: string | null;
  agent: string;
  harness: string;
  outcome: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | null;
}

export interface Status {
  agents: AgentRow[];
  runs: RunRow[];
  needs_you: string[];
}

export type RunWindow = "open" | "all" | { since: number };
export const IDLE_MINUTES = 10;
export const IDLE_SETTING = "timers.status_idle_minutes";
const METRICS_WINDOW_MS = 24 * 60 * 60 * 1000;

function idleReason(db: DatabaseSync, nowMs: number): string | undefined {
  const live = db.prepare("SELECT 1 FROM agent WHERE ended_ms IS NULL AND role IN ('lead', 'peer') LIMIT 1").get();
  if (live) return undefined;
  const last = db.prepare(`
    SELECT MAX(t) AS last FROM (SELECT MAX(created_ms) t FROM mail
    UNION ALL SELECT MAX(started_ms) FROM run UNION ALL SELECT MAX(ended_ms) FROM run
    UNION ALL SELECT MAX(started_ms) FROM agent UNION ALL SELECT MAX(ended_ms) FROM agent)
  `).get()?.last;
  if (typeof last !== "number") return undefined;
  let minutes = IDLE_MINUTES;
  try {
    const raw = db.prepare("SELECT value_json FROM setting WHERE key = ?").get(IDLE_SETTING)?.value_json;
    const value = typeof raw === "string" && /^\+?\d+$/.test(raw.trim()) ? Number(raw) : NaN;
    if (Number.isSafeInteger(value)) minutes = Math.max(1, value);
  } catch {
    // Fall back to the workspace-independent default.
  }
  const idleMinutes = Math.floor(Math.max(0, nowMs - last) / 60_000);
  return idleMinutes >= minutes ? `no worker live and no event for ${idleMinutes} min` : undefined;
}

export function readWith(db: DatabaseSync, allAgents: boolean, window: RunWindow, nowMs = Date.now()): Status {
  const rows = db.prepare(`
    SELECT a.name, a.role, a.kind, p.slug AS project, a.ended_ms IS NULL AS open
    FROM agent a LEFT JOIN project p ON p.id = a.project_id
    WHERE (? OR a.ended_ms IS NULL) ORDER BY a.id
  `).all(Number(allAgents)) as unknown as (Omit<AgentRow, "open"> & { open: number })[];
  const since = typeof window === "object" ? window.since : null;
  const runs = db.prepare(`
    SELECT r.workflow_id AS workflow, a.name AS agent, r.harness, r.outcome, r.tokens_in, r.tokens_out, r.cost_usd
    FROM run r JOIN agent a ON a.id = r.agent_id
    WHERE (? OR r.ended_ms IS NULL OR r.ended_ms >= ?) ORDER BY r.id
  `).all(Number(window === "all"), since) as unknown as RunRow[];
  const reason = idleReason(db, nowMs);
  return { agents: rows.map((row) => ({ ...row, open: row.open === 1 })), runs, needs_you: reason ? [reason] : [] };
}

export function read(db: DatabaseSync, all = false, nowMs = Date.now()): Status {
  return readWith(db, all, all ? "all" : "open", nowMs);
}

export function render(status: Status, metrics = false): string {
  const rows = status.agents.map((a) => `${a.name} ${a.role} ${a.kind ?? "-"} ${a.project ?? "-"}${a.open ? "" : " (ended)"}`);
  for (const reason of status.needs_you) rows.push(`needs you: ${reason}`);
  if (metrics) {
    for (const r of status.runs) {
      const cost = r.cost_usd === null ? "unknown" : `$${r.cost_usd.toFixed(2)}`;
      rows.push(`run ${r.workflow ?? "-"} ${r.agent} ${r.outcome ?? "running"} in=${r.tokens_in ?? 0} out=${r.tokens_out ?? 0} cost=${cost}`);
    }
  }
  return rows.length === 0 ? "" : `${rows.join("\n")}\n`;
}

export function statusCommand(env: CliEnv, args: readonly string[]): string {
  for (const arg of args) {
    if (arg !== "--all" && arg !== "--metrics") {
      throw new CliError(1, `usage: status [--all] [--metrics] (got '${arg}')`);
    }
  }
  const all = args.includes("--all");
  const metrics = args.includes("--metrics");
  const now = Date.now();
  const db = openDb(join(env.runsDir, DB_FILE));
  try {
    const window = all ? "all" : metrics ? { since: Math.max(0, now - METRICS_WINDOW_MS) } : "open";
    return render(readWith(db, all, window, now), metrics).trimEnd();
  } finally {
    db.close();
  }
}

export const INSTALL: Install = (registry) => {
  registry.register({ name: "status", help: "agents and runs [--all] [--metrics]", run: statusCommand });
};
