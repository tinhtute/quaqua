import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "../src/core/db/sqlite.js";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { seed } from "../src/governance/config/index.js";
import type { DaemonCtx, VerbHandler } from "../src/core/contracts/index.js";
import { openDb } from "../src/core/db/index.js";
import { FakeHerdr, type HerdrClient } from "../src/orchestration/herdr/index.js";
import { cleanup, today, watchdogCase } from "../src/governance/memory/journal.js";
import { createRequest } from "../src/core/rpc/index.js";
import { cleanupLead, cleanupWorker, register, stopWorker, workerCleanupVerb } from "../src/orchestration/task/cleanup.js";
import { LOOKUP_HOME_GRACE_MS } from "../src/orchestration/task/lookup.js";
import type { CleanupRunDeps, GridPane } from "../src/orchestration/task/deps.js";
import { TestWorkspace } from "./testkit/index.js";

const DAY = "2026-11-19", NAME = "sude-thing", REPORT = "Outcome: COMPLETE\n## Lessons\nnone\n", SHA = "abc1234";
let ws: TestWorkspace, repo: string, runs: string;
const deps: CleanupRunDeps = {
  openSpawned: async () => undefined, closeRun: () => {}, stopKeys: () => ["escape"],
};
beforeEach(() => {
  ws = new TestWorkspace("cleanup-journal");
  runs = ws.runsDir();
  repo = path.join(ws.root, "engine");
  for (const d of [repo, "memory", "projects"]) fs.mkdirSync(path.resolve(ws.root, d));
});
afterEach(() => ws.cleanup());

const put = (file: string, content: string | Buffer) => fs.writeFileSync(path.join(ws.root, file), content);
const get = (file: string) => fs.readFileSync(path.join(ws.root, file), "utf8");
const report = () => put(`runs/${NAME}.md`, REPORT);
const clean = (date = DAY) => cleanup(runs, repo, NAME, SHA, date);

it("copies the report, appends a line, and does not duplicate it on rerun", () => {
  report();
  expect(clean().raw).toBe("2026-11-19-engine-thing.md");
  expect(get("raw/2026-11-19-engine-thing.md")).toBe(REPORT);
  expect(get(`memory/${DAY}.md`)).toBe("- [engine] sude-thing cleanup: COMPLETE abc1234 · raw/2026-11-19-engine-thing.md\n");
  expect(clean().line).toBeUndefined();
  expect(clean("2026-11-20")).toEqual({ raw: "2026-11-19-engine-thing.md" });
  expect(fs.readdirSync(path.join(ws.root, "raw"))).toEqual(["2026-11-19-engine-thing.md"]);
  expect(fs.existsSync(path.join(ws.root, "memory/2026-11-20.md"))).toBe(false);
});

it.each(["one matching row", "one active row"])("picks the index slug for %s", (shape) => {
  const old = shape === "one active row" ? `| old | ${repo} | main | archived |\n` : "";
  put("projects/INDEX.md", old + `| eng-proj | ${repo} | main | active |\n`);
  report();
  expect(clean()).toMatchObject({ raw: "2026-11-19-eng-proj-thing.md", line: expect.stringMatching(/^- \[eng-proj\]/) });
});

it.each(["active", "idle"])("uses the repo name with two %s index rows", (state) => {
  put("projects/INDEX.md", `| first | ${repo} | cos | ${state} |\n| second | ${repo} | cos | ${state} |\n`);
  report();
  expect(clean()).toMatchObject({ raw: "2026-11-19-engine-thing.md", line: expect.stringMatching(/^- \[engine\]/) });
});

it("never overwrites different raw bytes or leaves a temp file", () => {
  fs.mkdirSync(path.join(ws.root, "raw"));
  put("raw/2026-11-19-engine-thing.md", "older report");
  report();
  expect(clean().raw).toBe("2026-11-19-engine-thing-2.md");
  expect(get("raw/2026-11-19-engine-thing.md")).toBe("older report");
  expect(fs.readdirSync(path.join(ws.root, "raw")).sort()).toEqual(["2026-11-19-engine-thing-2.md", "2026-11-19-engine-thing.md"]);
});

