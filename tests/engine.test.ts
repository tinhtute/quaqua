import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "../src/core/db/sqlite.js";
import { Worker } from "node:worker_threads";
import { expect, test } from "bun:test";
import {
  ActivityError, DEFAULT_RUNNER_OPTIONS, EventRecord, InMemoryJournal, MockActivities,
  RealClock, SnapshotRecord, SqliteJournal, SystemClock, VirtualClock, decodeActivityRequest,
  decodeActivityResult, resume, runUntilBlocked, scanDirectoryForDeterminismViolations,
  scanSourceForDeterminismViolations, type Activity, type ActivityRequest, type ActivityResult,
  type Journal, type Workflow, type WorkflowEvent,
} from "../src/core/engine/index.js";

async function withDirectory(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "quaqua-engine-"));
  try { await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const noActivities: Activity = {
  execute() { throw new ActivityError("ExecutionFailed", "no activity may run"); },
};

const hold = {
  ...DEFAULT_RUNNER_OPTIONS, maxSteps: 100, snapshotInterval: 0,
  snapshotAtBlocked: false, advanceVirtualTime: false,
};

const status = (value: string): WorkflowEvent => ({
  kind: "Signal", source: "herdr", name: "status", payload: { status: value },
});

test("SQLite reducer survives reopens, idles for two virtual hours, and never polls", async () => {
  await withDirectory(async dir => {
    const path = join(dir, "nested", "journal.db");
    const id = "wf_stub_reducer";
    const startMs = 1_000_000;
    const idleMs = 7_200_000;
    const expected = ["working", "blocked", "idle"];
    const reducer: Workflow<{ statuses: string[] }, string[]> = {
      step(state, _ctx, event) {
        if (!event) return { kind: "ScheduleTimer", id: "idle", durationMs: idleMs };
        if (event.kind === "Signal" && event.source === "herdr" && event.name === "status") {
          const value = (event.payload as { status?: unknown } | null)?.status;
          state.statuses.push(typeof value === "string" ? value : "?");
          return { kind: "Continue" };
        }
        if (event.kind === "TimerFired" && event.id === "idle") {
          return { kind: "Complete", output: [...state.statuses] };
        }
        return { kind: "Fail", code: 1, reason: "unexpected event: " + event.kind };
      },
    };

    const opened = async (logic: (journal: SqliteJournal) => Promise<void>) => {
      const journal = SqliteJournal.open(path);
      try { await logic(journal); } finally { journal.close(); }
    };

    await opened(async journal => {
      const clock = new VirtualClock(startMs);
      expect(await runUntilBlocked(reducer, id, { statuses: [] }, journal, noActivities, clock,
        { ...hold, snapshotAtBlocked: true })).toMatchObject({ kind: "Blocked" });
      expect(clock.nextDeadline()).toBe(startMs + idleMs);
    });

    for (const value of expected) {
      await opened(async journal => {
        const clock = new VirtualClock(startMs + 1);
        expect(await runUntilBlocked(reducer, id, undefined, journal, noActivities, clock, hold, [status(value)]))
          .toMatchObject({ kind: "Blocked" });
        expect(clock.pendingTimersCount()).toBe(1);
      });
    }

    const started = performance.now();
    await opened(async journal => {
      const clock = new VirtualClock(startMs + 1);
      clock.setNow(startMs + idleMs + 1);
      expect(await runUntilBlocked(reducer, id, undefined, journal, noActivities, clock, hold))
        .toEqual({ kind: "Completed", output: expected });
    });
    expect(performance.now() - started).toBeLessThan(1_000);

    await opened(async journal => {
      const rows = journal.loadEvents(id, 1);
      expect(rows.map(r => r.kind)).toEqual([
        "timer_scheduled", "signal", "continue", "signal", "continue", "signal", "continue",
        "timer_fired", "workflow_completed",
      ]);
      expect(rows.every(r => !r.payload_json.includes("wake_"))).toBe(true);
      expect(await resume(reducer, id, journal, noActivities, new VirtualClock(startMs), []))
        .toEqual({ kind: "Completed", output: expected });
      expect(journal.loadEvents(id, 1)).toEqual(rows);
    });
  });
});

test("SQLite assigns and enforces monotonically increasing sequence numbers per workflow", async () => {
  await withDirectory(async dir => {
    const path = join(dir, "journal.db");
    const first = SqliteJournal.open(path);
    const second = SqliteJournal.open(path);
    try {
      expect(first.path).toBe(path);
      expect(first.loadLatestSnapshot("wf")).toBeUndefined();
      expect(first.appendEvent("wf", new EventRecord(0, 10, "first", "{}"))).toBe(1);
      expect(second.appendEvent("wf", new EventRecord(0, 20, "second", "{}"))).toBe(2);
      expect(() => first.appendEvent("wf", new EventRecord(2, 30, "conflict", "{}")))
        .toThrow(expect.objectContaining({ kind: "SequenceConflict", expectedSeq: 3 }));
      expect(first.appendEvent("wf", new EventRecord(3, 30, "third", "{}"))).toBe(3);
      expect(second.appendEvent("other", new EventRecord(0, 30, "other", "{}"))).toBe(1);
      first.appendSnapshot("wf", new SnapshotRecord(3, '{"state":"latest"}'));
      second.appendSnapshot("wf", new SnapshotRecord(1, '{"state":"earlier"}'));
      expect(second.loadEvents("wf", 2)).toEqual([
        new EventRecord(2, 20, "second", "{}"), new EventRecord(3, 30, "third", "{}"),
      ]);
      expect(second.loadLatestSnapshot("wf")).toEqual(new SnapshotRecord(3, '{"state":"latest"}'));
      expect(second.loadLatestSnapshot("other")).toBeUndefined();
    } finally {
      second.close();
      first.close();
    }
  });
});

test("SQLite retries switching to WAL while another thread holds a write transaction", async () => {
  await withDirectory(async dir => {
    const path = join(dir, "contention.db");
    const setup = new DatabaseSync(path);
    setup.exec("CREATE TABLE held (value INTEGER);");
    setup.close();
    const release = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker([
      'const { workerData, parentPort } = require("node:worker_threads");',
      'const { Database } = require("bun:sqlite");',
      "const conn = new Database(workerData.path);",
      'conn.exec("BEGIN IMMEDIATE; INSERT INTO held VALUES (1);");',
      'parentPort.postMessage("locked");',
      "Atomics.wait(new Int32Array(workerData.release), 0, 0, 150);",
      'conn.exec("COMMIT");',
      "conn.close();",
    ].join("\n"), { eval: true, workerData: { path, release: release.buffer } });
    try {
      await new Promise<void>((resolve, reject) => {
        worker.once("message", () => resolve());
        worker.once("error", reject);
      });
      const journal = SqliteJournal.open(path);
      try {
        expect(journal.appendEvent("wf", new EventRecord(0, 1, "after", "{}"))).toBe(1);
        const reader = new DatabaseSync(path);
        try {
          expect(reader.prepare("SELECT value FROM held").get()?.value).toBe(1);
          expect(reader.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
        } finally { reader.close(); }
      } finally { journal.close(); }
    } finally {
      Atomics.store(release, 0, 1);
      Atomics.notify(release, 0);
      await worker.terminate();
    }
  });
});

test("clocks and mocks preserve deadline order, virtual time, and canned calls", () => {
  const system = new SystemClock();
  expect(system.nowMs()).toBeGreaterThan(0);
  expect(system.now().getTime()).toBeLessThanOrEqual(system.nowMs());

  const real = new RealClock(system);
  const now = system.nowMs();
  real.scheduleTimerAt("far", now + 7_200_000);
  real.scheduleTimerAt("first-insert", now + 100);
  real.scheduleTimerAt("first-deadline", now + 50);
  real.scheduleTimerAt("last-insert", now + 100);
  expect(real.nextDeadline()).toBe(now + 50);
  expect(real.fireDue(now + 49)).toEqual([]);
  expect(real.fireDue(now + 100)).toEqual(["first-deadline", "first-insert", "last-insert"]);
  expect(real.pendingTimersCount()).toBe(1);

  const clock = new VirtualClock(1000);
  clock.scheduleTimer("z", 150);
  clock.scheduleTimer("a", 150);
  expect(clock.advance(100)).toEqual([]);
  expect(clock.nowMs()).toBe(1100);
  expect(clock.advanceToNextTimer()).toEqual([1150, ["a", "z"]]);
  expect(clock.fireDue(1100)).toEqual([]);
  expect(clock.nowMs()).toBe(1150);

  const request: ActivityRequest = { Git: { DiffHash: { path: "/wt" } } };
  const result: ActivityResult = { Git: { DiffHash: { hash: "abc", stat: "1 file" } } };
  const mocks = new MockActivities();
  mocks.register("diff", result);
  expect(mocks.execute("diff", request)).toEqual(result);
  expect(() => mocks.execute("other", request)).toThrow(ActivityError);
  expect(mocks.callCount()).toBe(2);
  expect(mocks.calls()[0]).toEqual(["diff", request]);

  const journal: Journal = new InMemoryJournal();
  const event = new EventRecord(1, 100, "test_event", '{"hello":"world"}');
  expect(journal.appendEvent("wf", event)).toBe(1);
  journal.appendSnapshot("wf", new SnapshotRecord(1, '{"state":"init"}'));
  expect(journal.loadEvents("wf", 1)).toEqual([event]);
  expect(journal.loadLatestSnapshot("wf")?.state_json).toBe('{"state":"init"}');
});

test("activity codecs round-trip serde tags and tolerate removed Herdr variants", () => {
  const cost: ActivityResult = { Cost: { Spend: 10 } };
  const wait: ActivityResult = { Herdr: { AgentWait: {
    name: "test", status: "working", seq: 1, session_kind: "path",
    session_value: "/tmp/session", harness: "pi", cwd: "/tmp", err: "", lead_waiting: false, hook_active: false,
  } } };
  for (const value of [cost, wait]) expect(decodeActivityResult(JSON.parse(JSON.stringify(value)))).toEqual(value);
  expect(decodeActivityResult({ Herdr: { AgentWait: {
    name: "test", status: "working", seq: 1, session_kind: "path",
    session_value: "/tmp/session", harness: "pi", cwd: "/tmp",
  } } })).toEqual(wait);
  expect(decodeActivityResult({ Herdr: { Removed: {} } })).toEqual({ Herdr: "Unknown" });
  expect(decodeActivityResult({ Removed: {} })).toBe("Unknown");
  expect(decodeActivityResult({ Session: { Mtime: null } })).toEqual({ Session: { Mtime: null } });
  expect(decodeActivityResult({ Cost: { Spend: "broken" } })).toBe("Unknown");
  expect(decodeActivityRequest({ Git: "CurrentSha" })).toEqual({ Git: "CurrentSha" });
  expect(decodeActivityRequest({ Herdr: { Spawn: { name: "w", kind: "worker", repo: "." } } }))
    .toEqual({ Herdr: { Spawn: { name: "w", kind: "worker", repo: ".", approve_kinds: [] } } });
  expect(decodeActivityRequest({ Herdr: { AgentWait: { name: "w", timeout_ms: "broken" } } }))
    .toEqual({ Herdr: "Unknown" });
});

test("guard reports filesystem, subprocess and network access in workflows, not activity adapters", () => {
  const input = [
    'import { readFileSync } from "node:fs";',
    'import { spawn } from "node:child_process";',
    'import { connect } from "node:net";',
    "class BadWorkflow implements Workflow<State, Output> {",
    '  step() {',
    '    readFileSync("file");',
    '    spawn("test");',
    '    connect(80);',
    '  }',
    "}",
  ].join("\n");
  expect(scanSourceForDeterminismViolations(input, "bad.ts").map(v => [v.line, v.forbiddenPattern]))
    .toEqual([[6, "node:fs"], [7, "node:child_process"], [8, "node:net"]]);
  expect(scanSourceForDeterminismViolations('import fs from "node:fs";', "adapter.ts")).toEqual([]);
  expect(scanSourceForDeterminismViolations(
    'import fs from "node:fs";\n' +
    "class CleanWorkflow implements Workflow<State, Output> { step() { return { kind: 'Continue' }; } }\n" +
    "function activity() { return fs.readFileSync('file'); }", "clean.ts",
  )).toEqual([]);
  expect(scanDirectoryForDeterminismViolations(fileURLToPath(new URL("../src", import.meta.url)))).toEqual([]);
});

test("guard skips inline generic types before opening a workflow body", () => {
  const source = [
    "class Bad implements Workflow<{ a: { nested: number }; f: () => number }, number> {",
    "  step() { return Date.now(); }",
    "}",
    "const bad: Workflow<{ a: { nested: number }; f: () => number }, number> = {",
    "  step() { return Math.random(); },",
    "};",
    "class Ordinary implements NotWorkflow<{ a: number }> {",
    "  time() { return Date.now(); }",
    "}",
  ].join("\n");
  expect(scanSourceForDeterminismViolations(source, "inline-types.ts").map(v => [v.line, v.forbiddenPattern]))
    .toEqual([[2, "Date.now"], [5, "Math.random"]]);
});

test("guard recognizes Workflow only as a directly implemented interface", () => {
  const source = [
    "class Adapter implements Wrapper<Workflow<State, number>> {",
    "  time() { return Date.now(); }",
    "}",
    "class Actual implements Wrapper<{ a: number }>, engine.Workflow<State, number> {",
    "  step() { return Date.now(); }",
    "}",
  ].join("\n");
  expect(scanSourceForDeterminismViolations(source, "implemented-interface.ts").map(v => [v.line, v.forbiddenPattern]))
    .toEqual([[5, "Date.now"]]);
});

test("guard scans template interpolations but not escaped interpolations or raw text", () => {
  const source = [
    "class Bad implements Workflow<State, string> {",
    "  step() {",
    '    const text = `Date.now() and \\${Math.random()}`;',
    '    return `value: ${({ nested: `${',
    '      Date.now()',
    '    }` }).nested} / ${Math.random()}`;',
    "  }",
    "}",
  ].join("\n");
  expect(scanSourceForDeterminismViolations(source, "templates.ts").map(v => [v.line, v.forbiddenPattern]))
    .toEqual([[5, "Date.now"], [6, "Math.random"]]);
});
