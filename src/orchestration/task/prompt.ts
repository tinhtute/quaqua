import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { CliError, EXIT_USAGE, rpcCall, type Install, type CommandRun } from "../../cli/index.js";
import { harness as getHarness, setting, stallSec, type Harness } from "../../governance/config/index.js";
import type { DaemonHost } from "../../core/contracts/index.js";
import { DB_FILE, openDb } from "../../core/db/index.js";
import { EventRecord } from "../../core/engine/journal.js";
import { SqliteJournal } from "../../core/engine/journal_sqlite.js";
import { CliHerdr, promptLanded, type HerdrClient } from "../herdr/index.js";
import { watchdogCase } from "../../governance/memory/journal.js";
import type { JsonValue } from "../../core/rpc/index.js";
import type { ErrorShape } from "./deps.js";
import { reportAsk, reportRefusal, wellFormed } from "./report_contract.js";

export const DEFAULT_BUDGET_SEC = 2700;
export const MAX_SEC = 7200;
export const STALL_SEC = 600;
export const IDLE_SEC = 120;
export enum Exit {
  ReportReady = 0, Usage = 1, HardCap = 2, Stalled = 3, BudgetExceeded = 4,
  Blocked = 5, MalformedReport = 6, ProviderError = 7, CoreDied = 8,
}

export interface BriefOk {
  budgetSec: number;
  source: "brief" | "env" | "default";
  warnings: string[];
  line(): string;
}

const lines = (value: string) => value.split(/\r?\n/);
const atCol1 = (text: string, key: string) =>
  lines(text).find((line) => line.startsWith(key))?.slice(key.length).trim();
const headerBlock = (text: string) => text.split("\n\n", 1)[0]!;
const unsigned = (s: string) => /^\+?[0-9]+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : undefined;
const fileExists = (p: string) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
const playbookName = (field: string) => field.split(/[,; ]/, 1)[0]!;
const fail = (message: string): never => { throw new Error(message); };

function fieldBody(text: string, key: string): string | undefined {
  const body = lines(text);
  const start = body.findIndex((line) => line.startsWith(key));
  if (start < 0) return undefined;
  let out = body[start]!.slice(key.length);
  for (const line of body.slice(start + 1)) {
    if (/^[A-Z]/.test(line)) break;
    out += "\n" + line;
  }
  return out;
}

function playbookExists(dir: string, name: string): boolean {
  if (fileExists(path.join(dir, `${name}.md`))) return true;
  try {
    return fs.readdirSync(dir).some((file) => {
      if (path.extname(file) !== ".md") return false;
      try { return lines(fs.readFileSync(path.join(dir, file), "utf8")).slice(0, 20).some((l) => l.trim() === `name: ${name}`); }
      catch { return false; }
    });
  } catch { return false; }
}

export function playbooksDir(runsDir: string): string | undefined {
  if (process.env.QUAQUA_PLAYBOOKS_DIR) return process.env.QUAQUA_PLAYBOOKS_DIR;
  const parent = path.dirname(runsDir);
  return runsDir && runsDir !== parent ? path.join(parent, "playbooks") : undefined;
}

