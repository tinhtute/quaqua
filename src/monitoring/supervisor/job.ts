import { readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import { runAuditor, type AuditorRunOptions } from "../auditor/index.js";
import { file, recordScore, transaction } from "../../workspace/backlog/index.js";
import { outputWithin, ProcTimeoutError } from "../../core/proc.js";
import { type AgentRunner, type Answer, checkAnswer } from "./agent.js";
import { type Rubric, SCALE } from "./rubric.js";
import { LOOPS, order } from "./sensors.js";

export interface RunView {
  runId: number;
  projectId: number | null;
  candidateSha: string | null;
  outcome: string | null;
  transcript: [string, string][];
  toolCalls: [string, boolean | null][];
}
export interface Verdict { value: number; quote?: string | null }
export interface Scorer { score(rubric: Rubric, run: RunView, signal?: AbortSignal): Verdict | Promise<Verdict> }
export const SCORE_JOB = "supervisor.score";
export const SCORER_LIMIT_MS = 600_000;
const why = (err: unknown) => err instanceof Error ? err.message : String(err);
const lines = (s: string) => s.replace(/\r?\n$/, "").split(/\r?\n/);

export function scoringPrompt(rubric: Rubric, run: RunView): string {
  return [
    "Score one run against one rubric.",
    `Rubric '${rubric.id}': ${rubric.criterion}.`,
    `Scale: ${SCALE}.`,
    'Answer with JSON only: {"score": 0|1|2, "quote": "<evidence>"}.',
    "",
    `Run ${run.runId} (sha ${run.candidateSha ?? "none"}, outcome ${run.outcome ?? "none"}).`,
    ...run.transcript.map(([role, content]) => `[${role}] ${content}`),
    ...run.toolCalls.map(([tool, ok]) => `[tool ${tool}] ok=${ok === null ? "None" : `Some(${ok})`}`),
    "",
  ].join("\n");
}

export class ExecScorer implements Scorer {
  constructor(readonly program: string) {}
  score(rubric: Rubric, run: RunView, signal?: AbortSignal): Promise<Verdict> {
    return this.scoreWithin(rubric, run, SCORER_LIMIT_MS, signal);
  }
  async scoreWithin(rubric: Rubric, run: RunView, limitMs: number, signal?: AbortSignal): Promise<Verdict> {
    let result: Awaited<ReturnType<typeof outputWithin>>;
    try { result = await outputWithin(this.program, [], limitMs, { input: scoringPrompt(rubric, run), signal }); }
    catch (err) {
      if (err instanceof ProcTimeoutError) throw new Error(`${this.program} timed out after ${limitMs / 1_000}s and was killed`);
      throw new Error(`cannot run ${this.program}: ${why(err)}`);
    }
    if (result.code !== 0) {
      const last = lines(result.stderr.toString("utf8")).map(l => l.trim()).findLast(Boolean);
      throw new Error(`${this.program} exited ${result.code ?? result.signal}${last ? `: ${[...last].slice(0, 300).join("")}` : ""}`);
    }
    let raw: unknown;
    try { raw = JSON.parse(result.stdout.toString("utf8")); } catch (err) { throw new Error(`scorer printed no JSON: ${why(err)}`); }
    const body = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const score = body.score;
    if (typeof score !== "number" || !Number.isInteger(score) || score < 0) throw new Error("scorer JSON has no score");
    return { value: Math.min(score, 255), quote: typeof body.quote === "string" ? body.quote : null };
  }
}

export interface ScoreReport { scored: number; low: number; proposals: number[]; errors: string[] }
const newScoreReport = (): ScoreReport => ({ scored: 0, low: 0, proposals: [], errors: [] });

export function loadRun(db: DatabaseSync, runId: number): RunView {
  const row = db.prepare("SELECT t.project_id, r.candidate_sha, r.outcome FROM run r LEFT JOIN task t ON t.id = r.task_id WHERE r.id = ?")
    .get(runId) as { project_id: number | null; candidate_sha: string | null; outcome: string | null } | undefined;
  if (!row) throw new Error(`no run ${runId}`);
  const transcript = db.prepare("SELECT role, content FROM run_transcript WHERE run_id = ? ORDER BY seq")
    .all(runId) as { role: string; content: string }[];
  const calls = db.prepare("SELECT tool, ok FROM run_tool_call WHERE run_id = ? ORDER BY seq")
    .all(runId) as { tool: string; ok: number | null }[];
  return {
    runId, projectId: row.project_id, candidateSha: row.candidate_sha, outcome: row.outcome,
    transcript: transcript.map(r => [r.role, r.content]),
    toolCalls: calls.map(r => [r.tool, r.ok === null ? null : r.ok === 1]),
  };
}

async function scoreEndedBetween(db: DatabaseSync, rubrics: readonly Rubric[], scorer: Scorer, agent: AgentRunner, nowMs: number,
  after: number | bigint, through: number | bigint, signal?: AbortSignal): Promise<ScoreReport> {
  const report = newScoreReport();
  const ids = db.prepare("SELECT id FROM run WHERE ended_ms > ? AND ended_ms <= ? ORDER BY id")
    .all(after, through).map(r => Number(r.id));
  const exists = db.prepare("SELECT 1 FROM score WHERE run_id = ? AND rubric = ? LIMIT 1");
  for (const runId of ids) {
    let run: RunView | undefined;
    for (const rubric of rubrics) {
      if (signal?.aborted) return report;
      if (exists.get(runId, rubric.id)) continue;
      run ??= loadRun(db, runId);
      const prefix = `run ${runId} '${rubric.id}'`;
      let verdict: Verdict;
      try { verdict = await scorer.score(rubric, run, signal); }
      catch (err) {
        if (signal?.aborted) return report;
        report.errors.push(`${prefix}: ${why(err)}`);
        continue;
      }
      if (signal?.aborted) return report;
      if (!Number.isInteger(verdict.value) || verdict.value < 0 || verdict.value > 2) {
        report.errors.push(`${prefix}: score ${verdict.value} is outside 0..2`);
        continue;
      }
      const quote = verdict.quote?.trim() ? verdict.quote : null;
      const value = verdict.value === 0 && quote === null ? 1 : verdict.value;
      let answer: Answer | undefined;
      if (value === 0) {
        try {
          answer = await agent.investigate({ runId, rubric, projectId: run.projectId, quote: quote! });
          checkAnswer(answer);
        } catch (err) { report.errors.push(`${prefix}: agent: ${why(err)}`); continue; }
      }
      if (signal?.aborted) return report;
      const projectId = run.projectId;
      const saved = transaction(db, () => {
        if (exists.get(runId, rubric.id)) return null;
        const detail: { quote: string | null; criterion: string; proposal_id?: number } = { quote, criterion: rubric.criterion };
        if (answer) detail.proposal_id = file(db, { loop: 2, projectId, change: answer.change, text: answer.text }, nowMs);
        recordScore(db, runId, rubric.id, value, JSON.stringify(detail), nowMs);
        return detail;
      });
      if (!saved) continue;
      if (saved.proposal_id !== undefined) {
        report.proposals.push(saved.proposal_id);
        report.low++;
      }
      report.scored++;
    }
  }
  return report;
}

export function scoreRuns(db: DatabaseSync, rubrics: readonly Rubric[], scorer: Scorer, agent: AgentRunner, nowMs: number): Promise<ScoreReport> {
  return scoreEndedBetween(db, rubrics, scorer, agent, nowMs, -(2n ** 63n), 2n ** 63n - 1n);
}

export async function scoreNewRuns(db: DatabaseSync, rubrics: readonly Rubric[], scorer: Scorer, agent: AgentRunner, nowMs: number,
  signal?: AbortSignal): Promise<ScoreReport> {
  if (signal?.aborted) return newScoreReport();
  const row = db.prepare("SELECT cursor_ms FROM schedule WHERE name = ?").get(SCORE_JOB);
  if (!row) throw new Error(`missing schedule '${SCORE_JOB}'`);
  if (row.cursor_ms == null) {
    db.prepare("UPDATE schedule SET cursor_ms = (SELECT COALESCE(MAX(ended_ms), 0) FROM run) WHERE name = ? AND cursor_ms IS NULL")
      .run(SCORE_JOB);
    return newScoreReport();
  }
  const cursor = Number(row.cursor_ms);
  const newest = db.prepare("SELECT MAX(ended_ms) AS newest FROM run WHERE ended_ms > ?").get(cursor)?.newest;
  if (newest == null) return newScoreReport();
  const through = Number(newest);
  const result = await scoreEndedBetween(db, rubrics, scorer, agent, nowMs, cursor, through, signal);
  if (!signal?.aborted) {
    db.prepare("UPDATE schedule SET cursor_ms = ? WHERE name = ? AND cursor_ms < ?").run(through, SCORE_JOB, through);
  }
  return result;
}

export interface CommandCheck { name: string; program: string; args: readonly string[]; cwd: string }
export interface ArchRule { name: string; dir: string; forbidden: readonly string[]; extensions?: readonly string[] }
export interface Observed { sensor: string; observation: string; evidence: string }
export interface Sensors {
  root: string;
  auditor: AuditorRunOptions;
  staticChecks: readonly CommandCheck[];
  archRules: readonly ArchRule[];
}

export function defaultStaticChecks(root: string): CommandCheck[] {
  if (statSync(path.join(root, "package.json"), { throwIfNoEntry: false })?.isFile()) {
    return [{ name: "typecheck", program: "bun", args: ["run", "typecheck"], cwd: root }];
  }
  if (statSync(path.join(root, "Cargo.toml"), { throwIfNoEntry: false })?.isFile()) {
    return [{ name: "clippy", program: "cargo", args: ["clippy", "--locked", "--all-targets", "--", "-D", "warnings"], cwd: root }];
  }
  return [];
}

export function defaultArchRules(): ArchRule[] {
  return [
    { name: "no-inbound-network", dir: "src",
      forbidden: ["Bun.serve", "http.createServer", "https.createServer", "dgram.createSocket"] },
  ];
}

function sourceFiles(dir: string, extensions: readonly string[]): string[] {
  let entries: Dirent<string>[];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0).flatMap(e => {
    const file = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(file, extensions) : e.isFile() && extensions.includes(path.extname(file)) ? [file] : [];
  });
}