it("reports a failed raw copy without corrupting the path", () => {
  put("raw", "blocked");
  report();
  expect(clean()).toMatchObject({ raw: undefined, line: expect.stringContaining("report not copied") });
  expect(get("raw")).toBe("blocked");
});

it("writes no raw when the report is missing, deduping only on the same day", () => {
  expect(clean().raw).toBeUndefined();
  expect(fs.existsSync(path.join(ws.root, "raw"))).toBe(false);
  expect(get(`memory/${DAY}.md`)).toBe("- [engine] sude-thing cleanup: no report abc1234\n");
  expect(clean().line).toBeUndefined();
  expect(clean("2026-11-20").line).toContain("no report");
});

it("skips without a workspace memory directory", () => {
  fs.rmdirSync(path.join(ws.root, "memory"));
  expect(clean()).toEqual({ skipped: `no workspace memory/ beside ${runs}` });
});

it("journals only the failure exits and deduplicates repeated cases", () => {
  for (const code of [3, 4, 5, 7, 8]) expect(watchdogCase(runs, NAME, code)).toBeDefined();
  for (const code of [0, 1, 2, 6, 3]) expect(watchdogCase(runs, NAME, code)).toBeUndefined();
  const summary = get(`memory/${today()}.md`).trimEnd().split("\n");
  expect(summary).toHaveLength(5);
  expect(summary[0]).toContain("- [case] sude-thing exit 3: stalled");
});

it("preserves prior non-UTF-8 bytes, adding a newline where needed", () => {
  const file = path.join(ws.root, "memory", `${DAY}.md`);
  const prior = Buffer.from("- first line\n- café second line\n", "latin1");
  fs.writeFileSync(file, prior);
  report();
  const appended = clean().line!;
  const bytes = fs.readFileSync(file);
  expect(bytes.subarray(0, prior.length)).toEqual(prior);
  expect(bytes.length).toBe(prior.length + Buffer.byteLength(appended) + 1);
  const noNewline = Buffer.from("- no newline ÿ", "latin1");
  fs.writeFileSync(file, noNewline);
  put("runs/sude-two.md", REPORT);
  cleanup(runs, repo, "sude-two", SHA, DAY);
  expect(fs.readFileSync(file).subarray(0, noNewline.length + 1)).toEqual(Buffer.concat([noNewline, Buffer.from("\n")]));
});

it("keeps all lines from a concurrent appender", async () => {
  const day = today(), n = 500, file = path.join(ws.root, "memory", day + ".md");
  fs.writeFileSync(file, "- seed\n");
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const thread = new Worker(`
    const { workerData: { file, n, gate }, parentPort } = require("node:worker_threads");
    const fs = require("node:fs");
    const signal = new Int32Array(gate);
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
    for (let i = 0; i < n; i++) fs.appendFileSync(file, "- cos line " + i + "\\n");
    parentPort.postMessage("done");
  `, { eval: true, workerData: { file, n, gate: gate.buffer } });
  const complete = new Promise((resolve, reject) => { thread.once("message", resolve); thread.once("error", reject); });
  expect(Atomics.wait(gate, 0, 0, 2000)).not.toBe("timed-out");
  for (let i = 0; i < n; i++) expect(watchdogCase(runs, `sude-w${i}`, 3)).toBeDefined();
  await complete;
  const result = fs.readFileSync(file, "utf8").split("\n");
  expect(result.filter((l) => l.startsWith("- cos line "))).toHaveLength(n);
  expect(result.filter((l) => l.startsWith("- [case] "))).toHaveLength(n);
  expect(result.filter((l) => l === "- seed")).toHaveLength(1);
});

it("records a bare outcome word on line 1 as the report's outcome, not 'no Outcome line'", () => {
  // #400: a finished run whose report was accepted with a bare header must not land in memory as
  // an outcome-less run.
  put(`runs/${NAME}.md`, "COMPLETE\n## Lessons\nnone\n");
  expect(clean().line).toBe(`- [engine] sude-thing cleanup: COMPLETE ${SHA} · raw/2026-11-19-engine-thing.md`);
  put("runs/sude-gone.md", "BLOCKED\n## Blockers\nwaiting on the registry\n## Lessons\nnone\n");
  const blocked = cleanup(runs, repo, "sude-gone", SHA, DAY);
  expect(blocked.line).toContain("cleanup: BLOCKED " + SHA);
  expect(blocked.line).not.toContain("no Outcome line");
});

