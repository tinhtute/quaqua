import path from "node:path";
import type { DatabaseSync } from "../core/db/sqlite.js";
import { openDb } from "../core/db/index.js";
import { DB_FILE } from "../core/db/path.js";
import { FAILURE_SOURCE, IDEA_SOURCE, fileOnce, shippedSources } from "../workspace/source/index.js";
import type { NewProposal } from "../workspace/backlog/index.js";
import { dateHour } from "../monitoring/auditor/clock.js";
import { PiSupervisorAgent } from "../monitoring/supervisor/agent.js";
import { defaultArchRules, defaultStaticChecks, ExecScorer, runSensors, SCORE_JOB, scoreNewRuns } from "../monitoring/supervisor/job.js";
import { loadOrDefault, rubricsPath } from "../monitoring/supervisor/rubric.js";
import type { WatchHandle } from "./watch.js";

export const SENSORS_JOB = "supervisor.sensors";
export const SCORER_SETTING = "limits.supervisor_scorer";
export { FAILURE_SOURCE, IDEA_SOURCE, SCORE_JOB };

const SOURCE_INTERVAL_MS = 300_000;
const POLL_MS = 1_000;

export interface SourceItem {
  key: string;
  proposal: NewProposal;
}

export interface Source {
  name(): string;
  pull(db: DatabaseSync): Promise<SourceItem[]> | SourceItem[];
}

export interface Scorer {
  program: string;
}

export interface ScoreRunResult {
  proposals: number[];
  errors: string[];
}

export interface SensorsRunResult {
  sensorProposals: number[];
}

export interface ScheduleJobs {
  sources: readonly Source[];
  scorer?: Scorer | null;
  fileOnce?: (db: DatabaseSync, sourceName: string, item: SourceItem, nowMs: number) => number | null;
  scoreNewRuns?: (db: DatabaseSync, scorer: Scorer, nowMs: number) => Promise<ScoreRunResult> | ScoreRunResult;
  runSensors?: (db: DatabaseSync, nowMs: number) => Promise<SensorsRunResult> | SensorsRunResult;
}

export interface ScheduleRan {
  proposals: number[];
  jobs: string[];
  errors: string[];
}

function isJob(name: string): boolean {
  return name === SCORE_JOB || name === SENSORS_JOB;
}

/** Adds a schedule row, due at `nowMs`; an existing row is left as it is. */
export function addSchedule(
  db: DatabaseSync,
  name: string,
  intervalMs: number,
  nowMs: number,
): void {
  db.prepare(
    "INSERT OR IGNORE INTO schedule (name, interval_ms, next_due_ms) VALUES (?, ?, ?)",
  ).run(name, intervalMs, nowMs);
}