export function checkBrief(text: string, envBudget?: number, playbooks?: string): BriefOk {
  const head = headerBlock(text);
  const topology = atCol1(head, "Topology:");
  if (topology === undefined) fail("brief has no 'Topology:' header");
  else if (!topology.startsWith("solo") && !topology.startsWith("lead")) {
    fail(`Topology must start with solo or lead (got '${topology}')`);
  }
  for (const key of ["Goal:", "Hard constraints:", "Current design", "Time budget:", "Cost budget:"]) {
    if (atCol1(text, key) === undefined) fail(`brief has no '${key}' line`);
  }
  for (const [i, line] of lines(text).entries()) {
    if (/(?<![\p{L}\p{N}._/~\-])\/(?:home|Users)\/[\p{L}\p{N}._\-]/u.test(line)) {
      fail(`brief line ${i + 1} holds an absolute home path (use worktree-relative paths): ${line.trim()}`);
    }
  }
  const warnings: string[] = [];
  for (const key of ["Unknowns:", "Evidence:"]) {
    if (atCol1(text, key) === undefined) warnings.push(`warning: brief has no '${key}' line`);
  }
  if (!fieldBody(text, "Hard constraints:")?.split("`").some((s, i) => i % 2 && s.toLowerCase().includes("test"))) {
    warnings.push("warning: 'Hard constraints:' names no test command or filter (e.g. `<cmd> <filter>`)");
  }
  if (text.includes("pgrep -f")) {
    warnings.push("warning: brief uses 'pgrep -f' (it matches its own shell; wait on a pid or file)");
  }
  const playbook = atCol1(head, "Playbook:");
  if (playbook === undefined) warnings.push("warning: brief has no 'Playbook:' header");
  else if (playbook === "none" || (/^none[,;]/.test(playbook) && !playbook.slice(4).replace(/^[,;]+/, "").trim())) {
    warnings.push("warning: 'Playbook: none' needs a reason");
  } else if (playbook.includes("<")) {
    warnings.push("warning: 'Playbook:' still holds a '<…>' placeholder");
  } else if (!/^none[,;]/.test(playbook) && playbooks && fs.statSync(playbooks, { throwIfNoEntry: false })?.isDirectory()) {
    const name = playbookName(playbook);
    if (!playbookExists(playbooks, name)) fail(`Playbook '${name}' is not in ${playbooks} (\`quaqua playbook list\`)`);
  }
  const context = atCol1(head, "Context:");
  if (context === undefined) warnings.push("warning: brief has no 'Context:' header");
  else if (context.includes("<") && context.includes("…")) warnings.push("warning: 'Context:' still holds a '<…>' placeholder");
  const severity = atCol1(text, "Must fix:");
  const severities = ["critical", "major", "minor", "trivial"];
  if (severity !== undefined && !severities.includes(severity)) {
    fail(`Must fix must be one of ${JSON.stringify(severities).replaceAll(",", ", ")} (got '${severity}')`);
  }
  const rounds = atCol1(text, "Review rounds:");
  if (rounds !== undefined && (!unsigned(rounds) || Number(rounds) > 0xffff_ffff)) {
    fail(`Review rounds must be a positive integer (got '${rounds}')`);
  }
  const time = atCol1(text, "Time budget:")!;
  const minutes = (time.endsWith("min") && unsigned(time.slice(0, -3).trim()))
    || fail(`Time budget must be '<N> min' (got '${time}')`);
  if (minutes > 240) warnings.push(`warning: ${minutes} min of time budget is a Lead-sized unit`);
  const cost = atCol1(text, "Cost budget:")!;
  if (!/^\$[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|inf(?:inity)?|nan)$/i.test(cost)) {
    fail(`Cost budget must be '$<x>' (got '${cost}')`);
  }
  const amount = /^\$\+?inf/i.test(cost) ? Infinity : Number(cost.slice(1));
  if (amount > 10) warnings.push(`warning: $${amount === Infinity ? "inf" : amount} of cost budget is a Lead-sized unit`);
  const budgetSec = envBudget ?? minutes * 60;
  const source = envBudget === undefined ? "brief" : "env";
  return { budgetSec, source, warnings, line: () => `budget=${budgetSec}s source=${source}` };
}

export function checkPilotBudget(text: string, budgetSec: number, limit?: number): void {
  const field = atCol1(headerBlock(text), "Playbook:");
  if (limit === undefined || field === undefined || playbookName(field) !== "prototype" || budgetSec <= limit) return;
  const fmt = (s: number) => s % 60 === 0 ? `${s / 60} min` : `${s}s`;
  fail(`Playbook 'prototype' time budget ${fmt(budgetSec)} exceeds timers.pilot_budget ${fmt(limit)}`);
}

function readDb<T>(runs: string, read: (db: ReturnType<typeof openDb>) => T): T | undefined {
  try {
    const db = openDb(path.join(runs, DB_FILE));
    try { return read(db); } finally { db.close(); }
  } catch { return undefined; }
}

export function pilotBudgetSec(runs: string): number | undefined {
  const value = readDb(runs, (db) => setting(db, "timers.pilot_budget"));
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  const suffix = text.at(-1);
  const multiplier = suffix === "h" ? 3600 : suffix === "m" ? 60 : suffix === "s" ? 1 : undefined;
  const n = unsigned(multiplier === undefined ? text : text.slice(0, -1).trim());
  return n === undefined ? undefined : n * (multiplier ?? 1);
}

export interface Observed {
  elapsedSec: number;
  budgetSec: number;
  report?: string;
  blocked?: boolean;
  agentGone?: boolean;
  coreDied?: boolean;
  sinceChangeSec: number;
  idleSec: number;
  providerError?: boolean;
  stallSec?: number;
}
export { wellFormed as reportWellFormed, type ErrorShape as Shape };

