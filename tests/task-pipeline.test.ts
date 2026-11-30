import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { waitFor } from "./helpers.js";
import { refusals } from "../src/governance/authority/policy.js";
import { seed } from "../src/governance/config/store.js";
import { Daemon, Store } from "../src/daemon/index.js";
import type { FullDaemonCtx } from "../src/daemon/types.js";
import { openDb } from "../src/core/db/index.js";
import { WorkflowContext, type ActivityResult, type WorkflowEvent } from "../src/core/engine/index.js";
import { FakeHerdr } from "../src/orchestration/herdr/fake.js";
import { StaticPeerCredProvider } from "../src/governance/identity/peer.js";
import { call, createRequest, responseIntoResult, type JsonValue } from "../src/core/rpc/index.js";
import {
  newPipelineState, PipelineFlow, pipelineInput, type PipelineInput,
} from "../src/orchestration/task/pipeline.js";
import { PipelineEffects, pipelineArgs, registerPipeline, type PipelineDeps } from "../src/orchestration/task/pipeline_io.js";
import { checkReviewPair } from "../src/orchestration/task/review_pair.js";
import { clearStub, resumeCap, writeDeathStub } from "../src/orchestration/task/watchdog.js";
import {
  judgeWorkerReport, newWorkerState, outcomeOf, WorkerActivities, WorkerFlow,
} from "../src/orchestration/task/worker_flow.js";
import { taskDriver } from "../src/orchestration/task/workflow_driver.js";

const sha = "a".repeat(40);
const base = "b".repeat(40);
const moved = "c".repeat(40);
const verified = `Outcome: COMPLETE\nVerified: unit-test-verified ${sha}`;
const seedText = () => readFileSync(new URL("./fixtures/team.toml", import.meta.url), "utf8");
const contract = {
  disputes: (report: string) => report.includes("## Challenge\nThe SHA is wrong."),
  parseVerdict(report: string): number {
    if (report.endsWith("Verdict: clean")) return 0;
    const count = report.match(/Verdict: (\d+) findings?$/)?.[1];
    if (count !== undefined) return Number(count);
    throw new Error("bad verdict");
  },
  verdictAsk: () => "End with a verdict.",
};

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "qq-ts-t6b-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(options: Partial<PipelineInput> = {}) {
  const input = pipelineInput({
    task: "test", builder_kind: "sude", reviewer_kind: "tieude", brief: "Write tests",
    repo: "/repo", branch: "test-work", integ: "integ", runs_dir: "/runs", ...options,
  });
  const state = newPipelineState(input);
  const flow = new PipelineFlow(contract);
  const context = new WorkflowContext(100);
  const step = (event?: WorkflowEvent) => flow.step(state, context, event);
  const signal = (source: string, name: string, payload: unknown = null) => step({ kind: "Signal", source, name, payload });
  const complete = (id: string, result: ActivityResult) => step({ kind: "ActivityCompleted", id, result });
  const tip = (id: string, commit = sha, integ = base) => complete(id, { Git: { Sha: `${commit} ${integ}` } });
  const report = (content: string) => {
    complete(`arm-${state.seq}`, { ReportFile: { Exists: true } });
    signal("report", "appeared", { path: state.report });
    complete(`prompt-${state.seq}`, { Herdr: { Prompted: { name: "test-b" } } });
    return complete(`read-stage-${state.seq}`, { ReportFile: { Content: content } });
  };
  function throughBuild() {
    signal("pipeline", "start");
    report(verified);
    tip("bind-1");
    complete("spawn-review-1", { Herdr: { Spawned: { name: "test-r1" } } });
  }
  return { input, state, context, step, signal, complete, tip, report, throughBuild };
}

