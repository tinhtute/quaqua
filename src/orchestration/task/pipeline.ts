import { z } from "zod";
import type { ActivityRequest, ActivityResult, StepDecision, Workflow, WorkflowContext, WorkflowEvent } from "../../core/engine/index.js";
import { isNoChanges, PASSING_LEVELS, reportField, stringField, verifiedLineAsk } from "./worker_flow.js";
import { outcomeWord } from "./report_contract.js";

export const PIPELINE_KIND = "pipeline";
export const TIMEOUT = 10;
export const PROMPT_FAILED = 12;
export const REJECTED = 1;
export const BLOCK_UNFINISHED = 5;
export const BLOCK_PLAN_READY = 14;
export const BLOCK_BAD_REVIEW = 6;
export const BLOCK_BAD_SHA = 7;
export const BLOCK_SHA_MOVED = 8;
export const BLOCK_NOT_VERIFIED = 13;
export const BLOCK_MERGE_REFUSED = 4;

export interface PipelineInput {
  task: string;
  builder_kind: string;
  reviewer_kind: string;
  brief: string;
  repo: string;
  branch: string;
  integ: string;
  runs_dir: string;
  pane: string;
  project_id: number | null;
  task_id: number | null;
  check: string | null;
  plan: boolean;
  max_rounds: number;
  timeout_ms: number;
}

const required = ["task", "builder_kind", "reviewer_kind", "brief", "repo", "branch", "integ", "runs_dir"] as const;
const requiredSet = new Set<string>(required);

export const PipelineInputSchema = z.object({
  task: z.string(),
  builder_kind: z.string(),
  reviewer_kind: z.string(),
  brief: z.string(),
  repo: z.string(),
  branch: z.string(),
  integ: z.string(),
  runs_dir: z.string(),
  pane: z.string().default(""),
  project_id: z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).nullable().default(null),
  task_id: z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).nullable().default(null),
  check: z.string().nullable().default(null),
  plan: z.boolean().default(false),
  max_rounds: z.number().int().min(0).max(0xffffffff).default(2),
  timeout_ms: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(14_400_000),
});

export function pipelineInput(value: unknown): PipelineInput {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("expected pipeline input object");
  }
  const parsed = PipelineInputSchema.safeParse(value);
  if (!parsed.success) {
    const key = parsed.error.issues[0]?.path[0];
    if (typeof key === "string" && requiredSet.has(key)) {
      throw new Error(`missing string argument '${key}'`);
    }
    throw new Error("invalid pipeline options");
  }
  return parsed.data;
}

type Stage = "armed" | "plan" | "build" | "spawn_review" | "review" | "fix" | "gate" | "merge" | "blocked";
type BlockKind = "restart" | "plan" | "rounds_exhausted" | "moved" | "hold";
interface Blocked { from: Stage; kind: BlockKind; code: number; reason: string; moved_to: string | null }

export interface PipelineState {
  input: PipelineInput;
  stage: Stage;
  armed: boolean;
  prompted: boolean;
  report_seen: boolean;
  reading: boolean;
  seq: number;
  report: string;
  pending: [string, string] | null;
  deadline_gen: number;
  merge_fixes: number;
  round: number;
  claimed: string | null;
  candidate: string | null;
  reviewed: string | null;
  review_path: string;
  findings: number;
  blocked: Blocked | null;
  plan_report: string | null;
  adopt_tip: boolean;
}

export interface PipelineOutput {
  status: "merged" | "no_changes" | "disputed" | "held" | "cancelled";
  rounds: number;
  candidate_sha: string | null;
  merge_sha: string | null;
}

export interface ReviewContract {
  disputes(text: string): boolean;
  parseVerdict(text: string): number;
  verdictAsk(): string;
}

type Decision = StepDecision<PipelineOutput>;
const CONTINUE: Decision = { kind: "Continue" };