export function decide(o: Observed): Exit | undefined {
  if (o.report !== undefined) return wellFormed(o.report) ? Exit.ReportReady : Exit.MalformedReport;
  if (o.coreDied) return Exit.CoreDied;
  if (o.elapsedSec >= MAX_SEC) return Exit.HardCap;
  if (o.providerError) return Exit.ProviderError;
  if (o.blocked) return Exit.Blocked;
  if (o.agentGone || o.sinceChangeSec >= (o.stallSec ?? STALL_SEC) || o.idleSec >= IDLE_SEC) return Exit.Stalled;
  if (o.elapsedSec >= o.budgetSec) return Exit.BudgetExceeded;
  return undefined;
}

export class Allowance {
  constructor(readonly sec: number) {}
  extend(sec: number): Allowance { return new Allowance(Math.min(Number.MAX_SAFE_INTEGER, this.sec + sec)); }
}

export function parseExtend(text: string): number {
  return unsigned(text) || fail(`--extend must be a positive integer (got '${text}')`);
}

export function composePromptBody(name: string, task: string): string {
  return `${task}. ${reportAsk(name)}`;
}

export type ProviderError = { kind: "retryable" | "fatal"; reason: string };
export interface Decision { error: ProviderError; exhausted: boolean }
const fatal = (reason: string): ProviderError => ({ kind: "fatal", reason });
const retryable = (reason: string): ProviderError => ({ kind: "retryable", reason });

const FATAL_LINES = [
  ["not logged in", "signed-out"], ["invalid api key", "signed-out"],
  ["oauth token has expired", "signed-out"], ["please run /login", "signed-out"],
  ["credit balance is too low", "billing"], ["claude ai usage limit reached", "quota"],
  ["usage limit reached", "quota"],
] as const;
const API_FATAL = [
  ["authentication_error", "signed-out"], ["oauth token has expired", "signed-out"],
  ["invalid api key", "signed-out"], ["401", "signed-out"], ["insufficient_quota", "quota"],
  ["exceeded your current quota", "quota"], ["credit balance", "billing"],
] as const;
const API_RETRYABLE = [
  ["overloaded", "overloaded"], ["529", "overloaded"], ["rate_limit", "rate-limit"],
  ["rate limit", "rate-limit"], ["429", "rate-limit"], ["timed out", "timeout"],
  ["connection error", "network"], ["econnreset", "network"], ["fetch failed", "network"],
  ["socket hang up", "network"], ["etimedout", "network"], [": 5", "5xx"],
] as const;
const BARE_MARKERS = ["rate limit", "quota", "api key", "credential", "overloaded", "unavailable",
  "timed out", "upstream", "type=", "param="];

function statusError(status: number, text: string): ProviderError {
  switch (status) {
    case 0: return retryable("network");
    case 401: case 403: return fatal(/quota|credit/.test(text) ? "quota" : "signed-out");
    case 402: return fatal("billing");
    case 408: return retryable("timeout");
    case 409: return retryable("conflict");
    case 425: return retryable("too-early");
    case 429: return retryable("rate-limit");
    case 529: return retryable("overloaded");
    default: return status >= 500 && status <= 599 ? retryable("5xx") : fatal("http-error");
  }
}

function stripLead(text: string): [string, boolean, boolean] {
  const prefix = text.startsWith("error: ");
  const rest = prefix ? text.slice(7) : text;
  const match = /^(?:retry budget exhausted|retry failed) after [0-9]+ (?:retries|attempts): /.exec(rest);
  return match ? [rest.slice(match[0].length), true, true] : [rest, false, prefix];
}

function opencodeLine(line: string): Decision | undefined {
  const [rest, exhausted, prefixed] = stripLead(line);
  if (rest.startsWith("couldn't connect") && rest.includes("connection refused")) {
    return { error: retryable("network"), exhausted };
  }
  const status = /^([0-9]{3}) /.exec(rest);
  if (status && (prefixed || BARE_MARKERS.some((marker) => rest.includes(marker)))) {
    return { error: statusError(Number(status[1]), rest), exhausted };
  }
}

function piLine(line: string): Decision | undefined {
  const [rest, exhausted] = stripLead(line);
  const match = /^([0-9]{3}): /.exec(rest) ?? /^[\p{L}\p{N}_.-]{1,24} api error \(([0-9]{3})\)/u.exec(rest);
  if (match) return { error: statusError(Number(match[1]), rest), exhausted };
}