describe("pipeline state machine", () => {
  it("arms a fresh report watcher before each prompt and ignores old report paths", () => {
    const f = fixture({ plan: true });
    expect(f.step()).toEqual({ kind: "ScheduleTimer", id: "deadline-0", durationMs: 14_400_000 });
    expect(f.signal("pipeline", "start")).toMatchObject({ id: "arm-1" });
    expect(f.complete("arm-1", { ReportFile: { Exists: true } })).toMatchObject({
      activity: { Herdr: { Prompt: { name: "test-b", task: expect.stringContaining("phase: PLAN") } } },
    });
    expect(f.signal("report", "appeared", { path: "/runs/another.md" })).toEqual({ kind: "Continue" });
    expect(f.state.report_seen).toBe(false);
    expect(f.report("Summary of my plan")).toMatchObject({ kind: "PauseForApproval", reason: expect.stringContaining("blocked 14: plan-ready") });
    expect(f.signal("pipeline", "resume")).toMatchObject({ id: "arm-2" });
    expect(f.context.drainScheduled()).toEqual([{ kind: "Timer", id: "deadline-1", durationMs: 14_400_000 }]);
    expect(f.step({ kind: "TimerFired", id: "deadline-0" })).toEqual({ kind: "Continue" });
    expect(f.complete("arm-2", { ReportFile: { Exists: true } })).toMatchObject({
      activity: { Herdr: { Prompt: { task: expect.stringContaining("Follow the approved plan in /runs/test.plan.a1.md") } } },
    });
  });

  it("only merges the reviewed SHA, requiring a fresh review if the branch moved", () => {
    const f = fixture();
    f.throughBuild();
    expect(f.report("Verdict: clean")).toMatchObject({ id: "gate-tip" });
    expect(f.tip("gate-tip", moved)).toMatchObject({ kind: "PauseForApproval", reason: expect.stringContaining("blocked 8: acceptance refused") });
    expect(f.signal("pipeline", "resume")).toMatchObject({
      activity: { Herdr: { Spawn: { name: "test-r2" } } },
    });
    expect(f.state.reviewed).toBe(moved);
    f.complete("spawn-review-2", { Herdr: { Spawned: { name: "test-r2" } } });
    f.report("Verdict: clean");
    expect(f.tip("gate-tip", moved)).toEqual({ kind: "ScheduleActivity", id: "merge", activity: { Git: { Merge: { branch: moved } } } });
    expect(f.complete("merge", { Git: { Merged: { sha: base } } })).toEqual({
      kind: "Complete", output: { status: "merged", rounds: 2, candidate_sha: moved, merge_sha: base },
    });
  });

  it("stops on an unverified/wrong SHA and adopts a prior candidate on NO_CHANGES", () => {
    const f = fixture();
    f.signal("pipeline", "start");
    expect(f.report("Outcome: COMPLETE")).toMatchObject({ reason: expect.stringContaining("blocked 13:") });
    f.signal("pipeline", "resume");
    expect(f.report(verified)).toMatchObject({ id: "bind-2" });
    expect(f.tip("bind-2", moved)).toMatchObject({ reason: expect.stringContaining("blocked 7: claimed sha") });
    f.signal("pipeline", "resume");
    f.report("Outcome: no changes");
    expect(f.tip("bind-3", moved)).toMatchObject({ id: "spawn-review-1" });
    expect(f.state.reviewed).toBe(moved);
    const noChanges = fixture();
    noChanges.signal("pipeline", "start");
    noChanges.report("Outcome: NO_CHANGES");
    expect(noChanges.tip("bind-1", base)).toMatchObject({ output: { status: "no_changes" } });
  });

  it("counts tagged and untagged findings and uses an explicit round cap on approval", () => {
    const f = fixture({ max_rounds: 1 });
    f.throughBuild();
    expect(f.report("## Findings\n- [minor] small\n- [major] large\nVerdict: 3 findings")).toMatchObject({
      reason: expect.stringContaining("2 blocking findings remain"),
    });
    expect(f.signal("pipeline", "resume", { rounds: 4 })).toMatchObject({ id: "arm-3" });
    expect(f.state.input.max_rounds).toBe(4);
    expect(f.complete("arm-3", { ReportFile: { Exists: true } })).toMatchObject({
      activity: { Herdr: { Prompt: { task: expect.stringContaining("unit-test-verified | type-check-only | review-clean") } } },
    });
  });

  it.each(["merge_conflict", "check_failed"])("sends %s back to the builder and re-reviews", (code) => {
    const f = fixture();
    f.throughBuild();
    f.report("Verdict: clean");
    f.tip("gate-tip");
    expect(f.complete("merge", { Git: { Sha: `${code}: explained` } })).toMatchObject({ id: "arm-3" });
    f.report(verified.replace(sha, moved));
    expect(f.tip("bind-3", moved)).toMatchObject({ id: "spawn-review-2" });
  });

  it("holds rather than retrying a broken base and can cancel a paused plan", () => {
    const f = fixture();
    f.throughBuild();
    f.report("Verdict: clean");
    f.tip("gate-tip");
    expect(f.complete("merge", { Git: { Sha: "base_broken: failed" } })).toMatchObject({ reason: expect.stringContaining("blocked 4:") });
    expect(f.signal("pipeline", "resume")).toMatchObject({ output: { status: "held" } });
    const cancelled = fixture({ plan: true });
    cancelled.signal("pipeline", "start");
    cancelled.report("Plan");
    expect(cancelled.signal("pipeline", "cancel")).toMatchObject({ output: { status: "cancelled" } });
  });

  it("replays from a journaled candidate without repeating effects on recovery", async () => {
    const f = fixture();
    const store = Store.open(join(temp(), "qq.db"));
    const execute = vi.fn().mockReturnValueOnce({ ReportFile: { Exists: true } })
      .mockReturnValueOnce({ Herdr: { Prompted: { name: "test-b" } } })
      .mockReturnValueOnce({ ReportFile: { Content: verified } })
      .mockReturnValueOnce({ Git: { Sha: `${sha} ${base}` } })
      .mockReturnValueOnce({ Herdr: { Spawned: { name: "test-r1" } } })
      .mockReturnValueOnce({ ReportFile: { Exists: true } })
      .mockReturnValueOnce({ Herdr: { Prompted: { name: "test-r1" } } });
    const flow = new PipelineFlow(contract);
    const id = "pipeline:test";
    const driver = taskDriver(id, flow, f.state, { execute }, () => {});
    try {
      const journal = store.journal();
      expect(await driver.advance(journal, [{ kind: "signal", source: "pipeline", name: "start", payload: null }])).toEqual({ kind: "running" });
      await driver.advance(journal, [{ kind: "signal", source: "report", name: "appeared", payload: { path: "/runs/test.build.a1.md" } }]);
      expect(execute).toHaveBeenCalledTimes(7);
      const recovered = taskDriver(id, flow, undefined, { execute }, () => {});
      expect(await recovered.advance(journal, [])).toEqual({ kind: "running" });
      expect(execute).toHaveBeenCalledTimes(7);
    } finally { store.close(); }
  });

  it("processes a queued cancellation before effects can merge after a clean review", async () => {
    const f = fixture();
    f.throughBuild();
    f.complete("arm-2", { ReportFile: { Exists: true } });
    f.complete("prompt-2", { Herdr: { Prompted: { name: "test-r1" } } });
    const store = Store.open(join(temp(), "qq.db"));
    const id = "pipeline:test";
    const execute = vi.fn()
      .mockReturnValueOnce({ ReportFile: { Content: "Verdict: clean" } })
      .mockReturnValueOnce({ Git: { Sha: `${sha} ${base}` } })
      .mockReturnValueOnce({ Git: { Merged: { sha: base } } });
    const driver = taskDriver(id, new PipelineFlow(contract), f.state, { execute }, () => {});
    try {
      const journal = store.journal();
      expect(await driver.advance(journal, [
        { kind: "signal", source: "report", name: "appeared", payload: { path: f.state.report } },
        { kind: "signal", source: "pipeline", name: "cancel", payload: null },
      ])).toEqual({ kind: "completed" });
      const terminal = journal.loadEvents(id, 0).find((event) => event.kind === "workflow_completed");
      expect(JSON.parse(terminal!.payload_json)).toMatchObject({ status: "cancelled" });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledWith({ ReportFile: { Read: { path: f.state.report } } });
    } finally { store.close(); }
  });
});

