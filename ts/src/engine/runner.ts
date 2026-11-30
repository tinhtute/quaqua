import { z } from "zod";
import { ActivityError, decodeActivityResult, type Activity, type ActivityRequest } from "./activity.js";
import type { RunnerClock } from "./clock.js";
import { EventRecord, JournalError, SnapshotRecord, type Journal } from "./journal.js";
import { WorkflowContext, type ScheduledAction, type StepDecision, type Workflow, type WorkflowEvent } from "./workflow.js";

export type { RunnerClock } from "./clock.js";

export type RunnerOutcome<Output> =
  | { kind: "Completed"; output: Output }
  | { kind: "Blocked"; reason: string }
  | { kind: "Failed"; code: number; reason: string };

export interface RunnerOptions {
  maxSteps: number;
  snapshotInterval: number;
  snapshotAtBlocked: boolean;
  advanceVirtualTime: boolean;
}

export const DEFAULT_RUNNER_OPTIONS: Readonly<RunnerOptions> = Object.freeze({
  maxSteps: 10_000,
  snapshotInterval: 20,
  snapshotAtBlocked: true,
  advanceVirtualTime: true,
});

export class RunnerError extends Error {
  override readonly name = "RunnerError";

  constructor(
    readonly kind: "Journal" | "Activity" | "Serialization" | "NoInitialState" | "StepLimitExceeded",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

function serialization(cause: unknown): RunnerError {
  const message = cause instanceof Error ? cause.message : String(cause);
  return new RunnerError("Serialization", "serialization error: " + message, { cause });
}

function stringify(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    if (json === undefined) throw new TypeError("value cannot be represented as JSON");
    return json;
  } catch (cause) {
    throw serialization(cause);
  }
}

function parse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch (cause) {
    throw serialization(cause);
  }
}

type Field = "string" | "uint" | "int" | "boolean" | "json" | "optionalString";
type FieldValue<F> =
  F extends "string" ? string :
  F extends "uint" | "int" ? number :
  F extends "boolean" ? boolean :
  F extends "optionalString" ? string | null : unknown;

const FIELD_SCHEMAS: Record<Field, z.ZodType> = {
  string: z.string(),
  uint: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  int: z.number().int().min(-2_147_483_648).max(2_147_483_647),
  boolean: z.boolean(),
  optionalString: z.string().nullable().optional().transform((v) => v ?? null),
  json: z.unknown().refine((v) => v !== undefined, "missing json field"),
};

function payload<T extends Record<string, Field>>(
  rec: EventRecord, schema: T,
): { [K in keyof T]: FieldValue<T[K]> } {
  const raw = parse(rec.payload_json);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw serialization(rec.kind + " payload must be an object");
  }
  const shape: Record<string, z.ZodType> = {};
  for (const [key, field] of Object.entries(schema)) {
    shape[key] = FIELD_SCHEMAS[field];
  }
  const parsed = z.object(shape).safeParse(raw);
  if (!parsed.success) {
    const firstKey = parsed.error.issues[0]?.path[0];
    throw serialization(rec.kind + " payload has invalid " + String(firstKey ?? "payload"));
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(schema)) {
    result[key] = parsed.data[key] ?? null;
  }
  return result as { [K in keyof T]: FieldValue<T[K]> };
}

function terminalOutcome<Output>(events: readonly EventRecord[]): RunnerOutcome<Output> | undefined {
  for (const rec of events) {
    switch (rec.kind) {
      case "workflow_completed":
        return { kind: "Completed", output: parse(rec.payload_json) as Output };
      case "workflow_failed":
        return { kind: "Failed", ...payload(rec, { code: "int", reason: "string" }) };
      case "workflow_cancelled": {
        let reason = "workflow cancelled";
        try {
          const data = JSON.parse(rec.payload_json) as { reason?: unknown } | null;
          if (typeof data?.reason === "string") reason = data.reason;
        } catch {
          // Old cancellation records need not carry JSON.
        }
        return { kind: "Failed", code: 1, reason: "workflow cancelled: " + reason };
      }
    }
  }
}

class JournalCursor {
  diverged = false;

  constructor(readonly journal: Journal, readonly workflowId: string, public seq: number) {}

