import { expect, test, vi } from "bun:test";
import {
  ActivityError, DEFAULT_RUNNER_OPTIONS, EventRecord, InMemoryJournal, JournalError, RealClock, SnapshotRecord,
  VirtualClock, resume, run, runUntilBlocked, type Activity, type ActivityRequest, type Journal, type Workflow,
} from "../src/core/engine/index.js";

const noActivities: Activity = {
  execute() { throw new ActivityError("ExecutionFailed", "unexpected activity"); },
};
const noSnapshots = {
  ...DEFAULT_RUNNER_OPTIONS, snapshotInterval: 0, snapshotAtBlocked: false,
};

const longestTimerMs = 7_200_000;
const timerWorkflow: Workflow<{ count: number }, number> = {
  step(state, _ctx, event) {
    if (!event || (event.kind === "TimerFired" && ++state.count < 3)) {
      return { kind: "ScheduleTimer", id: "poll:idle", durationMs: longestTimerMs };
    }
    return { kind: "Complete", output: state.count };
  },
};

test("a rearmed timer ID fires per instance without real sleep", async () => {
  const journal = new InMemoryJournal();
  const clock = new VirtualClock(1000);
  expect(await run(timerWorkflow, "timers", { count: 0 }, journal, noActivities, clock))
    .toEqual({ kind: "Completed", output: 3 });
  expect(clock.nowMs()).toBe(1000 + longestTimerMs * 3);
  expect(journal.loadEvents("timers", 1).filter(e => e.kind === "timer_fired").map(e => JSON.parse(e.payload_json)))
    .toEqual(Array.from({ length: 3 }, () => ({ id: "poll:idle" })));
});

test("a real clock returns blocked instead of sleeping or auto-advancing", async () => {
  const journal = new InMemoryJournal();
  const clock = new RealClock();
  expect(await run(timerWorkflow, "real", { count: 0 }, journal, noActivities, clock))
    .toEqual({ kind: "Blocked", reason: "no pending events or timers" });
  expect(clock.pendingTimersCount()).toBe(1);
  expect(clock.nextDeadline()).toBeGreaterThan(clock.nowMs());
  expect(journal.loadEvents("real", 1).map(e => e.kind)).toEqual(["timer_scheduled"]);
});

test("a timer restores its remaining duration across a snapshot and fires once even on a reused clock", async () => {
  const workflow: Workflow<{ count: number }, number> = {
    step(state, ctx, event) {
      if (!event) {
        ctx.scheduleTimer("wait", 100);
        return { kind: "PauseForApproval", reason: "approve" };
      }
      if (event.kind === "TimerFired") return { kind: "Complete", output: ++state.count };
      return { kind: "Continue" };
    },
  };

  for (const reuse of [false, true]) {
    const journal = new InMemoryJournal();
    const start = new VirtualClock(1000);
    expect(await run(workflow, "pause", { count: 0 }, journal, noActivities, start))
      .toEqual({ kind: "Blocked", reason: "pause_for_approval: approve" });
    const after = reuse ? start : new VirtualClock(1000);
    after.setNow(1075);
    expect(await resume(workflow, "pause", journal, noActivities, after, [{ kind: "ApprovalResolved", approved: true }]))
      .toEqual({ kind: "Completed", output: 1 });
    expect(after.nowMs()).toBe(1100);
    expect(journal.loadEvents("pause", 1).map(e => e.kind)).toEqual([
      "timer_scheduled", "pause_for_approval", "approval_resolved", "continue", "timer_fired", "workflow_completed",
    ]);
  }
});

const spendRequest: ActivityRequest = { Cost: { QuerySpend: { session_pattern: "run" } } };