async function auditorFindings(s: Sensors): Promise<Observed[]> {
  const sensor = "auditor";
  try {
    const report = await runAuditor({ ...s.auditor, repo: s.auditor.repo ?? s.root });
    let body = "";
    try { body = readFileSync(report, "utf8"); } catch { /* no verdict */ }
    const verdict = lines(body).find(l => l.startsWith("Verdict:"));
    if (verdict === "Verdict: clean") return [];
    return [{ sensor, observation: verdict ? `auditor ${verdict}` : "auditor report has no verdict", evidence: report }];
  } catch (err) { return [{ sensor, observation: "auditor failed", evidence: why(err) }]; }
}

async function staticFindings(s: Sensors, signal?: AbortSignal): Promise<Observed[]> {
  const out: Observed[] = [];
  for (const c of s.staticChecks) {
    if (signal?.aborted) break;
    let text: string;
    try {
      const result = await outputWithin(c.program, c.args, 600_000, { cwd: c.cwd, signal });
      if (result.code === 0) continue;
      text = result.stdout.toString("utf8") + result.stderr.toString("utf8");
    } catch (err) {
      if (signal?.aborted) break;
      text = `cannot run ${c.program}: ${why(err)}`;
    }
    out.push({ sensor: "static-analysis check", observation: `static check '${c.name}' failed`, evidence: lines(text).slice(-20).join("\n") });
  }
  return out;
}

