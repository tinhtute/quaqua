import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { openDb } from "../src/core/db/index.js";
import { FakeHerdr } from "../src/orchestration/herdr/index.js";
import { createRequest } from "../src/core/rpc/index.js";
import { createTask } from "../src/orchestration/task/create.js";
import { disposition, settle, unverifiedParents } from "../src/orchestration/task/graph.js";
import { checkBrief, checkPilotBudget, classify, decide, errorPath, Exit, parseErrorRecord, wait } from "../src/orchestration/task/prompt.js";
import { TestWorkspace } from "./testkit/index.js";

let ws: TestWorkspace;
beforeEach(() => { ws = new TestWorkspace("task-graph-prompt"); });
afterEach(() => { ws.cleanup(); vi.restoreAllMocks(); });

it("creates a task once, validates parent edges atomically, and settles verified parents", () => {
  const db = openDb(path.join(ws.runsDir(), "qq.db"));
  try {
    const task = (args: Parameters<typeof createRequest>[1]) => createTask(db, createRequest("task.create", args), 12) as {
      task_id: number; project_id: number; created: boolean;
    };
    const root = task({ project: "one", title: "parent", repo: "/repo" });
    const child = task({ project: "one", title: "child", disposition: "reviewer", parents: [root.task_id] });
    expect(disposition(db, child.task_id)).toBe("reviewer");
    expect(disposition(db, 999)).toBeUndefined();
    expect(task({ project: "one", title: "child", parents: [root.task_id] })).toEqual({ ...child, created: false });
    expect(unverifiedParents(db, child.task_id)).toEqual([root.task_id]);
    expect(() => task({ project: "one", title: "parent", parents: [child.task_id] })).toThrow("a cycle");
    expect(() => task({ project: "one", title: "parent", parents: [root.task_id] })).toThrow("cannot be its own parent");
    expect(() => task({ project: "two", title: "broken", repo: "/other", parents: [root.task_id] })).toThrow("another project");
    expect(db.prepare("SELECT slug FROM project").all()).toEqual([{ slug: "one" }]);
    expect(() => task({ project: "one", title: "broken", parents: [999] })).toThrow("no task 999");
    expect(() => task({ project: "one", title: "broken", parents: ["1"] })).toThrow("parents must be a list");
    expect(() => task({ project: "one", title: "broken", disposition: "unknown" })).toThrow("disposition must be one of");
    expect(() => task({})).toThrow("missing string argument 'project'");
    expect(db.prepare("SELECT count(*) AS n FROM task").get()?.n).toBe(2);
    settle(db, root.task_id, "no_changes");
    settle(db, root.task_id, "untouched");
    expect(unverifiedParents(db, child.task_id)).toEqual([]);
  } finally { db.close(); }
});

const brief = "Topology: solo\nPlaybook: prototype\nContext: local\nGoal: port\nHard constraints: `npm test task`\n"
  + "Current design: Rust\nTime budget: 15 min\nCost budget: $5\nUnknowns: none\nEvidence: tests";

it("validates brief requirements, budgets, and relative paths", () => {
  expect(checkBrief(brief).line()).toBe("budget=900s source=brief");
  expect(checkBrief(brief, 420)).toMatchObject({ budgetSec: 420, source: "env", warnings: [] });
  expect(() => checkBrief("")).toThrow("brief has no 'Topology:' header");
  expect(() => checkBrief(brief.replace("15 min", "later"))).toThrow("Time budget must be '<N> min'");
  expect(() => checkBrief(brief.replace("local", "/home/user/project"))).toThrow("holds an absolute home path");
  expect(checkBrief(brief.replace("local", "/tmp/home/user/project")).warnings).toEqual([]);
  expect(() => checkPilotBudget(brief, 900, 30)).toThrow("time budget 15 min exceeds timers.pilot_budget 30s");
  expect(() => checkPilotBudget(brief, 900, undefined)).not.toThrow();
});