export function newPipelineState(input: PipelineInput): PipelineState {
  return { input: { ...input }, stage: "armed", armed: false, prompted: false, report_seen: false, reading: false,
    seq: 0, report: "", pending: null, deadline_gen: 0, merge_fixes: 0, round: 0,
    claimed: null, candidate: null, reviewed: null, review_path: "", findings: 0, blocked: null,
    plan_report: null, adopt_tip: false };
}

export function builderName(input: PipelineInput): string { return `${input.task}-b`; }
export function reviewerName(input: PipelineInput, round: number): string { return `${input.task}-r${round}`; }

function activity(id: string, request: ActivityRequest): Decision {
  return { kind: "ScheduleActivity", id, activity: request };
}

function done(status: PipelineOutput["status"], s: PipelineState, mergeSha: string | null = null): Decision {
  return { kind: "Complete", output: { status, rounds: s.round, candidate_sha: s.reviewed ?? s.candidate, merge_sha: mergeSha } };
}

function block(s: PipelineState, from: Stage, kind: BlockKind, code: number, reason: string, movedTo: string | null = null): Decision {
  s.stage = "blocked";
  s.reading = false;
  s.blocked = { from, kind, code, reason, moved_to: movedTo };
  return { kind: "PauseForApproval", reason: `blocked ${code}: ${reason}` };
}

function nextReport(s: PipelineState, tag: string): string {
  s.report = `${s.input.runs_dir.replace(/\/+$/, "")}/${s.input.task}.${tag}.a${++s.seq}.md`;
  return s.report;
}

function enterPrompt(s: PipelineState, stage: Stage, to: string, task: string): Decision {
  s.stage = stage;
  s.prompted = s.report_seen = s.reading = false;
  s.pending = [to, task];
  return activity(`arm-${s.seq}`, { ReportFile: { Exists: { path: s.report } } });
}

function enterPlan(s: PipelineState): Decision {
  const report = nextReport(s, "plan");
  return enterPrompt(s, "plan", builderName(s.input),
    `${s.input.brief}\n\nPipeline phase: PLAN. Write no code and make no commit. Write your plan to ${report} and stop; the Lead approves it before the build. A wrong premise is disputed under '## Challenge' with evidence.`);
}

function enterBuild(s: PipelineState): Decision {
  const report = nextReport(s, "build");
  const i = s.input;
  const plan = s.plan_report === null ? "" : ` Follow the approved plan in ${s.plan_report}.`;
  return enterPrompt(s, "build", builderName(i),
    `${i.brief}\n\nPipeline phase: BUILD.${plan} Commit on branch ${i.branch} (repo ${i.repo}). Write your report to ${report}. End it with ${verifiedLineAsk()}. A wrong premise is disputed under '## Challenge' with evidence; a task already satisfied says 'Outcome: NO_CHANGES'.`);
}

function enterReview(s: PipelineState, round: number): Decision {
  s.round = round;
  s.reviewed = s.candidate;
  s.stage = "spawn_review";
  return activity(`spawn-review-${round}`, { Herdr: { Spawn: {
    name: reviewerName(s.input, round), kind: s.input.reviewer_kind, repo: s.input.repo, approve_kinds: [],
  } } });
}

function beginReview(s: PipelineState, contract: ReviewContract): Decision {
  const { input: i, round } = s;
  const report = nextReport(s, `r${round}`);
  return enterPrompt(s, "review", reviewerName(i, round),
    `Pipeline phase: REVIEW (round ${round}) of task '${i.task}'.\nReview exactly commit ${s.reviewed ?? ""} on branch ${i.branch} (repo ${i.repo}); do not edit code; run the checks the brief names in the foreground.\nBrief:\n${i.brief}\n\nWrite your report to ${report}. Tag each finding under '## Findings' as '- [critical|major|minor|trivial] <finding>'. ${contract.verdictAsk()} Dispute a wrong premise under '## Challenge'; leave the section out when nothing is disputed.`);
}