it("screens a synthetic secret and keeps the raw cite for long outcomes", () => {
  put(`runs/${NAME}.md`, "Outcome: COMPLETE ghp_" + "A".repeat(38) + "\n");
  expect(clean().line).toBe("- [engine] sude-thing cleanup: abc1234 · raw/2026-11-19-engine-thing.md");
  const name = "sude-" + "x".repeat(60);
  put(`runs/${name}.md`, "Outcome: " + "y".repeat(80) + "\n");
  const result = cleanup(runs, repo, name, SHA, DAY);
  expect(result.line).toMatch(new RegExp(result.raw! + "$"));
  expect([...result.line!].length).toBeLessThanOrEqual(200);
  expect(cleanup(runs, repo, name, SHA, DAY).line).toBeUndefined();
});

class Panes {
  constructor(private readonly herdr: HerdrClient, private readonly known: GridPane[] = []) {}
  async panes() {
    const reply = await this.herdr.paneList();
    const raw = JSON.parse(reply.body).result.panes as { pane_id: string }[];
    return raw.map(({ pane_id }) => this.known.find((p) => p.id === pane_id) ?? { id: pane_id });
  }
  async closePane(id: string) {
    if (!(await this.herdr.paneClose(id)).ok) throw new Error("could not close");
  }
}
const end = (db: DatabaseSync, name = NAME) => db.prepare("SELECT ended_ms FROM agent WHERE name = ?").get(name)?.ended_ms;
const home = (name: string) => path.join(runs, "lookup", name);
/** Plant a code-lookup home the way `prepareCodeLookup` does, optionally aged. */
function plantHome(name: string, ageMs = 0): void {
  fs.mkdirSync(home(name), { recursive: true });
  fs.writeFileSync(path.join(home(name), "mcp.json"), "{}");
  if (ageMs > 0) {
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(home(name), when, when);
  }
}
function row(db: DatabaseSync, name: string, pane: string | null, project?: number, role = "peer") {
  db.prepare("INSERT INTO agent(name,role,pane_id,project_id,started_ms) VALUES (?,?,?,?,1)").run(name, role, pane, project ?? null);
}
const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

it("removes the cleaned worker's lookup home and never an open worker's", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    const pane = herdr.seedPane("main");
    await herdr.agentStart(NAME, "pi", pane, 1000);
    row(db, NAME, pane);
    row(db, "sude-open", herdr.seedPane("main"));
    plantHome(NAME);
    plantHome("sude-open", LOOKUP_HOME_GRACE_MS * 2);
    await expect(workerCleanupVerb(db, new Panes(herdr), herdr, {}, runs, NAME, false, deps, 12))
      .resolves.toEqual({ cleaned: NAME, journal: null, raw: null, journal_skipped: "no project repo" });
    expect(fs.existsSync(home(NAME))).toBe(false);
    expect(fs.existsSync(home("sude-open"))).toBe(true);
  } finally { db.close(); }
});

it("sweeps aged homes of workers that are no longer open, but not a fresh one", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    const pane = herdr.seedPane("main");
    await herdr.agentStart(NAME, "pi", pane, 1000);
    row(db, NAME, pane);
    row(db, "sude-open", herdr.seedPane("main"));
    plantHome("sude-gone", LOOKUP_HOME_GRACE_MS * 2);
    plantHome("sude-open", LOOKUP_HOME_GRACE_MS * 2);
    plantHome("sude-spawning");
    await workerCleanupVerb(db, new Panes(herdr), herdr, {}, runs, NAME, false, deps);
    expect(fs.existsSync(home("sude-gone"))).toBe(false);
    expect(fs.existsSync(home("sude-open"))).toBe(true);
    expect(fs.existsSync(home("sude-spawning"))).toBe(true);
  } finally { db.close(); }
});

