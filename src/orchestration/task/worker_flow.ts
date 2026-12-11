import { readFile } from "node:fs/promises";
import { type Activity, ActivityError, type ActivityRequest, type ActivityResult } from "../../core/engine/activity.js";
import type { StepDecision, Workflow, WorkflowContext, WorkflowEvent } from "../../core/engine/workflow.js";
import { type HerdrClient, promptLanded } from "../herdr/index.js";
import { outcomeWord } from "./report_contract.js";

export const WORKER_KIND = "worker_flow";
export const WORKER_VERB = "task.start";
export const WORKER_TIMEOUT_MS = 2_700_000;
export const PASSING_LEVELS: readonly string[] = ["unit-test-verified", "type-check-only", "review-clean"];

const UNVERIFIED = 13;

export interface WorkerInput {
  name: string;
  kind: string;
  prompt: string;
  report: string;
  timeout_ms: number;
}

export interface WorkerState {
  input: WorkerInput;
  armed: boolean;
  phase: "Armed" | "Prompting" | "Working" | "Reading";
  report_seen: boolean;
  status: string | null;
}

export interface WorkerOutput {
  outcome: "verified" | "no_changes";
  candidate_sha: string | null;
}

type Decision = StepDecision<WorkerOutput>;

export function newWorkerState(input: WorkerInput): WorkerState {
  return { input, armed: false, phase: "Armed", report_seen: false, status: null };
}

export function outcomeOf(code: number): string {
  switch (code) {
    case 10: return "timeout";
    case 11: return "blocked";
    case 12: return "prompt_failed";
    case 13: return "unverified";
    case 14: return "reported_blocked";
    case 15: return "reopen_request";
    case 16: return "dependency_request";
    default: return "failed";
  }
}

export function reportField(text: string, key: string): string {
  return text.split(/\r?\n/).find((line) => line.startsWith(key))?.slice(key.length).trim() ?? "";
}

export function stringField(value: unknown, key: string): string | null {
  if (value === null || typeof value !== "object") return null;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : null;
}

export function verifiedLineAsk(): string {
  return "`Verified: <level> <full 40-hex sha of your last commit>` where <level> is exactly one of " + PASSING_LEVELS.join(" | ");
}

export function isNoChanges(outcome: string): boolean {
  return outcome.split(/\s+/).join("_").toUpperCase() === "NO_CHANGES";
}

function failed(code: number, reason: string): Decision {
  return { kind: "Fail", code, reason };
}

export function judgeWorkerReport(report: string): Decision {
  const outcome = outcomeWord(report) ?? "";
  if (isNoChanges(outcome)) return { kind: "Complete", output: { outcome: "no_changes", candidate_sha: null } };
  const [word] = outcome.split(/\s+/);
  switch (word) {
    case "COMPLETE": {
      const [level = "", sha = ""] = reportField(report, "Verified:").split(/\s+/);
      if (!PASSING_LEVELS.includes(level)) return failed(UNVERIFIED, `no passing Verified level (got '${level}')`);
      if (!/^[a-fA-F0-9]{7,40}$/.test(sha)) return failed(UNVERIFIED, "COMPLETE report names no candidate sha");
      return { kind: "Complete", output: { outcome: "verified", candidate_sha: sha } };
    }
    case "REOPEN_REQUEST": return failed(15, `worker reported ${word}`);
    case "DEPENDENCY_REQUEST": return failed(16, `worker reported ${word}`);
    case "BLOCKED":
    case "DISPUTED": return failed(14, `worker reported ${word}`);
    default: return failed(UNVERIFIED, "report has no recognised Outcome");
  }
}

function readIfReady(state: WorkerState): Decision {
  if (state.phase === "Working" && state.report_seen) {
    state.phase = "Reading";
    return { kind: "ScheduleActivity", id: "report", activity: { ReportFile: { Read: { path: state.input.report } } } };
  }
  return { kind: "Continue" };
}

export class WorkerFlow implements Workflow<WorkerState, WorkerOutput, WorkerInput> {
  step(state: WorkerState, _ctx: WorkflowContext, event?: WorkflowEvent): Decision {
    if (!event && !state.armed) {
      state.armed = true;
      return { kind: "ScheduleTimer", id: "deadline", durationMs: state.input.timeout_ms };
    }
    if (event?.kind === "Signal") {
      if (event.source === "task" && event.name === "launched" && state.phase === "Armed") {
        state.phase = "Prompting";
        return {
          kind: "ScheduleActivity", id: "prompt",
          activity: { Herdr: { Prompt: { name: state.input.name, task: state.input.prompt } } },
        };
      }
      if (event.source === "herdr" && event.name === "status") state.status = stringField(event.payload, "status");
      if (event.source === "report" && event.name === "appeared") {
        state.report_seen = true;
        return readIfReady(state);
      }
    }
    if (event?.kind === "ActivityCompleted") {
      const result = event.result;
      if (event.id === "prompt") {
        const herdr = result !== "Unknown" && "Herdr" in result ? result.Herdr : "Unknown";
        if (herdr !== "Unknown" && "Prompted" in herdr) {
          state.phase = "Working";
          return readIfReady(state);
        }
        return failed(12, herdr !== "Unknown" && "PromptFailed" in herdr
          ? herdr.PromptFailed.cause : "herdr did not take the prompt");
      }
      if (event.id === "report") {
        const file = result !== "Unknown" && "ReportFile" in result ? result.ReportFile : "Written";
        return file !== "Written" && "Content" in file
          ? judgeWorkerReport(file.Content) : failed(UNVERIFIED, "report could not be read");
      }
    }
    if (event?.kind === "TimerFired" && event.id === "deadline") {
      return failed(state.status === "blocked" ? 11 : 10,
        `no report before the deadline (last herdr status: ${state.status ?? "none seen"})`);
    }
    return { kind: "Continue" };
  }
}

export async function promptWorker(herdr: HerdrClient, name: string, task: string): Promise<ActivityResult> {
  const { landing } = await promptLanded(herdr, name, task);
  if (landing.kind === "landed") return { Herdr: { Prompted: { name } } };
  const cause = landing.kind === "blocked"
    ? `${name} is blocked on a question; the prompt did not land` : landing.cause;
  return { Herdr: { PromptFailed: { name, cause } } };
}

export async function readWorkerReport(path: string): Promise<ActivityResult> {
  try {
    const data = await readFile(path);
    return { ReportFile: { Content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data) } };
  } catch {
    return { ReportFile: { Exists: false } };
  }
}

export class WorkerActivities implements Activity {
  constructor(private readonly herdr: HerdrClient) {}

  execute(request: ActivityRequest): Promise<ActivityResult> {
    if (request !== "Unknown" && "Herdr" in request && request.Herdr !== "Unknown" && "Prompt" in request.Herdr) {
      const { name, task } = request.Herdr.Prompt;
      return promptWorker(this.herdr, name, task);
    }
    if (request !== "Unknown" && "ReportFile" in request && "Read" in request.ReportFile) {
      return readWorkerReport(request.ReportFile.Read.path);
    }
    throw new ActivityError("ExecutionFailed", `worker flow runs no ${JSON.stringify(request)}`);
  }
}