describe("pipeline I/O", () => {
  it("refuses unauthorized and same-model starts, then drives an approved plan via the daemon", async () => {
    const runsDir = temp();
    const db = openDb(join(runsDir, "qq.db"));
    try {
      seed(db, seedText());
      db.exec("INSERT INTO agent (name, role, started_ms) VALUES ('cos', 'cos', 1), ('peer', 'peer', 1)");
    } finally { db.close(); }

    const herdr = new FakeHerdr();
    const pane = herdr.seedPane("work");
    const daemon = Daemon.new(runsDir, { herdr, disableBackgroundLoops: true });
    let caller = "peer";
    daemon.requirePeer({
      resolve: async () => caller,
      resolvePane: async () => ({ caller, pane }),
    }, new StaticPeerCredProvider({ pid: 1, uid: process.getuid!() }));
    let watch: FullDaemonCtx["watchReport"];
    daemon.registerVerb("test.watch-bind", (ctx: FullDaemonCtx) => {
      watch = ctx.watchReport;
      return null;
    });
    const spawnPlaced = vi.fn<PipelineDeps["spawnPlaced"]>(async (_db, _anchor, placed) => {
      const dest = herdr.seedPane(placed.name);
      await herdr.agentStart(placed.name, placed.kind, dest, 1);
    });
    const merge = vi.fn<PipelineDeps["merge"]>();
    registerPipeline(daemon, {
      runsDir, herdr, review: contract, watch: (id, path) => watch(id, path),
      spawnPlaced, existingPane: () => pane, resolveRef: () => base, protectedInteg: (_repo, integ) => integ === "main",
      merge, graph: { unverifiedParents: () => [], settle: () => undefined },
    });
    let ready!: (socket: string) => void;
    const socketReady = new Promise<string>((resolve) => { ready = resolve; });
    const serving = daemon.serve(ready);
    const socket = await socketReady;
    const rpc = (verb: string, args: JsonValue = null) => call(socket, createRequest(verb, args));
    const status = (workflow: string) => rpc("status", { workflow }).then(responseIntoResult);
    try {
      responseIntoResult(await rpc("test.watch-bind"));
      const { runs_dir: _runs, plan: _plan, ...args } = fixture({ reviewer_kind: "ni" }).input;
      expect((await rpc("pipeline", args)).error?.code).toBe("refused");
      caller = "cos";
      expect((await rpc("pipeline", { ...args, integ: "main" })).error?.code).toBe("refused");
      expect((await rpc("pipeline", { ...args, reviewer_kind: "tieude" })).error?.code).toBe("not_a_reviewer");
      expect((await rpc("pipeline", { ...args, reviewer_kind: args.builder_kind })).error?.code).toBe("same_model");
      expect(spawnPlaced).not.toHaveBeenCalled();
      expect(merge).not.toHaveBeenCalled();
      const id = "pipeline:test";
      expect(responseIntoResult(await rpc("pipeline", args))).toEqual({ workflow: id });
      await waitFor(() => expect(herdr.prompts()).toEqual([["test-b", expect.stringContaining("phase: PLAN")]]));
      writeFileSync(join(runsDir, "test.plan.a1.md"), "the plan");
      await waitFor(async () => expect(await status(id)).toMatchObject({ snapshot: { stage: "blocked", blocked: { code: 14 } } }));
      caller = "peer";
      expect((await rpc("pipeline", { resume: "test" })).error?.code).toBe("refused");
      caller = "cos";
      expect(responseIntoResult(await rpc("pipeline", { resume: "test", rounds: 3 }))).toEqual({ workflow: id, resumed: true });
      await waitFor(() => expect(herdr.prompts().at(-1)?.[1]).toContain("Follow the approved plan"));
      writeFileSync(join(runsDir, "test.build.a2.md"), "Outcome: NO_CHANGES");
      await waitFor(async () => expect(await status(id)).toMatchObject({ state: "completed", loop: false }));
      expect(spawnPlaced).toHaveBeenCalledTimes(1);
      expect(merge).not.toHaveBeenCalled();
    } finally {
      daemon.requestShutdown();
      await serving;
    }
  });

  it("moves a stale report before arming; submits only the reviewed SHA to the merge queue", async () => {
    const runsDir = temp();
    const path = join(runsDir, "old.md");
    writeFileSync(path, "old");
    const watch = vi.fn(() => expect(readdirSync(runsDir)).toEqual([expect.stringMatching(/^old\.md\.stale-/)]));
    const merge = vi.fn<PipelineDeps["merge"]>().mockResolvedValue([{ branch: "test-work", head: base, merged_now: true }]);
    const resolveRef = vi.fn().mockResolvedValueOnce(sha).mockResolvedValueOnce(base);
    const input = fixture({ check: "npm test" }).input;
    const deps: PipelineDeps = {
      runsDir, watch, merge, resolveRef, review: contract, herdr: new FakeHerdr(),
      protectedInteg: () => false, existingPane: () => null, spawnPlaced: () => undefined,
      graph: { unverifiedParents: () => [], settle: () => undefined },
    };
    const effects = new PipelineEffects(deps, input);
    expect(await effects.execute({ ReportFile: { Exists: { path } } })).toEqual({ ReportFile: { Exists: true } });
    expect(watch).toHaveBeenCalledWith("pipeline:test", path);
    expect(await effects.execute({ Git: "CurrentSha" })).toEqual({ Git: { Sha: `${sha} ${base}` } });
    expect(resolveRef.mock.calls).toEqual([["/repo", "refs/heads/test-work"], ["/repo", "refs/heads/integ"]]);
    expect(await effects.execute({ Git: { Merge: { branch: sha } } })).toEqual({ Git: { Merged: { sha: base } } });
    expect(merge).toHaveBeenCalledTimes(1);
    expect(merge).toHaveBeenCalledWith({ repo: "/repo", integ: "integ", check: "npm test", entries: [{ branch: "test-work", sha }] });
    merge.mockRejectedValue(Object.assign(new Error("check failed"), { code: "check_failed" }));
    expect(await effects.execute({ Git: { Merge: { branch: sha } } })).toEqual({ Git: { Sha: "check_failed: check failed" } });
  });

  it("parses the legacy resume repo, round overrides and cancel independently", () => {
    expect(pipelineArgs(["--resume", "x", "/legacy", "--rounds=4"])).toEqual({ resume: "x", rounds: 4 });
    expect(pipelineArgs(['{"task":"x","max_rounds":2}', "--rounds", "3"])).toEqual({ task: "x", max_rounds: 3 });
    expect(pipelineArgs(["--cancel", "x"])).toEqual({ cancel: "x" });
    expect(() => pipelineArgs(["--cancel", "x", "--rounds", "2"])).toThrow("usage:");
    expect(() => pipelineArgs(["--resume", "x", "--rounds=0"])).toThrow("--rounds must");
  });
});