test("replay dispatches lost context and decision effects in order and snapshots only after completions", async () => {
  const journal = new InMemoryJournal();
  const workflow: Workflow<{ log: string[] }, string[]> = {
    step(state, ctx, event) {
      if (!event) {
        ctx.startChild("child", "worker", { repo: "." });
        ctx.scheduleActivity("context", spendRequest);
        return { kind: "ScheduleActivity", id: "decision", activity: spendRequest };
      }
      if (event.kind === "ActivityCompleted") {
        state.log.push(event.id);
        if (state.log.length === 2) return { kind: "Complete", output: [...state.log] };
      }
      return { kind: "Continue" };
    },
  };
  await expect(run(workflow, "ordered", { log: [] }, journal, noActivities, new VirtualClock(0)))
    .rejects.toMatchObject({ kind: "Activity" });
  expect(journal.loadLatestSnapshot("ordered")).toEqual(new SnapshotRecord(0, '{"log":[]}'));
  expect(journal.loadEvents("ordered", 1).map(e => e.kind)).toEqual(["child_started", "activity_scheduled"]);
  const activities = { execute: vi.fn(async () => ({ Cost: { Spend: 10 } } as const)) };
  expect(await runUntilBlocked(workflow, "ordered", undefined, journal, activities, new VirtualClock(1),
    { ...DEFAULT_RUNNER_OPTIONS, snapshotInterval: 1 })).toEqual({
    kind: "Completed", output: ["context", "decision"],
  });
  expect(activities.execute).toHaveBeenCalledTimes(2);
  expect(journal.loadEvents("ordered", 1).map(e => e.kind)).toEqual([
    "child_started", "activity_scheduled", "activity_completed", "activity_scheduled",
    "activity_completed", "continue", "workflow_completed",
  ]);
  expect(journal.allSnapshots("ordered").map(s => s.seq)).toEqual([0, 7]);
});

test("replay retries only the second occurrence of a repeated activity ID", async () => {
  const journal = new InMemoryJournal();
  const workflow: Workflow<{ count: number }, number> = {
    step(state, _ctx, event) {
      if (event?.kind === "ActivityCompleted" && ++state.count === 2) {
        return { kind: "Complete", output: state.count };
      }
      return { kind: "ScheduleActivity", id: "same", activity: spendRequest };
    },
  };
  const firstThenCrash: Activity = {
    execute: vi.fn(() => {
      if (journal.loadEvents("reissued", 1).length === 1) return { Cost: { Spend: 10 } };
      throw new ActivityError("Timeout", "stopped before completion");
    }),
  };
  await expect(run(workflow, "reissued", { count: 0 }, journal, firstThenCrash, new VirtualClock(0)))
    .rejects.toMatchObject({ kind: "Activity", cause: { kind: "Timeout" } });
  const replacement = { execute: vi.fn(() => ({ Cost: { Spend: 20 } } as const)) };
  expect(await resume(workflow, "reissued", journal, replacement, new VirtualClock(1), []))
    .toEqual({ kind: "Completed", output: 2 });
  expect(replacement.execute).toHaveBeenCalledTimes(1);
  expect(journal.loadEvents("reissued", 1).map(e => e.kind)).toEqual([
    "activity_scheduled", "activity_completed", "activity_scheduled", "activity_completed", "workflow_completed",
  ]);
});

test("replay tolerates old activity results without losing the activity completion", async () => {
  const journal = new InMemoryJournal();
  const workflow: Workflow<null, string> = {
    step(_state, _ctx, event) {
      if (!event) return { kind: "ScheduleActivity", id: "removed", activity: "Unknown" };
      return { kind: "Complete", output: JSON.stringify(event) };
    },
  };
  journal.appendSnapshot("old", new SnapshotRecord(0, "null"));
  journal.appendEvent("old", new EventRecord(1, 0, "activity_scheduled", '{"id":"removed"}'));
  journal.appendEvent("old", new EventRecord(2, 1, "activity_completed", '{"id":"removed","result":{"Herdr":{"Removed":{}}}}'));
  expect(await resume(workflow, "old", journal, noActivities, new VirtualClock(1), [])).toEqual({
    kind: "Completed", output: '{"kind":"ActivityCompleted","id":"removed","result":{"Herdr":"Unknown"}}',
  });
});

test("multiple approval cycles replay without pausing twice when snapshots are disabled", async () => {
  const journal = new InMemoryJournal();
  const workflow: Workflow<{ approvals: number }, number> = {
    step(state, _ctx, event) {
      if (event?.kind === "ApprovalResolved" && event.approved && ++state.approvals === 2) {
        return { kind: "Complete", output: state.approvals };
      }
      return { kind: "PauseForApproval", reason: "approval " + (state.approvals + 1) };
    },
  };
  journal.appendSnapshot("approval", new SnapshotRecord(0, '{"approvals":0}'));
  const approval = { kind: "ApprovalResolved", approved: true } as const;
  const invoke = (events = [] as (typeof approval)[]) => runUntilBlocked(
    workflow, "approval", undefined, journal, noActivities, new VirtualClock(0), noSnapshots, events,
  );
  expect(await invoke()).toEqual({ kind: "Blocked", reason: "pause_for_approval: approval 1" });
  expect(await invoke([approval])).toEqual({ kind: "Blocked", reason: "pause_for_approval: approval 2" });
  expect(await invoke([approval])).toEqual({ kind: "Completed", output: 2 });
  expect(journal.loadEvents("approval", 1).map(e => e.kind)).toEqual([
    "pause_for_approval", "approval_resolved", "pause_for_approval", "approval_resolved", "workflow_completed",
  ]);
});