const AGY_STATUS: ReadonlyMap<string, ProviderError> = new Map([
  ["resource_exhausted", retryable("rate-limit")], ["unavailable", retryable("5xx")],
  ["deadline_exceeded", retryable("timeout")], ["internal", retryable("5xx")],
  ["aborted", retryable("conflict")], ["permission_denied", fatal("signed-out")],
  ["unauthenticated", fatal("signed-out")], ["invalid_argument", fatal("http-error")],
  ["not_found", fatal("http-error")], ["failed_precondition", fatal("http-error")],
  ["unknown", fatal("http-error")],
]);

function agyLine(line: string): Decision | undefined {
  const text = line.replace(/^[\s⚠]+/u, "");
  if (text.startsWith("your ai credits balance is too low")) return { error: fatal("billing"), exhausted: false };
  if (text.startsWith("needs sign-in")) return { error: fatal("signed-out"), exhausted: false };
  const match = /^([^ ]+) \(code ([0-9]{1,3})\):(.*)$/u.exec(text);
  if (!match) return;
  const [, name, status, body] = match;
  const error = name === "resource_exhausted" && /credit|quota balance/.test(body!)
    ? fatal("quota") : AGY_STATUS.get(name!);
  const code = Number(status);
  if (error) return { error, exhausted: code === 429 || (code >= 500 && code <= 599) };
}

function claudeLine(line: string): Decision | undefined {
  let error: ProviderError | undefined;
  if (line.startsWith("request timed out")) error = retryable("timeout");
  else if (line.startsWith("api error")) {
    const rest = line.slice(9);
    const fatalHit = API_FATAL.find(([marker]) => rest.includes(marker));
    const retryHit = API_RETRYABLE.find(([marker]) => rest.includes(marker));
    error = fatalHit ? fatal(fatalHit[1]) : retryHit ? retryable(retryHit[1]) : fatal("api-error");
  } else {
    const hit = FATAL_LINES.find(([marker]) => line.startsWith(marker)
      || (marker === "please run /login" && line.includes(marker)));
    if (hit) error = fatal(hit[1]);
  }
  if (error) return { error, exhausted: false };
}

export const TAIL_LINES = 15;
export function classify(shape: ErrorShape | undefined, pane: string): Decision | undefined {
  const hits = lines(pane).filter((line) => line.trim()).slice(-TAIL_LINES).flatMap((line) => {
    const text = line.replace(/^[\s⎿⏺●]+/u, "").toLowerCase();
    const result = shape === "claude" ? claudeLine(text) : shape === "pi" ? piLine(text)
      : shape === "agy" ? agyLine(text) : opencodeLine(text) ?? piLine(text) ?? claudeLine(text);
    return result ? [result] : [];
  });
  return hits.find((decision) => decision.error.kind === "fatal") ?? hits.at(-1);
}

export function parseErrorRecord(text: string): Decision | undefined {
  const fields = text.trim().split(/\s+/u);
  if (fields.length !== 3) return;
  const [kind, code, times] = fields;
  const status = unsigned(code!), attempts = unsigned(times!);
  if (status === undefined || status > 0xffff || attempts === undefined || attempts > 0xffff_ffff) return;
  const error = status === 401 || status === 403 ? fatal("auth-or-quota") : statusError(status, "");
  if (error.kind === "fatal" || kind === "retryable") return { error, exhausted: attempts > 0 };
  if (kind === "fatal") return { error: fatal("harness-fatal"), exhausted: attempts > 0 };
}

export function afterNudge(pane: string): string {
  let cut = -1, offset = 0;
  for (const line of pane.split(/(?<=\n)/u)) {
    offset += line.length;
    if (line.trim().replace(/^[>❯›]+/u, "").trim() === "continue") cut = offset;
  }
  return cut < 0 ? "" : pane.slice(cut);
}

export function withoutLines(ignore: readonly string[], body: string): string {
  return lines(body.replace(/\r?\n$/, "")).filter((line) => !ignore.includes(line.trimEnd())).join("\n");
}