describe("worker flow", () => {
  it.each([
    [verified, "verified"], [verified.replace("unit-test-verified", "type-check-only"), "verified"],
    [verified.replace("unit-test-verified", "review-clean"), "verified"],
    [verified.replace("unit-test-verified", "verifier-failed"), "unverified"], ["Outcome: COMPLETE", "unverified"],
    ["Outcome: no   changes", "no_changes"], ["Outcome: BLOCKED", "reported_blocked"],
    ["Outcome: DISPUTED", "reported_blocked"], ["Outcome: REOPEN_REQUEST", "reopen_request"],
    ["Outcome: DEPENDENCY_REQUEST", "dependency_request"], ["Outcome: DONE", "unverified"],
  ])("classifies %s as %s", (report, outcome) => {
    const result = judgeWorkerReport(report);
    expect(result.kind === "Complete" ? result.output.outcome : result.kind === "Fail" ? outcomeOf(result.code) : result).toBe(outcome);
  });

  it("does not read the report before prompt completion and records a blocked deadline", () => {
    const state = newWorkerState({ name: "w1", kind: "b", prompt: "do it", report: "/runs/w1.md", timeout_ms: 1_000 });
    const flow = new WorkerFlow();
    const ctx = new WorkflowContext(100);
    expect(flow.step(state, ctx)).toMatchObject({ id: "deadline", durationMs: 1_000 });
    flow.step(state, ctx, { kind: "Signal", source: "task", name: "launched", payload: null });
    expect(flow.step(state, ctx, { kind: "Signal", source: "report", name: "appeared", payload: null })).toEqual({ kind: "Continue" });
    expect(flow.step(state, ctx, { kind: "ActivityCompleted", id: "prompt", result: { Herdr: { Prompted: { name: "w1" } } } })).toMatchObject({ id: "report" });
    flow.step(state, ctx, { kind: "Signal", source: "herdr", name: "status", payload: { status: "blocked" } });
    expect(flow.step(state, ctx, { kind: "TimerFired", id: "deadline" })).toMatchObject({ kind: "Fail", code: 11 });
  });

  it.each(["always", "until_enter"] as const)("turns prompt landing mode %s into a journalable result", async (mode) => {
    const herdr = new FakeHerdr();
    const pane = herdr.seedPane("work");
    await herdr.agentStart("w1", "claude", pane, 1);
    herdr.setLose("w1", mode);
    const result = await new WorkerActivities(herdr).execute({ Herdr: { Prompt: { name: "w1", task: "do it" } } });
    expect(result).toEqual(mode === "always"
      ? { Herdr: { PromptFailed: { name: "w1", cause: expect.stringContaining("did not land") } } }
      : { Herdr: { Prompted: { name: "w1" } } });
    expect(herdr.keys()).toEqual([["w1", ["enter"]]]);
  });
});