function enterFix(s: PipelineState): Decision {
  const report = nextReport(s, `fix${s.round}`);
  return enterPrompt(s, "fix", builderName(s.input),
    `Pipeline phase: FIX (after review round ${s.round}). Resolve the ${s.findings} blocking findings in ${s.review_path} on branch ${s.input.branch}; commit each fix; a wrong finding is disputed under '## Challenge'. Write your report to ${report} and end it with ${verifiedLineAsk()}.`);
}

function enterMergeFix(s: PipelineState, why: string): Decision {
  const report = nextReport(s, `mfix${++s.merge_fixes}`);
  const { branch, integ } = s.input;
  return enterPrompt(s, "fix", builderName(s.input),
    `Pipeline phase: FIX (merge refused). Merging ${branch} into ${integ} failed: ${why}. Bring ${branch} up to date with ${integ} (resolve conflicts, make the check pass), commit, and write your report to ${report}; end it with ${verifiedLineAsk()}.`);
}

function enterGate(s: PipelineState): Decision {
  s.stage = "gate";
  return activity("gate-tip", { Git: "CurrentSha" });
}

const titles: Record<Stage, string> = {
  armed: "Armed", plan: "Plan", build: "Build", spawn_review: "SpawnReview",
  review: "Review", fix: "Fix", gate: "Gate", merge: "Merge", blocked: "Blocked",
};

function readIfReady(s: PipelineState): Decision {
  if (!["plan", "build", "review", "fix"].includes(s.stage) || !s.prompted || !s.report_seen || s.reading) return CONTINUE;
  s.reading = true;
  return activity(`read-${titles[s.stage]}-${s.seq}`, { ReportFile: { Read: { path: s.report } } });
}

function reopen(s: PipelineState, ctx: WorkflowContext, contract: ReviewContract): Decision {
  ctx.scheduleTimer(`deadline-${++s.deadline_gen}`, s.input.timeout_ms);
  const b = s.blocked;
  s.blocked = null;
  switch (b?.kind) {
    case "restart":
      switch (b.from) {
        case "plan": return enterPlan(s);
        case "build": return enterBuild(s);
        case "fix": return enterFix(s);
        case "review": return beginReview(s, contract);
        case "spawn_review": return enterReview(s, Math.max(s.round, 1));
        default: return enterGate(s);
      }
    case "plan": return enterBuild(s);
    case "rounds_exhausted":
      s.input.max_rounds = Math.max(s.input.max_rounds, s.round + 1);
      return enterFix(s);
    case "moved":
      s.candidate = b.moved_to ?? s.candidate;
      s.input.max_rounds = Math.max(s.input.max_rounds, s.round + 1);
      return enterReview(s, s.round + 1);
    case "hold": return done("held", s);
    default: return CONTINUE;
  }
}

function unfinished(text: string): string | null {
  const [outcome] = (outcomeWord(text) ?? "").split(/\s+/);
  if (["BLOCKED", "DISPUTED", "REOPEN_REQUEST", "DEPENDENCY_REQUEST"].includes(outcome ?? "")) return `the report ends in ${outcome}`;
  let blockers = false;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith("## ")) blockers = t.slice(3).toLowerCase() === "blockers";
    else if (blockers && t && t.toLowerCase() !== "none") return "the report lists blockers";
  }
  return null;
}

const severities = ["trivial", "minor", "major", "critical"];

function blockingFindings(brief: string, report: string, count: number): number {
  const threshold = severities.indexOf(reportField(brief, "Must fix:").split(/\s+/)[0]?.toLowerCase() ?? "");
  let findings = false;
  let tagged = 0;
  let blocking = 0;
  for (const line of report.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith("## ")) findings = t.slice(3).toLowerCase() === "findings";
    else if (findings) {
      const severity = severities.indexOf(t.match(/^- \[([^\]]*)\]/)?.[1]?.toLowerCase() ?? "");
      if (severity >= 0) {
        tagged++;
        if (severity >= (threshold < 0 ? 2 : threshold)) blocking++;
      }
    }
  }
  return blocking + Math.max(0, count - tagged);
}