/** Names of the schedules due at `nowMs`, oldest due first. */
export function dueSchedules(db: DatabaseSync, nowMs: number): string[] {
  const rows = db
    .prepare("SELECT name FROM schedule WHERE next_due_ms <= ? ORDER BY next_due_ms, name")
    .all(nowMs) as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

/** The earliest next-due time, or null when no schedule exists. */
export function nextScheduleDeadline(db: DatabaseSync): number | null {
  const row = db.prepare("SELECT MIN(next_due_ms) AS m FROM schedule").get() as
    | { m: number | null }
    | undefined;
  return row && row.m !== null ? Number(row.m) : null;
}

/** Default idempotent filing into `proposal` + `source_cursor`. */
export const defaultFileOnce = fileOnce;

/**
 * Pulls every source whose schedule is due, files its new items once, and advances
 * the schedule by one interval from `nowMs`. The schedule advances before the pull
 * so a broken source cannot spin.
 */
export async function pullDue(
  db: DatabaseSync,
  sources: readonly Source[],
  nowMs: number,
  fileOnce: (db: DatabaseSync, sourceName: string, item: SourceItem, nowMs: number) => number | null = defaultFileOnce,
): Promise<{ filed: number[]; error: string | null }> {
  const filed: number[] = [];
  let firstErr: string | null = null;

  for (const name of dueSchedules(db, nowMs)) {
    if (isJob(name)) continue;
    db.prepare("UPDATE schedule SET next_due_ms = ? + interval_ms, last_run_ms = ? WHERE name = ?").run(
      nowMs,
      nowMs,
      name,
    );
    const src = sources.find((s) => s.name() === name);
    if (!src) continue;
    try {
      const items = await src.pull(db);
      for (const item of items) {
        try {
          const id = fileOnce(db, name, item, nowMs);
          if (id !== null) filed.push(id);
        } catch (err) {
          if (firstErr === null) {
            firstErr = `source ${name}: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
      }
    } catch (err) {
      if (firstErr === null) {
        firstErr = `source ${name}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  return { filed, error: firstErr };
}

/** Adds the rows of the two shipped sources, first pull one interval from `nowMs`. */
export function ensureSources(db: DatabaseSync, nowMs: number): void {
  for (const name of [FAILURE_SOURCE, IDEA_SOURCE]) {
    addSchedule(db, name, SOURCE_INTERVAL_MS, nowMs + SOURCE_INTERVAL_MS);
  }
}

/** The scorer program from `limits.supervisor_scorer`, or null when unset/empty. */
export function configuredScorer(db: DatabaseSync): Scorer | null {
  try {
    const row = db
      .prepare("SELECT value_json FROM setting WHERE key = ?")
      .get(SCORER_SETTING) as { value_json: string } | undefined;
    if (!row) return null;
    const parsed = JSON.parse(row.value_json) as unknown;
    if (typeof parsed !== "string") return null;
    const trimmed = parsed.trim();
    return trimmed.length > 0 ? { program: trimmed } : null;
  } catch {
    return null;
  }
}

function claimJob(db: DatabaseSync, name: string, nowMs: number): boolean {
  const res = db
    .prepare(
      "UPDATE schedule SET next_due_ms = ? + interval_ms, last_run_ms = ? " +
        "WHERE name = ? AND next_due_ms <= ?",
    )
    .run(nowMs, nowMs, name, nowMs);
  return Number(res.changes) === 1;
}

/**
 * Runs what is due at `nowMs`: source pulls, then scoring, then sensors.
 * Each job's row moves before it runs so a failing job cannot spin.
 */
export async function runDue(
  db: DatabaseSync,
  jobs: ScheduleJobs,
  nowMs: number,
  signal?: AbortSignal,
): Promise<ScheduleRan> {
  const ran: ScheduleRan = { proposals: [], jobs: [], errors: [] };
  if (signal?.aborted) return ran;

  const pullRes = await pullDue(db, jobs.sources, nowMs, jobs.fileOnce ?? defaultFileOnce);
  ran.proposals.push(...pullRes.filed);
  if (pullRes.error !== null) {
    ran.errors.push(pullRes.error);
  }

  if (!signal?.aborted && claimJob(db, SCORE_JOB, nowMs)) {
    if (jobs.scorer) {
      ran.jobs.push(SCORE_JOB);
      if (jobs.scoreNewRuns) {
        try {
          const r = await jobs.scoreNewRuns(db, jobs.scorer, nowMs);
          ran.proposals.push(...r.proposals);
          ran.errors.push(...r.errors);
        } catch (err) {
          ran.errors.push(`scoring: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  if (!signal?.aborted && claimJob(db, SENSORS_JOB, nowMs)) {
    ran.jobs.push(SENSORS_JOB);
    if (jobs.runSensors) {
      try {
        const r = await jobs.runSensors(db, nowMs);
        ran.proposals.push(...r.sensorProposals);
      } catch (err) {
        ran.errors.push(`sensors: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return ran;
}

export type ScheduleJobsFactory = (runsDir: string, db: DatabaseSync) => ScheduleJobs;

function defaultJobs(runsDir: string, db: DatabaseSync, signal?: AbortSignal): ScheduleJobs {
  const root = path.dirname(runsDir);
  return {
    sources: shippedSources(root),
    scorer: configuredScorer(db),
    scoreNewRuns: (db, scorer, nowMs) =>
      scoreNewRuns(db, loadOrDefault(rubricsPath(runsDir)), new ExecScorer(scorer.program), new PiSupervisorAgent(), nowMs, signal),
    runSensors: (db, nowMs) =>
      runSensors(db, {
        root, auditor: { dryRun: true, runsDir, out: path.join(root, "reports", "sensors", `audit-${dateHour(new Date(nowMs))}.md`) },
        staticChecks: defaultStaticChecks(root), archRules: defaultArchRules(),
      }, nowMs, signal),
  };
}

/** One pass of the daemon schedule loop at `nowMs`. */
export async function tickAt(
  runsDir: string,
  nowMs: number,
  jobsFactory?: ScheduleJobsFactory,
  signal?: AbortSignal,
): Promise<string[]> {
  let db: DatabaseSync | undefined;
  try {
    db = openDb(path.join(runsDir, DB_FILE));
    if (dueSchedules(db, nowMs).length === 0) {
      return [];
    }
    const jobs: ScheduleJobs = jobsFactory
      ? jobsFactory(runsDir, db)
      : defaultJobs(runsDir, db, signal);
    const ran = await runDue(db, jobs, nowMs, signal);
    return ran.errors;
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  } finally {
    db?.close();
  }
}

function nap(signal: AbortSignal, ms: number): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The daemon's schedule loop: seeds source rows synchronously on startup,
 * then runs due pulls and supervisor jobs until `signal` aborts.
 */
export function spawnScheduleRunner(
  runsDir: string,
  signal: AbortSignal,
  jobsFactory?: ScheduleJobsFactory,
): WatchHandle {
  // Seed source rows before returning so verbs right after startup don't race.
  try {
    const db = openDb(path.join(runsDir, DB_FILE));
    try {
      ensureSources(db, Date.now());
    } finally {
      db.close();
    }
  } catch {
    // ignore startup seed error
  }

  let finished = false;
  const done = (async () => {
    while (!signal.aborted) {
      const errors = await tickAt(runsDir, Date.now(), jobsFactory, signal);
      for (const e of errors) {
        console.error(`quaqua daemon: schedule: ${e}`);
      }
      let waitMs = POLL_MS;
      try {
        const db = openDb(path.join(runsDir, DB_FILE));
        try {
          const next = nextScheduleDeadline(db);
          if (next !== null) {
            waitMs = Math.max(0, Math.min(next - Date.now(), POLL_MS));
          }
        } finally {
          db.close();
        }
      } catch {
        // default POLL_MS
      }
      await nap(signal, Math.max(waitMs, 20));
    }
  })().finally(() => {
    finished = true;
  });

  return {
    done,
    isFinished: () => finished,
  };
}