export interface Clock {
  nowSec(): number;
  sleepMs(ms: number): Promise<void> | void;
}
export const sysClock: Clock = { nowSec: () => Math.floor(Date.now() / 1000), sleepMs: (ms) => setTimeout(ms) };
export interface PromptDeps {
  resumeCap(error: ProviderError, exhausted: boolean, retryMax: number): number;
  errorShape(harness: Harness): ErrorShape | undefined;
  clearStub(runs: string, name: string): void;
  writeDeathStub(runs: string, name: string, exit: Exit, tail: string): void;
}
export interface Tuning { pollMs: number; retryBaseMs: number; retryMax: number }
export interface WaitCfg extends Tuning {
  name: string;
  runsDir: string;
  report: string;
  worktree?: string;
  budgetSec: number;
  harness?: ErrorShape;
  journal(kind: string, payload: JsonValue): void;
}

const side = (runs: string, name: string, ext: string) => path.join(runs, `.${name}.${ext}`);
export const errorPath = (runs: string, name: string): string => side(runs, name, "error");
const message = (err: unknown) => err instanceof Error ? err.message : String(err);
function read(p: string): string | undefined {
  try { return fs.readFileSync(p, "utf8"); } catch { return undefined; }
}
const readNumber = (p: string) => unsigned(read(p)?.trim() ?? "");
function remove(p: string): void { try { fs.unlinkSync(p); } catch { /* best effort */ } }
function writeAtomic(p: string, text: string): void {
  const tmp = p.slice(0, -path.extname(p).length) + ".tmp";
  try { fs.writeFileSync(tmp, text); fs.renameSync(tmp, p); } catch { /* best effort */ }
}
function diffHash(worktree?: string): string {
  if (worktree === undefined) return "";
  const hash = createHash("sha256");
  for (const args of [["status", "--porcelain"], ["diff", "HEAD"]]) {
    const result = spawnSync("git", ["-C", worktree, ...args], { maxBuffer: Infinity });
    if (result.stdout) hash.update(result.stdout).update("\0");
  }
  return hash.digest("hex");
}

async function agentState(herdr: HerdrClient, name: string): Promise<{ status?: string; pane?: string }> {
  try {
    const reply = await herdr.agentGet(name);
    if (reply.errorCode() === "agent_not_found" || reply.errorCode() === "not_found") return { status: "gone" };
    const result = JSON.parse(reply.body)?.result;
    const agent = result?.agent ?? result;
    const status = agent?.agent_status ?? agent?.status;
    return { status: typeof status === "string" ? status : undefined,
      pane: typeof agent?.pane_id === "string" ? agent.pane_id : undefined };
  } catch { return {}; }
}
function agentOpen(runs: string, name: string): boolean {
  return readDb(runs, (db) => db.prepare("SELECT 1 FROM agent WHERE name = ? AND ended_ms IS NULL LIMIT 1")
    .get(name) !== undefined) ?? false;
}

export async function paneTailBlock(herdr: HerdrClient, runs: string, name: string): Promise<string> {
  const head = `WATCHDOG pane tail ${name}`;
  const pane = (await agentState(herdr, name)).pane ?? readDb(runs, (db) => db.prepare(
    "SELECT pane_id FROM agent WHERE name = ? ORDER BY started_ms DESC LIMIT 1").get(name)?.pane_id);
  if (typeof pane !== "string") return `${head}\npane read failed: no pane known for '${name}'`;
  try {
    const reply = await herdr.paneRead(pane, 40);
    return `${head}\n${reply.ok ? reply.body.trimEnd() : `pane read failed: ${reply.errorCode() ?? "herdr error"}`}`;
  } catch (err) { return `${head}\npane read failed: ${message(err)}`; }
}

async function providerVerdict(
  herdr: HerdrClient, cfg: WaitCfg, pane: string | undefined, since: number,
  nudged: boolean, working: boolean, ignore: readonly string[],
): Promise<[Decision, string] | undefined> {
  const file = errorPath(cfg.runsDir, cfg.name);
  const text = read(file);
  if (text !== undefined) {
    let mtime;
    try { mtime = Math.floor(fs.statSync(file).mtimeMs / 1000); } catch { /* file vanished */ }
    if (mtime !== undefined && mtime < since) remove(file);
    else {
      const decision = parseErrorRecord(text);
      if (!decision) remove(file);
      else if (!working || (decision.error.kind === "fatal" && decision.error.reason !== "api-error")) return [decision, ""];
    }
  }
  if (working || pane === undefined) return;
  const reply = await herdr.paneRead(pane, 60).catch(() => undefined);
  if (reply?.ok) {
    const decision = classify(cfg.harness, nudged ? afterNudge(reply.body) : withoutLines(ignore, reply.body));
    if (decision) return [decision, reply.body];
  }
}