function fullSha(sha: string): boolean { return /^[a-f\d]{40}$/i.test(sha); }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function onReport(s: PipelineState, content: string, contract: ReviewContract): Decision {
  s.reading = false;
  if (contract.disputes(content)) return done("disputed", s);
  const from = s.stage;
  if (from === "review") {
    let verdict: number;
    try { verdict = contract.parseVerdict(content); } catch (error) {
      return block(s, from, "restart", BLOCK_BAD_REVIEW, message(error));
    }
    s.review_path = s.report;
    s.findings = blockingFindings(s.input.brief, content, verdict);
    if (!s.findings) return enterGate(s);
    if (s.round >= s.input.max_rounds) {
      return block(s, from, "rounds_exhausted", BLOCK_UNFINISHED,
        `review rounds exhausted (${s.round} rounds, ${s.findings} blocking findings remain)`);
    }
    return enterFix(s);
  }
  const why = unfinished(content);
  if (why !== null) return block(s, from, "restart", BLOCK_UNFINISHED, why);
  if (from === "plan") {
    s.plan_report = s.report;
    return block(s, from, "plan", BLOCK_PLAN_READY, `plan-ready: approve ${s.report} then resume: quaqua pipeline --resume ${s.input.task}`);
  }
  if (from === "build" && isNoChanges(outcomeWord(content) ?? "")) s.adopt_tip = true;
  else {
    const [level = "", sha = ""] = reportField(content, "Verified:").split(/\s+/);
    if (!PASSING_LEVELS.includes(level)) return block(s, from, "restart", BLOCK_NOT_VERIFIED, `no passing Verified level (got '${level}')`);
    if (!fullSha(sha)) return block(s, from, "restart", BLOCK_BAD_SHA, `'${sha}' is not a full 40-hex candidate sha`);
    s.claimed = sha;
  }
  return activity(`bind-${s.seq}`, { Git: "CurrentSha" });
}

function onActivity(s: PipelineState, id: string, result: ActivityResult, contract: ReviewContract): Decision {
  const file = result !== "Unknown" && "ReportFile" in result ? result.ReportFile : "Written";
  const herdr = result !== "Unknown" && "Herdr" in result ? result.Herdr : "Unknown";
  const git = result !== "Unknown" && "Git" in result ? result.Git : null;
  const kind = id.split("-")[0];
  switch (kind) {
    case "arm": {
      if (file !== "Written" && "Exists" in file && file.Exists) {
        const pending = s.pending;
        s.pending = null;
        return pending ? activity(`prompt-${s.seq}`, { Herdr: { Prompt: { name: pending[0], task: pending[1] } } }) : CONTINUE;
      }
      const detail = file !== "Written" && "ArmFailed" in file ? `: ${file.ArmFailed}` : "";
      return block(s, s.stage, "restart", BLOCK_UNFINISHED, `the report watcher could not be armed${detail}`);
    }
    case "prompt":
      if (herdr !== "Unknown" && "Prompted" in herdr) {
        s.prompted = true;
        return readIfReady(s);
      }
      return block(s, s.stage, "restart", PROMPT_FAILED, herdr !== "Unknown" && "PromptFailed" in herdr
        ? herdr.PromptFailed.cause : "herdr did not take the prompt");
    case "spawn":
      if (herdr !== "Unknown" && "Spawned" in herdr) return beginReview(s, contract);
      return block(s, "spawn_review", "restart", BLOCK_UNFINISHED, herdr !== "Unknown" && "SpawnFailed" in herdr
        ? `the reviewer could not be spawned: ${herdr.SpawnFailed.cause}` : "the reviewer could not be spawned");
    case "read":
      return file !== "Written" && "Content" in file ? onReport(s, file.Content, contract)
        : block(s, s.stage, "restart", BLOCK_UNFINISHED, "the report could not be read");
    case "bind":
    case "gate": {
      if (!git || !("Sha" in git)) break;
      const [tip = "", base = ""] = git.Sha.trim().split(/\s+/);
      const { stage, input: { branch } } = s;
      const adopting = s.adopt_tip;
      if (kind === "bind") s.adopt_tip = false;
      if (!fullSha(tip)) return block(s, stage, "restart", BLOCK_BAD_SHA, `cannot read the tip of ${branch}`);
      if (kind === "bind") {
        const claimed = s.claimed ?? "";
        if (!adopting && tip.toLowerCase() !== claimed.toLowerCase()) {
          return block(s, stage, "restart", BLOCK_BAD_SHA, `claimed sha ${claimed} is not the tip ${tip} of ${branch}`);
        }
        if (tip.toLowerCase() === base.toLowerCase()) return done("no_changes", s);
        s.candidate = tip;
        return enterReview(s, stage === "fix" ? s.round + 1 : 1);
      }
      const reviewed = s.reviewed ?? "";
      if (tip.toLowerCase() !== reviewed.toLowerCase()) {
        return block(s, "review", "moved", BLOCK_SHA_MOVED,
          `acceptance refused: ${branch} moved after review (reviewed ${reviewed}, tip now ${tip})`, tip);
      }
      s.stage = "merge";
      return activity("merge", { Git: { Merge: { branch: reviewed } } });
    }
    case "merge": {
      if (git && "Merged" in git) return done("merged", s, git.Merged.sha);
      if (git && "Sha" in git) {
        const [code] = git.Sha.split(":", 1).map((part) => part.trim());
        if ((code === "merge_conflict" || code === "check_failed") && s.merge_fixes < s.input.max_rounds) {
          return enterMergeFix(s, git.Sha);
        }
        return block(s, "gate", code === "base_broken" ? "hold" : "restart", BLOCK_MERGE_REFUSED, git.Sha);
      }
      break;
    }
    default: return CONTINUE;
  }
  return block(s, s.stage === "merge" ? "gate" : s.stage, "restart", BLOCK_UNFINISHED, "git returned an unexpected result");
}