function architectureFindings(s: Sensors): Observed[] {
  const out: Observed[] = [];
  for (const rule of s.archRules) {
    for (const file of sourceFiles(path.join(s.root, rule.dir), rule.extensions ?? [".rs"])) {
      let body: string;
      try { body = readFileSync(file, "utf8"); } catch { continue; }
      lines(body).forEach((line, i) => {
        const token = rule.forbidden.find(t => line.includes(t));
        if (token) out.push({ sensor: "architecture check", observation: `architecture rule '${rule.name}' broken`,
          evidence: `${path.relative(s.root, file)}:${i + 1} contains '${token}'` });
      });
    }
  }
  return out;
}

function repeatedFindings(db: DatabaseSync): Observed[] {
  return db.prepare("SELECT observation FROM proposal WHERE loop = 2 AND observation IS NOT NULL " +
    "AND observation NOT LIKE 'repeated:%' GROUP BY observation HAVING COUNT(*) >= 2 ORDER BY observation").all().map(r => ({
    sensor: "repeated-rule counter", observation: `repeated: ${r.observation}`,
    evidence: `'${r.observation}' was filed at least twice; make it a check`,
  }));
}

function fileObserved(db: DatabaseSync, o: Observed, nowMs: number): number | null {
  return transaction(db, () => {
    if (db.prepare("SELECT 1 FROM proposal WHERE loop = 2 AND observation = ? AND (status = 'open' OR ?) LIMIT 1")
      .get(o.observation, Number(o.observation.startsWith("repeated:")))) return null;
    return file(db, { loop: 2, projectId: null, change: { reversible: true, projects: 0, surfaces: [], externalEffect: false },
      text: { observation: o.observation, evidence: o.evidence, suspectedMechanism: o.sensor } }, nowMs);
  });
}

export interface Outer2Report { trace: string[]; sensorProposals: number[]; scoring: ScoreReport }

async function outer2(db: DatabaseSync, sensors: Sensors, nowMs: number, score?: () => Promise<ScoreReport>,
  signal?: AbortSignal): Promise<Outer2Report> {
  const result: Outer2Report = { trace: [], sensorProposals: [], scoring: newScoreReport() };
  for (const [kind, name] of order(LOOPS[2])) {
    if (signal?.aborted) break;
    if (kind === "inferential" && !score) continue;
    let found: Observed[] = [];
    switch (name) {
      case "auditor": found = await auditorFindings(sensors); break;
      case "static-analysis check": found = await staticFindings(sensors, signal); break;
      case "architecture check": found = architectureFindings(sensors); break;
      case "repeated-rule counter": found = repeatedFindings(db); break;
      case "conversation scoring": if (score) result.scoring = await score(); break;
      default: if (kind === "computational") throw new Error(`no sensor named '${name}'`);
    }
    if (signal?.aborted) break;
    result.trace.push(`${kind}:${name}`);
    for (const observation of found) {
      const id = fileObserved(db, observation, nowMs);
      if (id !== null) result.sensorProposals.push(id);
    }
  }
  return result;
}

export function runOuter2(db: DatabaseSync, sensors: Sensors, rubrics: readonly Rubric[], scorer: Scorer, agent: AgentRunner, nowMs: number): Promise<Outer2Report> {
  return outer2(db, sensors, nowMs, () => scoreRuns(db, rubrics, scorer, agent, nowMs));
}

export function runSensors(db: DatabaseSync, sensors: Sensors, nowMs: number, signal?: AbortSignal): Promise<Outer2Report> {
  return outer2(db, sensors, nowMs, undefined, signal);
}
