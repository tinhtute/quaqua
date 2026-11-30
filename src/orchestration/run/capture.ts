import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import { harness, resolveSpawn, roster } from "../../governance/config/index.js";
import { openDb } from "../../core/db/index.js";
import { Registry, type HarnessDriver } from "../driver/index.js";
import { json, object } from "../driver/shared.js";
import { EventRecord, type Journal } from "../../core/engine/journal.js";
import type { HerdrClient } from "../herdr/index.js";
import { isFile, projectsRoot } from "../../monitoring/transcripts/index.js";
import { open, transaction } from "./index.js";
import { parse, type Format, type Parsed } from "./parse.js";

export * from "./parse.js";

export interface Captured {
  turns: number;
  toolCalls: number;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
}

export class CaptureError extends Error {
  constructor(readonly kind: "no_run" | "session_not_found" | "io" | "sql", message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "CaptureError";
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatOf(driver: HarnessDriver): Format | null {
  const shape = driver.errorShape();
  return driver.driver() === "native" && (shape === "claude" || shape === "pi") ? shape : null;
}

export function resolveSession(format: Format, session: string, projects?: string | null): string | null {
  if (isFile(session)) return session;
  if (format !== "claude" || session.includes("/")) return null;
  const root = projectsRoot(projects);
  let dirs: string[];
  try { dirs = readdirSync(root); } catch { return null; }
  for (const dir of dirs) {
    const path = join(root, dir, `${session}.jsonl`);
    if (isFile(path)) return path;
  }
  return null;
}

export function capture(
  conn: DatabaseSync, workflowId: string, driver: HarnessDriver,
  session?: string | null, projects?: string | null,
): Captured | null {
  const format = formatOf(driver);
  if (!format || session == null) return null;
  const path = resolveSession(format, session, projects);
  if (!path) throw new CaptureError("session_not_found", `no session file for ${session}`);
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) { throw new CaptureError("io", `reading session: ${message(error)}`, error); }
  return store(conn, workflowId, parse(format, text));
}

export function store(conn: DatabaseSync, workflowId: string, parsed: Parsed): Captured {
  try {
    return transaction(conn, () => {
      const row = conn.prepare("SELECT id FROM run WHERE workflow_id = ?").get(workflowId);
      if (!row) throw new CaptureError("no_run", `no run for workflow ${workflowId}`);
      const id = row.id as number;
      conn.prepare("DELETE FROM run_transcript WHERE run_id = ?").run(id);
      conn.prepare("DELETE FROM run_tool_call WHERE run_id = ?").run(id);
      const turn = conn.prepare("INSERT INTO run_transcript (run_id, seq, ts_ms, role, content) VALUES (?, ?, ?, ?, ?)");
      parsed.turns.forEach((t, i) => turn.run(id, i + 1, t.tsMs, t.role, t.content));
      const tool = conn.prepare(`
        INSERT INTO run_tool_call (run_id, seq, ts_ms, tool, args_json, result_json, ok)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      parsed.tools.forEach((c, i) => tool.run(id, i + 1, c.tsMs, c.tool, c.argsJson,
        c.resultJson, c.ok === null ? null : Number(c.ok)));
      conn.prepare("UPDATE run SET tokens_in = ?, tokens_out = ?, cost_usd = ?, cost_state = ? WHERE id = ?")
        .run(parsed.tokensIn, parsed.tokensOut, parsed.costUsd, parsed.costUsd === null ? "unknown" : "reported", id);
      return { turns: parsed.turns.length, toolCalls: parsed.tools.length, tokensIn: parsed.tokensIn,
        tokensOut: parsed.tokensOut, costUsd: parsed.costUsd };
    });
  } catch (error) {
    if (error instanceof CaptureError) throw error;
    throw new CaptureError("sql", `sqlite: ${message(error)}`, error);
  }
}

type PaneReader = Pick<HerdrClient, "paneGet">;

async function paneSession(herdr: PaneReader, pane: string): Promise<string | null> {
  const reply = await herdr.paneGet(pane).catch(() => null);
  if (!reply?.ok) return null;
  const session = object(object(object(json(reply.body))?.result)?.pane)?.agent_session;
  const value = object(session)?.value ?? session;
  return typeof value === "string" && value ? value : null;
}

async function captureRun(conn: DatabaseSync, herdr: PaneReader, drivers: Registry, workflowId: string): Promise<void> {
  const row = conn.prepare(`
    SELECT r.harness, a.pane_id FROM run r JOIN agent a ON a.id = r.agent_id WHERE r.workflow_id = ?
  `).get(workflowId) as { harness: string; pane_id: string | null } | undefined;
  if (!row) throw new Error("no run record");
  const spec = harness(conn, row.harness);
  if (!spec) throw new Error(`unknown harness ${row.harness}`);
  const driver = drivers.resolve(spec);
  if (!driver) throw new Error(`no driver for ${row.harness}`);
  if (!formatOf(driver)) return;
  if (row.pane_id === null) throw new Error("the agent has no recorded pane");
  const session = await paneSession(herdr, row.pane_id);
  if (session === null) throw new Error("herdr reports no agent session");
  capture(conn, workflowId, driver, session);
}

export async function captureClosed(
  journal: Pick<Journal, "appendEvent">, herdr: PaneReader, drivers: Registry, dbPath: string, workflowId: string,
): Promise<void> {
  try {
    const conn = openDb(dbPath);
    try { await captureRun(conn, herdr, drivers, workflowId); } finally { conn.close(); }
  } catch (error) {
    try {
      journal.appendEvent(workflowId, new EventRecord(0, Date.now(), "run_capture_failed",
        JSON.stringify({ reason: message(error) })));
    } catch (journalError) {
      console.error(`warning: cannot journal run_capture_failed for ${workflowId}: ${message(journalError)}`);
    }
  }
}

export async function openSpawned(
  conn: DatabaseSync, herdr: PaneReader, name: string, nowMs: number,
): Promise<string | null> {
  const agent = conn.prepare("SELECT id, kind, project_id FROM agent WHERE name = ? AND ended_ms IS NULL")
    .get(name) as { id: number; kind: string | null; project_id: number | null } | undefined;
  if (!agent || agent.kind === null) return null;
  const workflowId = `spawn:${name}:${agent.id}`;
  if (conn.prepare("SELECT 1 FROM run WHERE agent_id = ? AND workflow_id IS NOT ?").get(agent.id, workflowId)) return null;
  const target = resolveSpawn(conn, agent.kind);
  conn.prepare(`
    INSERT OR IGNORE INTO workflow (id, kind, state, project_id, started_ms, updated_ms, finished_ms)
    VALUES (?, 'spawn', 'finished', ?, ?, ?, ?)
  `).run(workflowId, agent.project_id, nowMs, nowMs, nowMs);
  open(conn, { workflowId, agentId: agent.id, taskId: null, kind: agent.kind,
    harness: target.harness.name, model: target.model, effort: target.effort, base: null, nowMs });
  const harnesses = roster(conn).flatMap((kind) => {
    try { return harness(conn, kind.harness) ?? []; } catch { return []; }
  });
  await captureRun(conn, herdr, Registry.fromConfig(harnesses), workflowId).catch(() => {});
  return workflowId;
}

export function addArtifact(conn: DatabaseSync, runId: number, kind: string, path: string | null, sha: string | null): void {
  conn.prepare(`
    INSERT INTO run_artifact (run_id, kind, path, sha)
    SELECT ?, ?, ?, ? WHERE NOT EXISTS (
      SELECT 1 FROM run_artifact WHERE run_id = ? AND kind = ? AND path IS ? AND sha IS ?
    )
  `).run(runId, kind, path, sha, runId, kind, path, sha);
}