function reportName(path: string): string | undefined {
  return path.split("/").filter((part) => part && part !== ".").at(-1);
}

export class PipelineFlow implements Workflow<PipelineState, PipelineOutput, PipelineInput> {
  constructor(private readonly contract: ReviewContract) {}

  step(s: PipelineState, ctx: WorkflowContext, event?: WorkflowEvent): Decision {
    if (!event && !s.armed) {
      s.armed = true;
      return { kind: "ScheduleTimer", id: `deadline-${s.deadline_gen}`, durationMs: s.input.timeout_ms };
    }
    switch (event?.kind) {
      case "Signal":
        if (event.source === "pipeline") {
          if (event.name === "start" && s.stage === "armed") return s.input.plan ? enterPlan(s) : enterBuild(s);
          if (event.name === "resume") {
            const payload = event.payload as { rounds?: unknown } | null | undefined;
            const rounds = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).safeParse(payload?.rounds);
            if (rounds.success) s.input.max_rounds = Math.min(0xffffffff, Math.max(1, rounds.data));
            if (s.stage === "blocked") return reopen(s, ctx, this.contract);
          }
          if (event.name === "cancel") return done("cancelled", s);
        }
        if (event.source === "report" && event.name === "appeared") {
          const name = reportName(stringField(event.payload, "path") ?? "");
          if (name !== undefined && name !== ".." && name === reportName(s.report)) {
            s.report_seen = true;
            return readIfReady(s);
          }
        }
        break;
      case "ApprovalResolved":
        if (s.stage !== "blocked") break;
        if (!event.approved) return { kind: "Fail", code: REJECTED, reason: event.reason ?? "blocked gate aborted" };
        return reopen(s, ctx, this.contract);
      case "TimerFired":
        if (s.stage === "blocked" || event.id !== `deadline-${s.deadline_gen}`) break;
        return { kind: "Fail", code: TIMEOUT, reason: `pipeline unfinished at the deadline (stage ${titles[s.stage]})` };
      case "ActivityCompleted": return onActivity(s, event.id, event.result, this.contract);
    }
    return CONTINUE;
  }
}