export async function wait(herdr: HerdrClient, clock: Clock, cfg: WaitCfg, deps: Pick<PromptDeps, "resumeCap">): Promise<Exit> {
  const { runsDir: runs, name } = cfg;
  const [budget, grace, auto, nudged, elapsedFile, retry, escalated] =
    ["budget", "grace", "autoext", "nudged", "elapsed", "provider_retry", "escalated"].map((ext) => side(runs, name, ext)) as
      [string, string, string, string, string, string, string];
  const base = Math.max(1, cfg.budgetSec);
  let allowance = readNumber(budget) ?? base;
  writeAtomic(budget, `${allowance}\n`);
  const start = Math.max(0, clock.nowSec() - (readNumber(elapsedFile) ?? 0));
  let lastChange = clock.nowSec(), idleSince: number | undefined, fingerprint = "";
  let lastAutoHash = diffHash(cfg.worktree);
  let attempt = (readNumber(retry) ?? 0) >>> 0;
  const stall = readDb(runs, (db) => Math.max(1, Math.ceil(stallSec(db))));
  let ignore = lines((read(escalated) ?? "").replace(/\r?\n$/, ""));
  if (ignore.length === 1 && ignore[0] === "") ignore = [];
  for (;;) {
    const now = clock.nowSec(), elapsed = Math.max(0, now - start);
    writeAtomic(elapsedFile, `${elapsed}\n`);
    const report = read(cfg.report);
    const { status, pane } = await agentState(herdr, name);
    const hash = diffHash(cfg.worktree);
    const tail = pane === undefined ? undefined : await herdr.paneRead(pane, TAIL_LINES).catch(() => undefined);
    const fp = `${status ?? "?"}|${hash}|${tail?.ok ? tail.body : ""}`;
    const working = status === "working";
    if (fp !== fingerprint || working) lastChange = now;
    fingerprint = fp;
    idleSince = status === "idle" || status === "done" ? idleSince ?? now : undefined;
    const o: Observed = {
      elapsedSec: elapsed, budgetSec: allowance, report, blocked: status === "blocked",
      agentGone: status === "gone", coreDied: status === "gone" && agentOpen(runs, name),
      sinceChangeSec: Math.max(0, now - lastChange), idleSec: Math.max(0, now - (idleSince ?? now)), stallSec: stall,
    };
    const verdictFor = (omit: readonly string[]) => providerVerdict(herdr, cfg, pane, start, attempt > 0, working, omit);
    let verdict = await verdictFor(ignore);
    const earlyExit = decide(o);
    if (!verdict && ignore.length && (earlyExit === Exit.Stalled || earlyExit === Exit.Blocked)) {
      verdict = await verdictFor([]);
    }
    o.providerError = verdict !== undefined;
    if (report === undefined && !fs.existsSync(nudged) && elapsed * 100 >= allowance * 80) {
      const warning = `Time check: you are past 80% of this task's time budget. Wrap up now: finish the current step, commit your work, and write ${cfg.report} (via a temp file + rename) with what is done plus a Blockers section for the rest. Reply only the path.`;
      await herdr.agentPrompt(name, warning).catch(() => undefined);
      writeAtomic(nudged, "");
    }
    const exit = decide(o);
    if (exit === undefined) await clock.sleepMs(cfg.pollMs);
    else if (exit === Exit.BudgetExceeded) {
      const room = Math.max(0, MAX_SEC - allowance);
      const quarter = Math.max(1, Math.floor(base / 4));
      if (readNumber(grace) === undefined && o.sinceChangeSec <= Math.floor(2 * cfg.pollMs / 1000) + 1 && room > 0) {
        allowance += Math.min(quarter, room);
        writeAtomic(grace, "1\n");
      } else {
        const used = readNumber(auto) ?? 0;
        const step = Math.min(quarter, Math.max(0, Math.floor(base / 2) - used), room);
        if (step === 0 || !hash || hash === lastAutoHash) return exit;
        lastAutoHash = hash;
        allowance += step;
        writeAtomic(auto, `${used + step}\n`);
      }
      writeAtomic(budget, `${allowance}\n`);
    } else if (exit === Exit.ProviderError && verdict) {
      const [decision, text] = verdict;
      const { error, exhausted } = decision;
      remove(errorPath(runs, name));
      attempt++;
      if (attempt > deps.resumeCap(error, exhausted, cfg.retryMax)) {
        cfg.journal("provider_escalate", { reason: error.reason, retryable: error.kind === "retryable",
          retries: attempt - 1, harness_exhausted: exhausted });
        remove(retry);
        if (text) {
          const all = [...new Set([...ignore, ...lines(text).map((line) => line.trimEnd())].filter((line) => line.trim()))];
          writeAtomic(escalated, all.map((line) => line + "\n").join(""));
        }
        return exit;
      }
      const delay = cfg.retryBaseMs * 2 ** Math.min(attempt - 1, 20);
      cfg.journal("provider_retry", { attempt, reason: error.reason, delay_ms: delay, harness_exhausted: exhausted });
      writeAtomic(retry, `${attempt}\n`);
      remove(escalated);
      ignore = [];
      await clock.sleepMs(delay);
      await herdr.agentPrompt(name, "continue").catch(() => undefined);
      lastChange = clock.nowSec();
      idleSince = undefined;
    } else {
      remove(retry);
      return exit;
    }
  }
}