test("an omitted approval reason is null on both live delivery and replay", async () => {
  const journal = new InMemoryJournal();
  const seen: unknown[] = [];
  const workflow: Workflow<null, never> = {
    step(_state, _ctx, event) {
      if (event?.kind === "ApprovalResolved") seen.push(event.reason);
      return { kind: "Continue" };
    },
  };
  journal.appendSnapshot("reason", new SnapshotRecord(0, "null"));
  const drive = (events: Parameters<typeof resume>[5]) =>
    runUntilBlocked(workflow, "reason", undefined, journal, noActivities, new VirtualClock(), noSnapshots, events);
  await drive([{ kind: "ApprovalResolved", approved: true }]);
  expect(seen).toEqual([null]);
  await drive([]);
  expect(seen).toEqual([null, null]);
});

test("contending appends rebase forward without hiding a skipped event behind a snapshot", async () => {
  class CompetingJournal extends InMemoryJournal {
    override appendEvent(workflowId: string, event: EventRecord): number {
      const expected = this.allEvents(workflowId).length + 1;
      if (event.seq !== 0 && event.seq !== expected) throw JournalError.sequenceConflict(workflowId, expected, event.seq);
      return super.appendEvent(workflowId, event);
    }
  }
  const journal = new CompetingJournal();
  const workflow: Workflow<{ signals: number }, number> = {
    step(state, _ctx, event) {
      if (!event) return { kind: "ScheduleActivity", id: "query", activity: spendRequest };
      if (event.kind === "Signal") {
        state.signals++;
        return { kind: "Continue" };
      }
      return { kind: "PauseForApproval", reason: String(state.signals) };
    },
  };
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const activities: Activity = {
      execute() {
        journal.appendEvent("rebase", new EventRecord(0, 1, "signal", '{"source":"peer","name":"changed","payload":null}'));
        return { Cost: { Spend: 0 } };
      },
    };
    expect(await run(workflow, "rebase", { signals: 0 }, journal, activities, new VirtualClock(1)))
      .toEqual({ kind: "Blocked", reason: "pause_for_approval: 0" });
    expect(warn).toHaveBeenCalledOnce();
    expect(journal.loadLatestSnapshot("rebase")?.seq).toBe(0);
    expect(journal.loadEvents("rebase", 1).map(e => [e.seq, e.kind])).toEqual([
      [1, "activity_scheduled"], [2, "signal"], [3, "activity_completed"], [4, "pause_for_approval"],
    ]);
    expect(await resume(workflow, "rebase", journal, noActivities, new VirtualClock(2), []))
      .toMatchObject({ kind: "Blocked" });
    expect(JSON.parse(journal.loadLatestSnapshot("rebase")!.state_json)).toEqual({ signals: 1 });
  } finally {
    warn.mockRestore();
  }
});

test("replay reports malformed payloads, no initial state, and persisted failure or cancellation", async () => {
  const journal: Journal = new InMemoryJournal();
  await expect(resume(timerWorkflow, "missing", journal, noActivities, new VirtualClock(), []))
    .rejects.toMatchObject({ kind: "NoInitialState" });

  journal.appendEvent("corrupt", new EventRecord(1, 0, "activity_scheduled", "NOT_JSON"));
  await expect(run(timerWorkflow, "corrupt", { count: 0 }, journal, noActivities, new VirtualClock()))
    .rejects.toMatchObject({ kind: "Serialization" });

  const fails: Workflow<null, never> = { step: () => ({ kind: "Fail", code: 7, reason: "failed" }) };
  const expected = { kind: "Failed", code: 7, reason: "failed" };
  expect(await run(fails, "fails", null, journal, noActivities, new VirtualClock())).toEqual(expected);
  expect(await resume(fails, "fails", journal, noActivities, new VirtualClock(), [])).toEqual(expected);
  expect(journal.loadEvents("fails", 1)[0]?.payload_json).toBe('{"code":7,"reason":"failed"}');

  journal.appendEvent("cancelled", new EventRecord(1, 0, "workflow_cancelled", '{"reason":"operator"}'));
  expect(await resume(fails, "cancelled", journal, noActivities, new VirtualClock(), []))
    .toEqual({ kind: "Failed", code: 1, reason: "workflow cancelled: operator" });
});