it("reclaims an aged home of a worker that is already ended, without that worker being cleaned", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    const pane = herdr.seedPane("main");
    await herdr.agentStart(NAME, "pi", pane, 1000);
    row(db, NAME, pane);
    row(db, "sude-before-fix", herdr.seedPane("main"));
    db.prepare("UPDATE agent SET ended_ms = 5 WHERE name = 'sude-before-fix'").run();
    plantHome("sude-before-fix", LOOKUP_HOME_GRACE_MS * 2);
    await workerCleanupVerb(db, new Panes(herdr), herdr, {}, runs, NAME, false, deps);
    expect(fs.existsSync(home("sude-before-fix"))).toBe(false);
  } finally { db.close(); }
});

it("unlinks a symlinked lookup home instead of the tree it points at", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    const pane = herdr.seedPane("main");
    await herdr.agentStart(NAME, "pi", pane, 1000);
    row(db, NAME, pane);
    const target = path.join(ws.root, "shared-home");
    fs.mkdirSync(path.join(runs, "lookup"), { recursive: true });
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "data"), "keep");
    fs.symlinkSync(target, home(NAME));
    fs.symlinkSync(target, home("sude-gone"));
    const when = new Date(Date.now() - LOOKUP_HOME_GRACE_MS * 2);
    fs.lutimesSync(home("sude-gone"), when, when);
    await workerCleanupVerb(db, new Panes(herdr), herdr, {}, runs, NAME, false, deps);
    expect(fs.readFileSync(path.join(target, "data"), "utf8")).toBe("keep");
    expect(fs.existsSync(home(NAME))).toBe(false);
    expect(fs.existsSync(home("sude-gone"))).toBe(false);
  } finally { db.close(); }
});

it("keeps the cleaned worker's lookup home while its pane may still be running", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    const pane = herdr.seedPane("main");
    await herdr.agentStart(NAME, "pi", pane, 1000);
    row(db, NAME, pane);
    plantHome(NAME);
    const scoped = new Panes(herdr, [{ id: pane, owner: "other" }]);
    await expect(workerCleanupVerb(db, scoped, herdr, { owner: "mine" }, runs, NAME, false, deps, 12))
      .rejects.toThrow("out of scope");
    expect(fs.existsSync(home(NAME))).toBe(true);
    expect(end(db)).toBeNull();
    // The same holds on the path that also has a project repo and a worktree to remove.
    git(repo, "init", "-q", "-b", "main");
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base", "--allow-empty");
    const project = Number(db.prepare("INSERT INTO project(slug,repo_path,created_ms) VALUES ('engine',?,1)").run(repo).lastInsertRowid);
    db.prepare("UPDATE agent SET project_id = ? WHERE name = ?").run(project, NAME);
    git(repo, "worktree", "add", "-b", `quaqua/${NAME}`, path.join(ws.root, ".wt", NAME));
    await expect(workerCleanupVerb(db, scoped, herdr, { owner: "mine" }, runs, NAME, false, deps, 14))
      .rejects.toThrow("out of scope");
    expect(fs.existsSync(home(NAME))).toBe(true);
    expect(end(db)).toBeNull();
  } finally { db.close(); }
});

it("names the manual fix when the lookup home cannot be removed", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    const pane = herdr.seedPane("main");
    await herdr.agentStart(NAME, "pi", pane, 1000);
    row(db, NAME, pane);
    plantHome(NAME);
    const locked = path.join(home(NAME), "data");
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, "hold"), "x");
    fs.chmodSync(locked, 0o555);
    try {
      await expect(workerCleanupVerb(db, new Panes(herdr), herdr, {}, runs, NAME, false, deps, 12))
        .rejects.toThrow(/lookup home .*chmod -R u\+w/);
      expect(end(db)).toBeNull();
    } finally { fs.chmodSync(locked, 0o755); }
  } finally { db.close(); }
});

it("never removes a path outside the lookup directory for a hostile worker name", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    const outside = path.join(runs, "escape");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep"), "keep");
    const pane = herdr.seedPane("main");
    await herdr.agentStart("../escape", "pi", pane, 1000);
    row(db, "../escape", pane);
    await expect(workerCleanupVerb(db, new Panes(herdr), herdr, {}, runs, "../escape", false, deps, 12)).resolves.toBeDefined();
    expect(fs.readdirSync(outside)).toEqual(["keep"]);
  } finally { db.close(); }
});