  append(ts: number, kind: string, json: string): void {
    this.seq++;
    let lastConflict: JournalError | undefined;
    for (let attempt = 0; attempt < 16; attempt++) {
      try {
        this.journal.appendEvent(this.workflowId, new EventRecord(this.seq, ts, kind, json));
        return;
      } catch (error) {
        if (!(error instanceof JournalError) || error.kind !== "SequenceConflict" || error.expectedSeq === undefined) {
          throw error;
        }
        const expectedSeq = error.expectedSeq;
        if (expectedSeq <= this.seq) {
          throw new Error("journal reports the free slot " + expectedSeq + " for " + this.workflowId +
            " while this run holds seq " + this.seq + ": a conflict can only sit past this cursor");
        }
        if (!this.diverged) {
          this.diverged = true;
          console.error("WATCHDOG journal divergence: " + this.workflowId + ": another writer committed " +
            (expectedSeq - this.seq) + " event(s) this run did not apply; rebasing the cursor and " +
            "writing no further snapshots this run");
        }
        this.seq = expectedSeq;
        lastConflict = error;
      }
    }
    throw lastConflict!;
  }

  snapshotIfContiguous(state: unknown): void {
    if (this.diverged) return;
    const last = this.journal.loadLatestSnapshot(this.workflowId);
    if (last && last.seq >= this.seq) return;
    this.journal.appendSnapshot(this.workflowId, new SnapshotRecord(this.seq, stringify(state)));
  }
}

function restoreTimers(events: readonly EventRecord[], clock: RunnerClock): Set<number> {
  const instances = new Map<number, { id: string; deadline: number }>();
  const sequences = new Map<string, number[]>();
  const fired = new Set<number>();
  for (const event of events) {
    if (event.kind === "timer_scheduled") {
      const { id, duration_ms } = payload(event, { id: "string", duration_ms: "uint" });
      instances.set(event.seq, { id, deadline: event.ts_ms + duration_ms });
      const ids = sequences.get(id) ?? [];
      ids.push(event.seq);
      sequences.set(id, ids);
    } else if (event.kind === "timer_fired") {
      const { id } = payload(event, { id: "string" });
      const seq = sequences.get(id)?.find(candidate => !fired.has(candidate));
      if (seq !== undefined) fired.add(seq);
    }
  }
  for (const [seq, { id, deadline }] of instances) {
    if (!fired.has(seq)) clock.scheduleTimer(seq + ":" + id, Math.max(0, deadline - clock.nowMs()));
  }
  return fired;
}

function increment(counts: Map<string, number>, id: string): number {
  const count = (counts.get(id) ?? 0) + 1;
  counts.set(id, count);
  return count;
}

function indexHistory(events: readonly EventRecord[]) {
  const activities = new Map<string, number>();
  const completed = new Map<string, number>();
  const timers = new Map<string, number>();
  const children = new Map<string, number>();
  let pauses = 0;
  let continues = 0;
  const deliver: WorkflowEvent[] = [];
  for (const rec of events) {
    switch (rec.kind) {
      case "activity_scheduled":
        increment(activities, payload(rec, { id: "string" }).id);
        break;
      case "activity_completed": {
        const { id, result } = payload(rec, { id: "string", result: "json" });
        increment(completed, id);
        deliver.push({ kind: "ActivityCompleted", id, result: decodeActivityResult(result) });
        break;
      }
      case "timer_scheduled":
        increment(timers, payload(rec, { id: "string", duration_ms: "uint" }).id);
        break;
      case "timer_fired":
        deliver.push({ kind: "TimerFired", ...payload(rec, { id: "string" }) });
        break;
      case "approval_resolved":
        deliver.push({ kind: "ApprovalResolved", ...payload(rec, { approved: "boolean", reason: "optionalString" }) });
        break;
      case "signal":
        deliver.push({ kind: "Signal", ...payload(rec, { source: "string", name: "string", payload: "json" }) });
        break;
      case "child_started":
        increment(children, payload(rec, { id: "string", workflow_type: "string", input: "json" }).id);
        break;
      case "child_completed":
        deliver.push({ kind: "ChildCompleted", ...payload(rec, { id: "string", output: "json" }) });
        break;
      case "child_failed":
        deliver.push({ kind: "ChildFailed", ...payload(rec, { id: "string", code: "int", reason: "string" }) });
        break;
      case "pause_for_approval": pauses++; break;
      case "continue": continues++; break;
    }
  }
  return { activities, completed, timers, children, pauses, continues, deliver };
}

type Dispatch<Output> = ScheduledAction |
  Exclude<StepDecision<Output>, { kind: "ScheduleActivity" | "ScheduleTimer" | "StartChild" }>;

type ReplayEffect<Output> = Dispatch<Output> |
  { kind: "ExecuteInFlightActivity"; id: string; activity: ActivityRequest };

