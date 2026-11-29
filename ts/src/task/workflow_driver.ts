import type { Journal as DaemonJournal } from "../daemon/store.js";
import type { WorkflowDriver } from "../daemon/supervisor.js";
import {
  DEFAULT_RUNNER_OPTIONS, RealClock, runUntilBlocked, SnapshotRecord,
  type Activity, type Journal, type Workflow, type RunnerOutcome,
} from "../engine/index.js";

export function taskDriver<S, O>(
  id: string,
  workflow: Workflow<S, O>,
  state: S | undefined,
  effects: Activity,
  afterAdvance: (journal: DaemonJournal, outcome: RunnerOutcome<O>) => void | Promise<void>,
): WorkflowDriver {
  let deadline: number | null = null;
  return {
    nextDeadline: () => deadline,
    async advance(journal, events) {
      const engineJournal: Journal = {
        appendEvent: (key, entry) => journal.appendEvent(key, entry),
        appendSnapshot: (key, entry) => journal.appendSnapshot(key, entry),
        loadEvents: (key, since) => journal.loadEvents(key, Math.max(0, since - 1)),
        loadLatestSnapshot: (key) => journal.loadLatestSnapshot(key) ?? undefined,
      };
      if (state !== undefined && !engineJournal.loadLatestSnapshot(id)) {
        engineJournal.appendSnapshot(id, new SnapshotRecord(0, JSON.stringify(state)));
      }
      for (const event of events.length === 0 ? [undefined] : events) {
        const clock = new RealClock();
        const result = await runUntilBlocked(workflow, id, state, engineJournal, effects, clock,
          DEFAULT_RUNNER_OPTIONS, event ? [{ ...event, kind: "Signal" }] : []);
        deadline = clock.nextDeadline() ?? null;
        await afterAdvance(journal, result);
        if (result.kind === "Completed") return { kind: "completed" };
        if (result.kind === "Failed") return { kind: "failed", reason: result.reason };
      }
      return { kind: "running" };
    },
  };
}

export function journalInput(journal: Pick<Journal, "loadLatestSnapshot"> | Pick<DaemonJournal, "loadLatestSnapshot">, id: string): unknown {
  const snap = journal.loadLatestSnapshot(id);
  if (!snap) throw new Error(`${id}: no journaled base`);
  return (JSON.parse(snap.state_json) as { input?: unknown }).input;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