it("stops an active worker without ending its row or sending keys to an idle worker", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    seed(db, fs.readFileSync(new URL("./fixtures/team.toml", import.meta.url), "utf8"));
    const pane = herdr.seedPane("main");
    db.prepare("INSERT INTO agent (name, role, kind, pane_id, started_ms) VALUES (?, 'peer', 'sude', ?, 1)").run(NAME, pane);
    await herdr.agentStart(NAME, "pi", pane, 1000);
    await expect(stopWorker(db, herdr, "unknown", deps)).rejects.toMatchObject({ kind: "no_agent" });
    await expect(stopWorker(db, herdr, NAME, { stopKeys: () => [] })).rejects.toMatchObject({ kind: "unverified" });
    expect(herdr.keys()).toEqual([]);
    await expect(stopWorker(db, herdr, NAME, deps)).rejects.toMatchObject({ kind: "not_stopped" });
    herdr.scriptStatus(NAME, ["idle"]);
    await stopWorker(db, herdr, NAME, deps);
    await stopWorker(db, herdr, NAME, deps);
    expect(herdr.keys()).toEqual([[NAME, ["escape"]], [NAME, ["escape"]]]);
    expect(end(db)).toBeNull();
  } finally { db.close(); }
});

it("closes only the exact orphan pane using herdr's newer ID, releasing spend and sidecars", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    const mine = herdr.seedPane("main"), other = herdr.seedPane("main"), human = herdr.seedPane("main");
    await herdr.agentStart(NAME, "pi", mine, 1000);
    await herdr.agentStart("sude-other", "pi", other, 1000);
    row(db, NAME, "stale");
    row(db, "sude-other", other);
    put(`runs/.${NAME}.elapsed`, "1");
    const capture = { ...deps, openSpawned: vi.fn(async () => "run:one"), closeRun: vi.fn() };
    await expect(workerCleanupVerb(db, new Panes(herdr), herdr, {}, runs, NAME, false, capture, 12))
      .resolves.toEqual({ cleaned: NAME, journal: null, raw: null, journal_skipped: "no project repo" });
    expect((await new Panes(herdr).panes()).map((p) => p.id)).toEqual([other, human]);
    expect(end(db)).toBe(12);
    expect(end(db, "sude-other")).toBeNull();
    expect(capture.closeRun).toHaveBeenCalledWith(db, "run:one", "cleaned_up", 12);
    expect(fs.existsSync(path.join(runs, `.${NAME}.elapsed`))).toBe(false);
  } finally { db.close(); }
});

it("will not touch an unclaimed orphan or claim a worker with no known pane", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    const pane = herdr.seedPane("main");
    await herdr.agentStart("stranger", "pi", pane, 1000);
    row(db, "ghost", null);
    for (const name of ["stranger", "ghost"]) {
      await expect(workerCleanupVerb(db, new Panes(herdr), herdr, {}, runs, name, false, deps)).rejects.toMatchObject({ code: "no_project" });
    }
    expect(await new Panes(herdr).panes()).toEqual([{ id: pane }]);
    expect(end(db, "ghost")).toBeNull();
  } finally { db.close(); }
});

it("does not end a worker when its live pane is out of scope or still listed", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    const pane = herdr.seedPane("main");
    await herdr.agentStart(NAME, "pi", pane, 1000);
    row(db, NAME, pane);
    const scoped = new Panes(herdr, [{ id: pane, owner: "other" }]);
    await expect(workerCleanupVerb(db, scoped, herdr, { owner: "mine" }, runs, NAME, false, deps)).rejects.toThrow("out of scope");
    const stale = { panes: async () => [{ id: pane }], closePane: async () => {} };
    await expect(workerCleanupVerb(db, stale, herdr, {}, runs, NAME, false, deps)).rejects.toThrow("not cleaned, still present");
    expect(end(db)).toBeNull();
  } finally { db.close(); }
});