function dispatchOf<Output>(dec: StepDecision<Output>): Dispatch<Output> {
  switch (dec.kind) {
    case "ScheduleActivity": return { ...dec, kind: "Activity" };
    case "ScheduleTimer": return { ...dec, kind: "Timer" };
    case "StartChild": return { ...dec, kind: "Child" };
    default: return dec;
  }
}

function reconcile<State, Output>(
  workflow: Workflow<State, Output, unknown>, state: State, clock: RunnerClock,
  history: ReturnType<typeof indexHistory>, replayInitialStep: boolean,
): ReplayEffect<Output>[] {
  const effects: ReplayEffect<Output>[] = [];
  const activities = new Map<string, number>();
  const timers = new Map<string, number>();
  const children = new Map<string, number>();
  let pauses = 0;
  let continues = 0;

  const action = (item: Dispatch<Output>) => {
    switch (item.kind) {
      case "Activity": {
        const count = increment(activities, item.id);
        if (count <= (history.completed.get(item.id) ?? 0)) return;
        if (count <= (history.activities.get(item.id) ?? 0)) {
          effects.push({ ...item, kind: "ExecuteInFlightActivity" });
          return;
        }
        break;
      }
      case "Timer":
        if (increment(timers, item.id) <= (history.timers.get(item.id) ?? 0)) return;
        break;
      case "Child":
        if (increment(children, item.id) <= (history.children.get(item.id) ?? 0)) return;
        break;
      case "PauseForApproval":
        if (++pauses <= history.pauses) return;
        break;
      case "Continue":
        if (++continues <= history.continues) return;
        break;
    }
    effects.push(item);
  };

  const step = (event?: WorkflowEvent) => {
    const ctx = new WorkflowContext(clock.nowMs());
    const decision = workflow.step(state, ctx, event);
    for (const scheduled of ctx.drainScheduled()) action(scheduled);
    action(dispatchOf(decision));
  };
  if (replayInitialStep) step();
  for (const event of history.deliver) step(event);
  return effects;
}

function wrapRunnerError(error: unknown): never {
  if (error instanceof JournalError) throw new RunnerError("Journal", "journal error: " + error.message, { cause: error });
  if (error instanceof ActivityError) throw new RunnerError("Activity", "activity error: " + error.message, { cause: error });
  throw error;
}

export async function run<State, Output>(
  workflow: Workflow<State, Output, unknown>, workflowId: string, initialState: State,
  journal: Journal, activities: Activity, clock: RunnerClock,
): Promise<RunnerOutcome<Output>> {
  try {
    // A crash before the first regular snapshot must still leave a replay base.
    if (!journal.loadLatestSnapshot(workflowId)) {
      journal.appendSnapshot(workflowId, new SnapshotRecord(0, stringify(initialState)));
    }
  } catch (error) {
    wrapRunnerError(error);
  }
  return runUntilBlocked(workflow, workflowId, initialState, journal, activities, clock);
}

export function resume<State, Output>(
  workflow: Workflow<State, Output, unknown>, workflowId: string, journal: Journal,
  activities: Activity, clock: RunnerClock, incomingEvents: readonly WorkflowEvent[],
): Promise<RunnerOutcome<Output>> {
  return runUntilBlocked<State, Output>(workflow, workflowId, undefined, journal, activities,
    clock, DEFAULT_RUNNER_OPTIONS, incomingEvents);
}