describe("review pairs and watchdog", () => {
  it("refuses a shared model across harnesses (and normalizes case) but allows other models", () => {
    const db = openDb(join(temp(), "qq.db"));
    try {
      seed(db, seedText());
      db.prepare("INSERT INTO kind(name, harness, model, can_review) VALUES (?, ?, ?, 1)").run("other", "opencode", "opus-5.5");
      db.prepare("INSERT INTO kind(name, harness, model, can_review) VALUES (?, ?, ?, 1)").run("loud", "claude", " OPUS-5.5 ");
      expect(() => checkReviewPair(db, "ni", "other")).toThrow("'ni' and reviewer kind 'other' share model 'opus-5.5'");
      expect(() => checkReviewPair(db, "ni", "loud")).toThrow("share model");
      expect(() => checkReviewPair(db, "sude", "tieude")).not.toThrow();
      expect(refusals(db)).toEqual([
        expect.objectContaining({ caller: "pipeline", edge: "review", target: "other" }),
        expect.objectContaining({ caller: "pipeline", edge: "review", target: "loud" }),
      ]);
    } finally { db.close(); }
  });

  it("limits named fatal errors, unknown API errors and exhausted retry ladders", () => {
    expect(resumeCap({ kind: "fatal", cause: "quota" }, false, 3)).toBe(0);
    expect(resumeCap({ kind: "fatal", cause: "api-error" }, true, 3)).toBe(1);
    expect(resumeCap({ kind: "retryable", cause: "overloaded" }, false, 3)).toBe(3);
    expect(resumeCap({ kind: "retryable", cause: "overloaded" }, true, 3)).toBe(1);
  });

  it("publishes death stubs without overwriting real reports and clears only its marker", () => {
    const runs = temp();
    const report = join(runs, "w.md");
    writeDeathStub(runs, "w", 3, "stalled");
    expect(readdirSync(runs)).toEqual([]);
    writeDeathStub(runs, "w", 7, "pane tail");
    expect(readFileSync(report, "utf8")).toMatch(/Watchdog exit 7.*provider error.*\n\npane tail/);
    clearStub(runs, "w");
    expect(readdirSync(runs)).toEqual([]);
    writeDeathStub(runs, "w", 8, "");
    expect(readFileSync(report, "utf8")).toContain("the agent is gone");
    writeFileSync(report, verified);
    writeDeathStub(runs, "w", 8, "");
    clearStub(runs, "w");
    expect(readFileSync(report, "utf8")).toBe(verified);
    expect(readdirSync(runs)).toEqual(["w.md"]);
  });
});