function archiveReport(runs: string, name: string): string | undefined {
  const report = path.join(runs, `${name}.md`);
  try {
    const ts = Math.max(0, Math.floor(fs.statSync(report).mtimeMs / 1000));
    let dest = path.join(runs, `${name}.${ts}.md`);
    for (let n = 1; fs.existsSync(dest); n++) dest = path.join(runs, `${name}.${ts}-${n}.md`);
    fs.renameSync(report, dest);
    return dest;
  } catch { return undefined; }
}

function lookup(runs: string, name: string, deps: PromptDeps): Pick<WaitCfg, "worktree" | "harness"> {
  return readDb(runs, (db) => {
    const repo = db.prepare(`SELECT p.repo_path FROM agent a JOIN project p ON p.id = a.project_id
      WHERE a.name = ? AND a.ended_ms IS NULL`).get(name)?.repo_path;
    const key = db.prepare(`SELECT k.harness FROM agent a JOIN kind k ON k.name = a.kind
      WHERE a.name = ? AND a.ended_ms IS NULL`).get(name)?.harness;
    const harness = typeof key === "string" ? getHarness(db, key) : undefined;
    return { worktree: typeof repo === "string" ? path.join(path.dirname(repo), ".wt", name) : undefined,
      harness: harness ? deps.errorShape(harness) : undefined };
  }) ?? {};
}

const envUInt = (name: string) => unsigned(process.env[name] ?? "");
export function tuningFromEnv(): Tuning {
  return { pollMs: envUInt("PROMPT_WORKER_POLL_MS") ?? 5000, retryBaseMs: envUInt("PROMPT_WORKER_RETRY_BASE_MS") ?? 60000,
    retryMax: (envUInt("PROMPT_WORKER_RETRY_MAX") ?? 4) >>> 0 };
}
function verifyBrief(runs: string, brief: string, exit: number): BriefOk {
  try {
    const ok = checkBrief(brief, envUInt("PROMPT_WORKER_BUDGET_SEC"), playbooksDir(runs));
    checkPilotBudget(brief, ok.budgetSec, pilotBudgetSec(runs));
    return ok;
  } catch (err) { throw new CliError(exit, message(err)); }
}