it("keeps watchdog exit priority and provider shape-specific verdicts", () => {
  const observation = { elapsedSec: 2, budgetSec: 10, sinceChangeSec: 0, idleSec: 0 };
  expect(decide(observation)).toBeUndefined();
  expect(decide({ ...observation, coreDied: true, report: "Outcome: COMPLETE" })).toBe(Exit.ReportReady);
  expect(decide({ ...observation, coreDied: true, report: "" })).toBe(Exit.MalformedReport);
  expect(decide({ ...observation, coreDied: true, elapsedSec: 7200 })).toBe(Exit.CoreDied);
  expect(decide({ ...observation, elapsedSec: 7200, providerError: true })).toBe(Exit.HardCap);
  expect(decide({ ...observation, agentGone: true, blocked: true })).toBe(Exit.Blocked);
  expect(decide({ ...observation, agentGone: true })).toBe(Exit.Stalled);
  expect(decide({ ...observation, elapsedSec: 11 })).toBe(Exit.BudgetExceeded);
  expect(classify("claude", "⎿ API Error: overloaded\nplease run /login")).toEqual({
    error: { kind: "fatal", reason: "signed-out" }, exhausted: false,
  });
  expect(classify("pi", "Error: Retry failed after 3 attempts: 429: whatever")).toEqual({
    error: { kind: "retryable", reason: "rate-limit" }, exhausted: true,
  });
  expect(classify("agy", "⚠ RESOURCE_EXHAUSTED (code 429): quota balance")).toEqual({
    error: { kind: "fatal", reason: "quota" }, exhausted: true,
  });
  expect(classify("opencode", "429 tests run, 0 failed")).toBeUndefined();
  expect(parseErrorRecord("retryable 401 1")).toEqual({ error: { kind: "fatal", reason: "auth-or-quota" }, exhausted: true });
  expect(parseErrorRecord("")).toBeUndefined();
});

it("resumes a persisted wait and stops on a fatal structured error while the agent works", async () => {
  const runsDir = ws.runsDir(), name = "task", report = path.join(runsDir, name + ".md");
  const herdr = new FakeHerdr();
  await herdr.agentStart(name, "pi", herdr.seedPane("main"), 1000);
  herdr.setStatus(name, "working");
  fs.writeFileSync(path.join(runsDir, ".task.elapsed"), "15\n");
  fs.writeFileSync(errorPath(runsDir, name), "fatal 401 0\n");
  const journal = vi.fn();
  await expect(wait(herdr, { nowSec: () => 20, sleepMs: () => { throw new Error("should not sleep"); } },
    { name, runsDir, report, budgetSec: 100, pollMs: 5000, retryBaseMs: 60000, retryMax: 4, journal },
    { resumeCap: () => 0 })).resolves.toBe(Exit.ProviderError);
  expect(journal).toHaveBeenCalledWith("provider_escalate",
    { reason: "auth-or-quota", retryable: false, retries: 0, harness_exhausted: false });
  expect(fs.readFileSync(path.join(runsDir, ".task.elapsed"), "utf8")).toBe("15\n");
  expect(fs.existsSync(errorPath(runsDir, name))).toBe(false);
});

it("recognizes worktree progress beyond the default subprocess buffer", async () => {
  const worktree = path.join(ws.root, "repo");
  fs.mkdirSync(worktree);
  const git = (...args: string[]) => execFileSync("git", ["-C", worktree, ...args]);
  git("init", "-q");
  const tracked = path.join(worktree, "file.txt");
  fs.writeFileSync(tracked, "original\n");
  git("add", "file.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const prefix = ("x".repeat(100) + "\n").repeat(12_000);
  fs.writeFileSync(tracked, prefix + "first\n");

  const runsDir = ws.runsDir(), name = "task", report = path.join(runsDir, "task.md");
  const herdr = new FakeHerdr();
  await herdr.agentStart(name, "pi", herdr.seedPane("main"), 1000);
  herdr.setStatus(name, "starting");
  let now = 1;
  const sleepMs = vi.fn(() => {
    if (now === 1) {
      fs.writeFileSync(tracked, prefix + "second\n");
      now += 600;
    } else {
      fs.writeFileSync(report, "Outcome: COMPLETE\n## Lessons\nnone\n");
    }
  });
  await expect(wait(herdr, { nowSec: () => now, sleepMs },
    { name, runsDir, report, worktree, budgetSec: 1000, pollMs: 5000, retryBaseMs: 60000, retryMax: 4, journal: vi.fn() },
    { resumeCap: () => 0 })).resolves.toBe(Exit.ReportReady);
  expect(sleepMs).toHaveBeenCalledTimes(2);
});