export async function runUntilBlocked<State, Output>(
  workflow: Workflow<State, Output, unknown>, workflowId: string, initialState: State | undefined,
  journal: Journal, activities: Activity, clock: RunnerClock,
  options: Readonly<RunnerOptions> = DEFAULT_RUNNER_OPTIONS, incomingEvents: readonly WorkflowEvent[] = [],
): Promise<RunnerOutcome<Output>> {
  try {
    const allEvents = journal.loadEvents(workflowId, 1);
    const terminal = terminalOutcome<Output>(allEvents);
    if (terminal) return terminal;
    const cursor = new JournalCursor(journal, workflowId, allEvents.reduce((seq, e) => Math.max(seq, e.seq), 0));
    const firedSequences = restoreTimers(allEvents, clock);
    const snapshot = journal.loadLatestSnapshot(workflowId);
    if (!snapshot && initialState === undefined) {
      throw new RunnerError("NoInitialState", "no snapshot found and no initial state provided");
    }
    const state = snapshot ? parse(snapshot.state_json) as State : initialState!;
    const snapshotSeq = snapshot?.seq ?? 0;
    const history = indexHistory(journal.loadEvents(workflowId, snapshotSeq + 1));
    const effects = reconcile(workflow, state, clock, history, snapshotSeq === 0 && allEvents.length > 0);

    const queue: WorkflowEvent[] = [];
    let eventsSinceSnapshot = 0;
    const append = (kind: string, data: unknown, count = true) => {
      cursor.append(clock.nowMs(), kind, kind === "continue" ? "" : stringify(data));
      if (count) eventsSinceSnapshot++;
    };
    const blocked = (reason: string): RunnerOutcome<Output> => {
      if (options.snapshotAtBlocked) cursor.snapshotIfContiguous(state);
      return { kind: "Blocked", reason };
    };
    const dispatch = async (item: ReplayEffect<Output>): Promise<RunnerOutcome<Output> | undefined> => {
      switch (item.kind) {
        case "Activity":
        case "ExecuteInFlightActivity": {
          const { id, activity } = item;
          if (item.kind === "Activity") append("activity_scheduled", { id, activity });
          const result = await activities.execute(activity);
          append("activity_completed", { id, result });
          queue.push({ kind: "ActivityCompleted", id, result });
          break;
        }
        case "Timer":
          append("timer_scheduled", { id: item.id, duration_ms: item.durationMs });
          clock.scheduleTimer(cursor.seq + ":" + item.id, item.durationMs);
          break;
        case "Child":
          append("child_started", { id: item.id, workflow_type: item.workflowType, input: item.input });
          break;
        case "Continue":
          append("continue", "");
          break;
        case "PauseForApproval":
          append("pause_for_approval", { reason: item.reason });
          return blocked("pause_for_approval: " + item.reason);
        case "Complete":
          append("workflow_completed", item.output);
          cursor.snapshotIfContiguous(state);
          return { kind: "Completed", output: item.output };
        case "Fail":
          append("workflow_failed", { code: item.code, reason: item.reason });
          return { kind: "Failed", code: item.code, reason: item.reason };
      }
    };

    for (const effect of effects) {
      const outcome = await dispatch(effect);
      if (outcome) return outcome;
    }

    for (const event of incomingEvents) {
      const { kind, ...fields } = event;
      switch (kind) {
        case "ActivityCompleted": append("activity_completed", fields, false); break;
        case "TimerFired": append("timer_fired", fields, false); break;
        case "ChildCompleted": append("child_completed", fields, false); break;
        case "ChildFailed": append("child_failed", fields, false); break;
        case "Signal": append("signal", fields, false); break;
        case "ApprovalResolved": {
          const approval = { approved: event.approved, reason: event.reason ?? null };
          append("approval_resolved", approval, false);
          queue.push({ kind, ...approval });
          continue;
        }
      }
      queue.push(event);
    }

    let needsInitialStep = snapshotSeq === 0 && allEvents.length === 0;
    for (let step = 1; ; step++) {
      if (step > options.maxSteps) {
        throw new RunnerError("StepLimitExceeded", "execution step limit (" + options.maxSteps + ") exceeded");
      }
      let event: WorkflowEvent | undefined;
      if (needsInitialStep) {
        needsInitialStep = false;
      } else {
        if (queue.length === 0 && clock.pendingTimersCount() > 0) {
          let fired = clock.fireDue(clock.nowMs());
          if (fired.length === 0 && options.advanceVirtualTime && clock.advancesVirtually?.()) {
            const deadline = clock.nextDeadline();
            if (deadline !== undefined) fired = clock.fireDue(deadline);
          }
          for (const tag of fired) {
            const colon = tag.indexOf(":");
            const prefix = colon < 0 ? "" : tag.slice(0, colon);
            const seq = /^\+?\d+$/.test(prefix) ? Number(prefix) : 0;
            const id = colon < 0 ? tag : tag.slice(colon + 1);
            if (seq > 0) {
              if (firedSequences.has(seq)) continue;
              firedSequences.add(seq);
            }
            append("timer_fired", { id });
            queue.push({ kind: "TimerFired", id });
          }
        }
        event = queue.shift();
        if (!event) return blocked("no pending events or timers");
      }

      const ctx = new WorkflowContext(clock.nowMs());
      const decision = workflow.step(state, ctx, event);
      for (const action of ctx.drainScheduled()) await dispatch(action);
      const outcome = await dispatch(dispatchOf(decision));
      if (outcome) return outcome;

      if (options.snapshotInterval > 0 && eventsSinceSnapshot >= options.snapshotInterval && queue.length === 0) {
        cursor.snapshotIfContiguous(state);
        eventsSinceSnapshot = 0;
      }
    }
  } catch (error) {
    wrapRunnerError(error);
  }
}
