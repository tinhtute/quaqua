import type { ActivityRequest, ActivityResult } from "./activity.js";

export type ScheduledAction =
  | { kind: "Activity"; id: string; activity: ActivityRequest }
  | { kind: "Timer"; id: string; durationMs: number }
  | { kind: "Child"; id: string; workflowType: string; input: unknown };

export class WorkflowContext {
  private scheduled: ScheduledAction[] = [];

  constructor(private readonly timestampMs: number) {}

  nowMs(): number { return this.timestampMs; }
  now(): Date { return new Date(this.timestampMs); }

  scheduleActivity(id: string, activity: ActivityRequest): void {
    this.scheduled.push({ kind: "Activity", id, activity });
  }

  scheduleTimer(id: string, durationMs: number): void {
    this.scheduled.push({ kind: "Timer", id, durationMs });
  }

  startChild(id: string, workflowType: string, input: unknown): void {
    this.scheduled.push({ kind: "Child", id, workflowType, input });
  }

  drainScheduled(): ScheduledAction[] {
    const actions = this.scheduled;
    this.scheduled = [];
    return actions;
  }
}

export type WorkflowEvent =
  | { kind: "ActivityCompleted"; id: string; result: ActivityResult }
  | { kind: "TimerFired"; id: string }
  | { kind: "ChildCompleted"; id: string; output: unknown }
  | { kind: "ChildFailed"; id: string; code: number; reason: string }
  | { kind: "ApprovalResolved"; approved: boolean; reason?: string | null }
  | { kind: "Signal"; source: string; name: string; payload: unknown };

export type StepDecision<Output> =
  | { kind: "Continue" }
  | { kind: "ScheduleActivity"; id: string; activity: ActivityRequest }
  | { kind: "ScheduleTimer"; id: string; durationMs: number }
  | { kind: "StartChild"; id: string; workflowType: string; input: unknown }
  | { kind: "PauseForApproval"; reason: string }
  | { kind: "Complete"; output: Output }
  | { kind: "Fail"; code: number; reason: string };

export interface Workflow<State, Output, Input = State> {
  step(state: State, ctx: WorkflowContext, event?: WorkflowEvent): StepDecision<Output>;
  // Type-only input contract for callers that construct the initial state.
  readonly inputType?: Input;
}