it.each([false, true])("cleanup RPC returns journal fields even when journaling fails: %j", async (broken) => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    git(repo, "init", "-q", "-b", "main");
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base", "--allow-empty");
    const worktree = path.join(ws.root, ".wt", NAME);
    git(repo, "worktree", "add", "-b", `quaqua/${NAME}`, worktree);
    const pane = herdr.seedPane("main");
    await herdr.agentStart(NAME, "pi", pane, 1000);
    const project = Number(db.prepare("INSERT INTO project(slug,repo_path,created_ms) VALUES ('engine',?,1)").run(repo).lastInsertRowid);
    row(db, NAME, pane, project);
    report();
    if (broken) { fs.rmSync(path.join(ws.root, "memory"), { recursive: true }); put("memory", "not a directory"); }
    const handlers = new Map<string, VerbHandler>();
    const acquire = vi.fn(async () => "acquired");
    const reconcile = vi.fn(async () => [{ kind: "close" as const, id: "closed" }]);
    register({ registerVerb: (name, handler) => { handlers.set(name, handler); } },
      { HerdrPanes: Panes, scopeFromRunsDir: () => ({ farm: "test" }), acquire, reconcile }, deps);
    expect([...handlers.keys()]).toEqual(["worker.stop", "worker.cleanup", "lead.cleanup", "grid.reconcile", "grid.acquire"]);
    const ctx = { herdr, db, runsDir: runs } as DaemonCtx;
    const call = (verb: string, args: Parameters<typeof createRequest>[1]) => handlers.get(verb)!(ctx, createRequest(verb, args));
    await expect(call("grid.acquire", { repo })).resolves.toEqual({ pane: "acquired" });
    expect(acquire).toHaveBeenCalledWith(expect.any(Panes), repo, { farm: "test" }, runs);
    await expect(call("grid.reconcile", {})).resolves.toEqual({ closed: 1 });
    expect(reconcile).toHaveBeenCalledWith(expect.any(Panes), db, { farm: "test" });
    reconcile.mockResolvedValueOnce([]);
    await expect(call("grid.reconcile", {})).resolves.toEqual({ closed: 0 });
    acquire.mockRejectedValueOnce(new Error("no pane"));
    await expect(call("grid.acquire", { repo })).rejects.toMatchObject({ code: "failed", message: "failed: no pane" });
    await expect(call("worker.cleanup", { name: NAME })).resolves.toEqual(broken ? {
      cleaned: NAME, journal: null, raw: null, journal_skipped: expect.stringContaining("no workspace memory"),
    } : { cleaned: NAME, journal: expect.stringContaining("COMPLETE"), raw: expect.stringContaining("-engine-thing.md"), journal_skipped: null });
    expect(await new Panes(herdr).panes()).toEqual([]);
    expect(fs.existsSync(worktree)).toBe(false);
    expect(end(db)).toEqual(expect.any(Number));
    expect(git(repo, "rev-parse", `quaqua/${NAME}`)).toBe(git(repo, "rev-parse", "HEAD"));
  } finally { db.close(); }
});

it("refuses dirty worker and lead-with-peers cleanup before touching their panes", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    git(repo, "init", "-q", "-b", "main");
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base", "--allow-empty");
    const project = Number(db.prepare("INSERT INTO project(slug,repo_path,created_ms) VALUES ('engine',?,1)").run(repo).lastInsertRowid);
    const pane = herdr.seedPane("main"), lead = herdr.seedPane("main"), panes = new Panes(herdr, [{ id: lead, role: "lead" }]);
    row(db, NAME, pane, project);
    row(db, "engine-lead", lead, project, "lead");
    const worktree = path.join(ws.root, ".wt", NAME), target = { repo, worktree, runsDir: runs, name: NAME, allowDirty: false };
    git(repo, "worktree", "add", "-b", `quaqua/${NAME}`, worktree);
    fs.writeFileSync(path.join(worktree, "draft"), "work");
    await expect(cleanupWorker(db, panes, {}, target, 12)).rejects.toThrow("dirty (pass --allow-dirty to discard): draft");
    await expect(cleanupLead(db, panes, {}, "engine", 13)).rejects.toThrow("open peers");
    expect(await panes.panes()).toHaveLength(2);
    await cleanupWorker(db, panes, {}, { ...target, allowDirty: true }, 12);
    await cleanupLead(db, panes, {}, "engine", 13);
    expect(await panes.panes()).toEqual([]);
    expect(end(db)).toBe(12);
    expect(end(db, "engine-lead")).toBe(13);
  } finally { db.close(); }
});