export async function promptRun(
  herdr: HerdrClient, clock: Clock, runs: string, args: readonly string[], tuning: Tuning, deps: PromptDeps,
): Promise<string> {
  const usage = () => new CliError(EXIT_USAGE, 'usage: worker prompt <name> "<brief>" [--budget SEC] | <name> --resume [--extend SEC] | --check-brief <brief> (flags may come before or after <name>)');
  const positional: string[] = [];
  let budget: number | undefined, extend: number | undefined, resume = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--resume") resume = true;
    else if (arg === "--budget" || arg === "--extend") {
      const value = args[++i];
      if (value === undefined) throw usage();
      let n;
      try { n = parseExtend(value); } catch (err) { throw new CliError(EXIT_USAGE, message(err)); }
      if (arg === "--budget") budget = n; else extend = n;
    } else if (!arg.startsWith("--") && positional.length < 2) positional.push(arg);
    else throw usage();
  }
  const [name, brief] = positional;
  if (name === undefined || (brief !== undefined) === resume) throw usage();
  const report = path.join(runs, `${name}.md`);
  if (resume && !agentOpen(runs, name) && !fs.existsSync(report) && (await agentState(herdr, name)).status === "gone") {
    throw new CliError(EXIT_USAGE, `no worker named '${name}': nothing to resume`);
  }
  try { fs.mkdirSync(runs, { recursive: true }); } catch { /* best effort */ }
  deps.clearStub(runs, name);
  const budgetFile = side(runs, name, "budget");
  let briefBudget: number | undefined;
  if (brief !== undefined) {
    const ok = verifyBrief(runs, brief, EXIT_USAGE);
    for (const warning of ok.warnings) console.error(warning);
    briefBudget = ok.budgetSec;
    for (const ext of ["budget", "grace", "autoext", "nudged", "elapsed", "provider_retry", "error", "escalated", "playbook"]) {
      remove(side(runs, name, ext));
    }
    const archived = archiveReport(runs, name);
    const { landing, body } = await promptLanded(herdr, name, composePromptBody(name, brief));
    if (body !== null) { try { fs.writeFileSync(side(runs, name, "submit.log"), body); } catch { /* best effort */ } }
    if (landing.kind !== "landed") {
      if (archived && !fs.existsSync(report)) { try { fs.renameSync(archived, report); } catch { /* best effort */ } }
      if (landing.kind === "blocked") {
        watchdogCase(runs, name, 5);
        throw new CliError(5, `WATCHDOG exit=5 blocked before the brief | name=${name}`);
      }
      throw new CliError(1, `the brief did not land | name=${name} | ${landing.cause}`);
    }
  }
  if (extend !== undefined) {
    const cur = readNumber(budgetFile);
    if (cur === undefined) throw new CliError(EXIT_USAGE, `no persisted budget for '${name}'`);
    writeAtomic(budgetFile, `${new Allowance(cur).extend(extend).sec}\n`);
    console.error(`WATCHDOG extend +${extend}s`);
  }
  const exit = await wait(herdr, clock, {
    ...tuning, ...lookup(runs, name, deps), name, runsDir: runs, report, budgetSec: budget ?? briefBudget ?? DEFAULT_BUDGET_SEC,
    journal(kind, payload) {
      try {
        const journal = SqliteJournal.open(path.join(runs, DB_FILE));
        try { journal.appendEvent(`worker:${name}`, new EventRecord(0, Date.now(), kind, JSON.stringify(payload))); }
        finally { journal.close(); }
      } catch (err) { console.error(`warning: cannot record ${kind} in the journal: ${message(err)}`); }
    },
  }, deps);
  if (exit === Exit.ReportReady) return report;
  if ([Exit.Stalled, Exit.BudgetExceeded, Exit.Blocked, Exit.ProviderError, Exit.CoreDied].includes(exit)) {
    const tail = await paneTailBlock(herdr, runs, name);
    console.error(tail);
    deps.writeDeathStub(runs, name, exit, tail);
  }
  watchdogCase(runs, name, exit);
  if (exit === Exit.MalformedReport) {
    throw new CliError(exit, `WATCHDOG exit=${exit} | name=${name} | ${reportRefusal({ name, report, text: read(report) ?? "" })}`);
  }
  throw new CliError(exit, `WATCHDOG exit=${exit} | name=${name}`);
}

export function installPrompt(deps: PromptDeps, workerSpawnCli: CommandRun,
  registerCleanup: (daemon: Pick<DaemonHost, "registerVerb">) => void): Install {
  return (cli, daemon) => {
    cli.register({ name: "worker", help: "spawn | prompt --check-brief | cleanup | stop", run: async (env, args) => {
      const usage = () => new CliError(EXIT_USAGE, 'usage: worker prompt <name> "<brief>" | prompt <name> --resume (or --resume <name>) | prompt --check-brief <brief> | worker cleanup <name> [--allow-dirty] | worker stop <name>');
      const verb = args[0];
      if (verb === "prompt") {
        if (args[1] === "--check-brief") {
          if (args[2] === undefined) throw usage();
          const ok = verifyBrief(env.runsDir, args[2], 1);
          return [...ok.warnings, ok.line()].join("\n");
        }
        return promptRun(new CliHerdr(), sysClock, env.runsDir, args.slice(1), tuningFromEnv(), deps);
      }
      if (verb === "spawn") return workerSpawnCli(env, args.slice(1));
      if (verb === "cleanup" || verb === "stop") {
        const name = args[1];
        if (name === undefined) throw usage();
        return JSON.stringify(await rpcCall(env, `worker.${verb}`, {
          name, allow_dirty: verb === "cleanup" && args.slice(2).includes("--allow-dirty"),
        }));
      }
      throw usage();
    } });
    if (daemon) registerCleanup(daemon);
  };
}