test("a crash after journaling a rearmed timer fire restores just the missing next action", async () => {
  class InterruptingJournal extends InMemoryJournal {
    interrupted = false;
    override appendEvent(workflowId: string, event: EventRecord): number {
      if (event.kind === "timer_scheduled" && event.seq === 3 && !this.interrupted) {
        this.interrupted = true;
        throw new JournalError("StorageError", "simulated interruption");
      }
      return super.appendEvent(workflowId, event);
    }
  }
  for (const snapshotInterval of [0, 1]) {
    const journal = new InterruptingJournal();
    journal.appendSnapshot("midstep", new SnapshotRecord(0, '{"count":0}'));
    const options = { ...noSnapshots, snapshotInterval };
    await expect(runUntilBlocked(timerWorkflow, "midstep", undefined, journal, noActivities, new VirtualClock(), options))
      .rejects.toMatchObject({ kind: "Journal" });
    expect(journal.loadEvents("midstep", 1).map(event => event.kind)).toEqual(["timer_scheduled", "timer_fired"]);
    expect(await runUntilBlocked(timerWorkflow, "midstep", undefined, journal, noActivities,
      new VirtualClock(longestTimerMs), options)).toEqual({ kind: "Completed", output: 3 });
    expect(journal.loadEvents("midstep", 1).map(event => event.kind)).toEqual([
      "timer_scheduled", "timer_fired", "timer_scheduled", "timer_fired", "timer_scheduled", "timer_fired",
      "workflow_completed",
    ]);
  }
});

test("blocked resumes with no new events do not duplicate the snapshot when state is unchanged", async () => {
  const journal = new InMemoryJournal();
  const options = { ...DEFAULT_RUNNER_OPTIONS, advanceVirtualTime: false };
  const drive = (state: { count: number } | undefined) =>
    runUntilBlocked(timerWorkflow, "unchanged", state, journal, noActivities, new VirtualClock(100), options);
  expect(await drive({ count: 0 })).toMatchObject({ kind: "Blocked" });
  expect(await drive(undefined)).toMatchObject({ kind: "Blocked" });
  expect(journal.allSnapshots("unchanged")).toEqual([new SnapshotRecord(1, '{"count":0}')]);
  expect(journal.loadEvents("unchanged", 1)).toHaveLength(1);
});

test("a journal reporting a stale free slot cannot move the cursor backwards", async () => {
  class InvalidJournal extends InMemoryJournal {
    override appendEvent(workflowId: string, event: EventRecord): number {
      throw JournalError.sequenceConflict(workflowId, event.seq, event.seq);
    }
  }
  await expect(run(timerWorkflow, "stale", { count: 0 }, new InvalidJournal(), noActivities, new VirtualClock()))
    .rejects.toThrow("a conflict can only sit past this cursor");
});

test("child completion and failure are delivered in incoming order and replayed without restarting the child", async () => {
  const journal = new InMemoryJournal();
  const workflow: Workflow<{ events: string[] }, string[]> = {
    step(state, ctx, event) {
      if (!event) {
        ctx.startChild("first", "worker", null);
        return { kind: "StartChild", id: "second", workflowType: "worker", input: null };
      }
      if (event.kind === "ChildCompleted") state.events.push(event.id + ":" + String(event.output));
      if (event.kind === "ChildFailed") state.events.push(event.id + ":" + event.code + ":" + event.reason);
      if (event.kind === "Signal") return { kind: "Complete", output: [...state.events] };
      return { kind: "Continue" };
    },
  };
  journal.appendSnapshot("children", new SnapshotRecord(0, '{"events":[]}'));
  expect(await runUntilBlocked(workflow, "children", undefined, journal, noActivities, new VirtualClock(), noSnapshots, [
    { kind: "ChildCompleted", id: "first", output: "ok" },
    { kind: "ChildFailed", id: "second", code: 2, reason: "failed" },
  ])).toMatchObject({ kind: "Blocked" });
  expect(await resume(workflow, "children", journal, noActivities, new VirtualClock(), [
    { kind: "Signal", source: "driver", name: "done", payload: null },
  ])).toEqual({ kind: "Completed", output: ["first:ok", "second:2:failed"] });
  expect(journal.loadEvents("children", 1).filter(event => event.kind === "child_started")).toHaveLength(2);
});
