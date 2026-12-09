import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "../src/core/db/sqlite.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { refusals, refuse } from "../src/governance/authority/policy.js";
import { execConfig as configExec, seed } from "../src/governance/config/index.js";
import { openDb } from "../src/core/db/index.js";
import { DB_FILE } from "../src/core/db/path.js";
import { FakeHerdr, Reply, Verb } from "../src/orchestration/herdr/index.js";
import { createSpawnCommandDeps } from "../src/cli/modules.js";
import { TestWorkspace } from "./testkit/index.js";
import { checkReviewModel, runLead, runWorker, workerSpawnAs, workerSpawnWith, type Ctx } from "../src/orchestration/task/spawn_cmd.js";
import { liveHarness, spawnWith, type SpawnSpec } from "../src/orchestration/task/spawn.js";
import { registerProcFacts } from "../src/governance/identity/index.js";
import { LOOKUP_HOME_GRACE_MS, sweepLookupHomes } from "../src/orchestration/task/lookup.js";

const fixture = fs.readFileSync(new URL("./fixtures/team.toml", import.meta.url), "utf8");
let ws: TestWorkspace, db: DatabaseSync, herdr: FakeHerdr, ctx: Ctx, repo: string;
const ready = { polls: 3, pollMs: 0, settlePolls: 0, settleMs: 0 };
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
beforeEach(() => {
  ws = new TestWorkspace("spawn");
  db = openDb(path.join(ws.runsDir(), "qq.db"));
  seed(db, fixture);
  repo = path.join(ws.root, "example");
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("-c", "user.email=tests@example.invalid", "-c", "user.name=Test", "commit", "-qm", "base", "--allow-empty");
  herdr = new FakeHerdr();
  const start = herdr.agentStart.bind(herdr);
  vi.spyOn(herdr, "agentStart").mockImplementation(async (name, ...args) => {
    const reply = await start(name, ...args);
    if (reply.ok) herdr.setStatus(name, "idle");
    return reply;
  });
  ctx = {
    db, herdr, runsDir: ws.runsDir(), anchor: herdr.seedPane("main"), nowMs: 1000,
    deps: {
      resolve: (h) => ({ harness: h.name, herdrKind: h.name, trustsFolderDialog: false,
        launchArgs: (model, effort) => effort ? ["--model", model, "--effort", effort] : ["--model", model] }),
      codeLookupArgs: () => [],
      installHook: () => {},
      checkReviewPair: (db, builder, reviewer) => {
        if (reviewer === "suhuynh" && builder === "ni") {
          refuse(db, builder, "review", reviewer, "same model");
          throw new Error(`'${builder}' and '${reviewer}' resolve to the same model`);
        }
      },
      farmId: () => "farm",
      arrangePane: async () => ({ moved: [], unplaced: [] }),
    },
  };
});
afterEach(() => { db.close(); ws.cleanup(); vi.restoreAllMocks(); });

const worker = (name: string, ...flags: string[]) => runWorker(ctx, [...flags, name, "sude", repo]);
const spec = (name: string, pane: string): SpawnSpec => ({ name, pane, kind: "ni", role: "peer", projectId: null, spawnerId: null });
const setting = (key: string, value: unknown) => db.prepare(
  "INSERT INTO setting(key,value_json) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json")
  .run(key, JSON.stringify(value));
const agent = (name: string) => db.prepare("SELECT * FROM agent WHERE name=? ORDER BY id DESC LIMIT 1").get(name);
const project = () => Number(db.prepare("INSERT INTO project(slug,repo_path,created_ms) VALUES ('example',?,1)").run(repo).lastInsertRowid);

describe("worker spawn", () => {
  it("lets purpose stand in for the kind and refuses a disagreement", async () => {
    await expect(runWorker(ctx, ["--purpose", "build", "sude-one", repo])).resolves.toMatchObject({ kind: "sude" });
    await expect(runWorker(ctx, ["--purpose", "build", "ni-one", "ni", repo])).rejects.toThrow("resolves to kind 'sude', not 'ni'");
  });
  it.each([
    [["sude-one"], "missing <kind> and <repo-path>"],
    [["sude-one", "sude"], "missing <repo-path>"],
    [["--base"], "--base needs a value"],
    [["--unknown"], "unknown flag --unknown"],
  ])("names missing or invalid arguments %j", async (args, error) => {
    await expect(runWorker(ctx, args)).rejects.toThrow(error);
  });
  it("validates the kind-prefix, ASCII, length, and -lead suffix", async () => {
    await expect(worker("wrong-name")).rejects.toThrow("must be <kind>-<task>");
    for (const name of ["sude-X", "sude-one-lead", "sude-this-name-is-too-long"]) {
      await expect(worker(name)).rejects.toThrow("must be ascii [a-z0-9-]");
    }
  });
  it("refuses bad base and unsupported review before creating a worktree", async () => {
    await expect(worker("sude-one", "--base", "bad")).rejects.toThrow("not a known commit-ish");
    await expect(runWorker(ctx, ["--review", "tieude-one", "tieude", repo])).rejects.toThrow("can_review = true");
    expect(fs.existsSync(path.join(ws.root, ".wt"))).toBe(false);
  });
  it("records the requested base and starts the worktree there", async () => {
    const base = git("rev-parse", "HEAD");
    git("-c", "user.email=tests@example.invalid", "-c", "user.name=Test", "commit", "-qm", "next", "--allow-empty");
    const placed = await worker("sude-one", "--base", base);
    expect(git("rev-parse", placed.branch)).toBe(base);
    expect(fs.readFileSync(path.join(ctx.runsDir, "sude-one.base"), "utf8")).toBe(base + "\n");
  });
  it("installs the fence, places metadata before start, and converges when repeated", async () => {
    vi.spyOn(ctx.deps, "installHook").mockImplementation((_harness, wt) => { fs.mkdirSync(path.join(wt, ".qq")); });
    const meta = vi.spyOn(herdr, "paneReportMetadata");
    const first = await worker("sude-one");
    ctx.deps.installHook = () => {};
    expect(await worker("sude-one")).toEqual(first);
    expect(fs.existsSync(path.join(first.worktree, ".qq"))).toBe(true);
    expect(meta).toHaveBeenCalledWith(first.pane, "quaqua", [
      ["grid_role", "worker"], ["grid_group", "example"], ["grid_owner", "cos"], ["grid_tab", "example-workers"],
      ["grid_ready", "1"], ["grid_farm", "farm"],
    ], undefined);
    expect(agent("sude-one")).toMatchObject({ role: "peer", pane_id: first.pane, kind: "sude" });
    expect(db.prepare("SELECT count(*) AS n FROM agent").get()?.n).toBe(1);
  });
  it("passes limits.pi_confirm_guard_allow to installHook, defaulting to all", async () => {
    const hook = vi.spyOn(ctx.deps, "installHook").mockImplementation(() => {});
    await worker("sude-a");
    expect(hook.mock.calls.at(-1)?.[3]).toBe("all");
    setting("limits.pi_confirm_guard_allow", "git push,rm -rf");
    await worker("sude-b");
    expect(hook.mock.calls.at(-1)?.[3]).toBe("git push,rm -rf");
    setting("limits.pi_confirm_guard_allow", "");
    await worker("sude-c");
    expect(hook.mock.calls.at(-1)?.[3]).toBe("");
  });
  it("refuses a peer caller and enforces the weighted cap", async () => {
    await worker("sude-owner");
    await expect(runWorker({ ...ctx, caller: "sude-owner" }, ["sude-child", "sude", repo]))
      .rejects.toThrow("a Peer can spawn nothing");
    setting("limits.weights", { sude: 2 });
    setting("limits.max_workers_per_orchestrator", 3);
    await expect(worker("sude-over")).rejects.toThrow("cos holds 2 worker slots, this spawn needs 2");
  });
  it("applies the tighter lead cap and uses the lead project", async () => {
    const id = project();
    db.prepare("INSERT INTO agent(name,role,kind,project_id,started_ms) VALUES ('example-lead','lead','ni',?,1)").run(id);
    setting("roles.lead.max_peers", 1);
    const leadCtx = { ...ctx, caller: "example-lead" };
    await runWorker(leadCtx, ["sude-child", "sude", repo]);
    expect(agent("sude-child")).toMatchObject({ project_id: id, spawner_id: agent("example-lead")?.id });
    await expect(runWorker(leadCtx, ["sude-over", "sude", repo])).rejects.toThrow("roles.lead.max_peers");
    setting("limits.max_workers_per_orchestrator", 0);
    await expect(runWorker(leadCtx, ["sude-over", "sude", repo])).rejects.toThrow("limits.max_workers_per_orchestrator");
  });
  it("takes the project worker cap from `quaqua config set`, so the N+1th spawn refuses", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await worker("sude-one");
    expect(configExec(db, ["set", "projects.example.max_workers", "2"])).toBe("set projects.example.max_workers");
    await worker("sude-two");
    await expect(worker("sude-three")).rejects.toThrow("worker cap 2 reached (2 active, projects.example.max_workers)");
    configExec(db, ["set", "projects.example.max_workers", "3"]);
    await worker("sude-three");
    await expect(worker("sude-four")).rejects.toThrow("worker cap 3 reached (3 active, projects.example.max_workers)");
  });
  it("refuses a repo whose WORKSPACE_PROTOCOL.md sets a cap and the project has no row, then only warns", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    fs.writeFileSync(path.join(repo, "WORKSPACE_PROTOCOL.md"), "```toml\nworker_cap = 6\n```\n");
    await expect(worker("sude-one")).rejects.toThrow("quaqua config set projects.example.max_workers <n>");
    expect(agent("sude-one")).toBeUndefined();
    expect(refusals(db).map((r) => r.reason).join("\n")).toContain("WORKSPACE_PROTOCOL.md still sets a worker cap");
    configExec(db, ["set", "projects.example.max_workers", "6"]);
    await worker("sude-one");
    await worker("sude-two");
    const lines = log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("WORKSPACE_PROTOCOL.md"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("no longer read");
    expect(lines[0]).toContain("cap is 6 from projects.example.max_workers");
  });
  it("freezes spawns on a stored 0 orchestrator cap instead of failing as a config error", async () => {
    setting("limits.max_workers_per_orchestrator", 0);
    await expect(worker("sude-zero")).rejects.toThrow("worker cap exceeded: cos holds 0 worker slots");
  });
  it("keeps a bad roles.lead.max_peers away from a CoS spawn and stops the Lead on it", async () => {
    const id = project();
    db.prepare("INSERT INTO agent(name,role,kind,project_id,started_ms) VALUES ('example-lead','lead','ni',?,1)").run(id);
    setting("roles.lead.max_peers", -1);
    await worker("sude-cos");
    await expect(runWorker({ ...ctx, caller: "example-lead" }, ["sude-child", "sude", repo]))
      .rejects.toThrow("roles.lead.max_peers: expected an integer");
  });
  it("warns on one topology signal, blocks on two, and records a valid solo override", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const plans = path.join(ws.root, "docs/plans/active");
    fs.mkdirSync(plans, { recursive: true });
    fs.writeFileSync(path.join(plans, "example.md"), "phases_left: 2");
    await worker("sude-one");
    expect(log).toHaveBeenCalledWith("warning: project 'example' is growing: 2 phases left in the active plan");
    await worker("sude-two");
    await expect(worker("sude-three")).rejects.toThrow("project 'example' needs a Lead");
    await expect(worker("sude-three", "--solo", "tiny")).rejects.toThrow("at least 10 characters");
    await worker("sude-three", "--solo", "isolated experiment");
    const memory = path.join(ws.root, "memory");
    expect(fs.readFileSync(path.join(memory, fs.readdirSync(memory)[0]!), "utf8")).toContain("- [example] solo override: isolated experiment");
  });
  it("requires consecutive memory days and bypasses the gate when a lead is open", async () => {
    const pid = project();
    const plans = path.join(ws.root, "docs/plans/active"), memory = path.join(ws.root, "memory");
    fs.mkdirSync(plans, { recursive: true });
    fs.mkdirSync(memory);
    fs.writeFileSync(path.join(plans, "example.md"), "phases_left: 2");
    for (const date of ["2026-01-01", "2026-01-03"]) fs.writeFileSync(path.join(memory, date + ".md"), "- [example] note");
    await worker("sude-one");
    fs.writeFileSync(path.join(memory, "2026-01-02.md"), "- [example] note");
    await expect(worker("sude-two")).rejects.toThrow("3 consecutive days");
    db.prepare("INSERT INTO agent(name,role,kind,project_id,started_ms) VALUES ('example-lead','lead','ni',?,1)").run(pid);
    await expect(worker("sude-two")).resolves.toMatchObject({ name: "sude-two" });
  });
  it("gives a second repo with the same basename a distinct project", async () => {
    await worker("sude-one");
    const other = path.join(ws.root, "other", "example");
    fs.mkdirSync(path.dirname(other));
    git("clone", "-q", repo, other);
    await runWorker(ctx, ["sude-two", "sude", other]);
    expect(db.prepare("SELECT slug FROM project ORDER BY id").all().map((row) => row.slug)).toEqual(["example", "example-2"]);
  });
  it("uses herdr's renumbered pane and fails if the move did not place it", async () => {
    const moved = herdr.seedPane("workers");
    vi.spyOn(ctx.deps, "arrangePane").mockImplementationOnce(async (_h, _db, _farm, pane) =>
      ({ moved: [[pane, moved]], unplaced: [] }))
      .mockImplementationOnce(async (_h, _db, _farm, pane) => ({ moved: [], unplaced: [pane] }));
    await expect(worker("sude-one")).resolves.toMatchObject({ pane: moved });
    expect(agent("sude-one")?.pane_id).toBe(moved);
    await expect(worker("sude-two")).rejects.toThrow("the move changed nothing");
    expect(agent("sude-two")).toBeUndefined();
  });
  it("refuses the builder's model and ignores bases without a known builder", () => {
    db.prepare("INSERT INTO agent(name,role,kind,started_ms) VALUES ('b1','peer','ni',1)").run();
    for (const base of [undefined, "main", "quaqua/nobody", "quaqua/b1"]) checkReviewModel(ctx, base, "sude");
    expect(refusals(db)).toEqual([]);
    expect(() => checkReviewModel(ctx, "quaqua/b1", "suhuynh")).toThrow("'ni' and 'suhuynh'");
    expect(refusals(db)).toHaveLength(1);
  });
});

describe("worker spawn caller", () => {
  const env = () => ({ runsDir: ctx.runsDir });
  const args = (name: string) => [name, "sude", repo];

  it.each([null, "cos"])("refuses an unmapped process even with claim %s", async (claim) => {
    await expect(workerSpawnAs(env(), ctx.deps, herdr, process.pid, ctx.anchor, claim, args("sude-one")))
      .rejects.toThrow("caller not identified");
    expect(agent("sude-one")).toBeUndefined();
    expect(fs.existsSync(path.join(ws.root, ".wt", "sude-one"))).toBe(false);
  });

  it("records the pane's owner and rejects a conflicting QQ_AGENT claim", async () => {
    // The peer resolver reads the same runs directory the CLI env names, as main.ts sets it.
    const prevRuns = process.env.QUAQUA_RUNS_DIR;
    process.env.QUAQUA_RUNS_DIR = ctx.runsDir;
    try {
      const cos = herdr.seedPane("cos");
      // This test process is the harness: its parent started it, as a pane shell does.
      herdr.setPaneProcesses(cos, process.ppid, [{ pid: process.pid, exe: "ni" }]);
      await herdr.agentStart("cos", "ni", cos, 5_000);
      // The daemon bound the harness `up` started there: the binding is on the cos
      // row, and the resolver reads it from the same kernel view.
      herdr.setStartTicks(process.pid, 4242);
      herdr.setProc(process.pid, { cwd: ws.root });
      registerProcFacts(herdr.procFacts());
      const db = openDb(path.join(ctx.runsDir, DB_FILE));
      try {
        db.prepare(
          "INSERT INTO agent (name, role, started_ms, pane_id, harness, pid, start_ticks, boot_id, session) " +
            "VALUES ('cos','cos',?,?,?,?,?,?,?)",
        ).run(Date.now(), cos, "ni", process.pid, 4242, "boot-fake", "");
      } finally {
        db.close();
      }
      await expect(workerSpawnAs(env(), ctx.deps, herdr, process.pid, ctx.anchor, "example-lead", args("sude-one")))
        .rejects.toThrow("QQ_AGENT claims 'example-lead' but this pane runs 'cos'");
    expect(agent("sude-one")).toBeUndefined();
    await workerSpawnWith(env(), ctx.deps, herdr, process.pid, ctx.anchor, args("sude-one"));
    expect(agent("sude-one")?.spawner_id).toBeNull();
    const lead = await runLead(ctx, ["example"]);
    herdr.setPanePids(cos, 0);
    herdr.setPanePids(lead.pane, process.pid);
    await expect(workerSpawnAs(env(), ctx.deps, herdr, process.pid, lead.pane, "other", args("sude-two")))
      .rejects.toThrow("QQ_AGENT claims 'other' but this pane runs 'example-lead'");
    await workerSpawnAs(env(), ctx.deps, herdr, process.pid, lead.pane, "example-lead", args("sude-two"));
    expect(agent("sude-two")?.spawner_id).toBe(agent("example-lead")?.id);
    } finally {
      registerProcFacts(null);
      if (prevRuns === undefined) delete process.env.QUAQUA_RUNS_DIR;
      else process.env.QUAQUA_RUNS_DIR = prevRuns;
    }
  });
});

describe("lead spawn", () => {
  it("registers integration branch, tags pane and sends kickoff after the brief", async () => {
    const id = project();
    const result = await runLead(ctx, ["example", "--task", "kickoff"]);
    expect(result).toMatchObject({ kind: "ni", integBranch: "quaqua/example-integ", kickoffSent: true });
    expect(agent("example-lead")).toMatchObject({ project_id: id, role: "lead", pane_id: result.pane });
    expect(git("rev-parse", result.integBranch)).toBe(git("rev-parse", "HEAD"));
    expect(herdr.prompts()).toEqual([["example-lead", expect.stringContaining("You are the Lead")], ["example-lead", "kickoff"]]);
    await expect(runLead(ctx, ["example"])).rejects.toThrow("already exists");
  });
  it("validates arguments and prints the next step if no kickoff is given", async () => {
    await expect(runLead(ctx, [])).rejects.toThrow("usage: lead spawn");
    await expect(runLead(ctx, ["Bad"])).rejects.toThrow("must be ascii");
    await expect(runLead(ctx, ["missing"])).rejects.toThrow("unknown project");
    project();
    await expect(runLead(ctx, ["example"])).resolves.toMatchObject({
      kickoffSent: false, next: 'NEXT: quaqua worker prompt example-lead "<kickoff>"',
    });
  });
  it("prompts nothing until ready", async () => {
    project();
    herdr.setReply(Verb.Wait, Reply.err("agent_not_ready"));
    await expect(runLead(ctx, ["example", "--task", "kickoff"])).rejects.toThrow("was spawned but not ready");
    expect(herdr.prompts()).toEqual([]);
  });
});

describe("spawn pane rollback", () => {
  const panes = () => herdr.paneLabels().map(([id]) => id);
  it.each(["agent_name_taken", "agent_pane_busy", "timeout", "agent_not_ready"])(
    "closes the pane it split when the start is refused with %s", async (code) => {
      herdr.refuseNextStart(code);
      await expect(worker("sude-one")).rejects.toThrow(`herdr refused the start: ${code}`);
      expect(agent("sude-one")).toBeUndefined();
      expect(herdr.closedPanes()).toHaveLength(1);
      expect(panes()).toEqual([ctx.anchor!]);
    });
  it("closes the pane it split when the start throws", async () => {
    herdr.setFault(Verb.Start, "EIO");
    await expect(worker("sude-one")).rejects.toThrow("herdr could not be run: fake transport error: EIO");
    expect(herdr.closedPanes()).toHaveLength(1);
    expect(panes()).toEqual([ctx.anchor!]);
  });
  it("closes the lead's pane it split when its start is refused", async () => {
    project();
    herdr.refuseNextStart("agent_pane_busy");
    await expect(runLead(ctx, ["example"])).rejects.toThrow("herdr refused the start: agent_pane_busy");
    expect(agent("example-lead")).toBeUndefined();
    expect(herdr.closedPanes()).toHaveLength(1);
    expect(panes()).toEqual([ctx.anchor!]);
  });
  it("never closes the pane an earlier agent already sits in", async () => {
    const first = await worker("sude-one");
    herdr.refuseNextStart("agent_name_taken");
    await expect(worker("sude-one")).rejects.toThrow("herdr refused the start: agent_name_taken");
    expect(herdr.closedPanes()).toEqual([]);
    expect(panes()).toEqual([ctx.anchor!, first.pane]);
  });
  it("reports a failed close without hiding the refusal", async () => {
    herdr.setReply(Verb.PaneClose, Reply.err("pane_busy"));
    herdr.refuseNextStart("agent_name_taken");
    const err = await worker("sude-one").then(() => undefined, (e: Error) => e);
    expect(err?.message).toStartWith("herdr refused the start: agent_name_taken");
    expect(err?.message).toContain("was left open: pane_busy");
    expect(herdr.closedPanes()).toEqual([]);
    expect(panes()).toHaveLength(2);
  });
  it("closes the split pane when tagging or placing it fails", async () => {
    herdr.setReply(Verb.PaneReportMetadata, Reply.err("bad_token"));
    await expect(worker("sude-one")).rejects.toThrow("herdr refused the pane tokens: bad_token");
    expect(panes()).toEqual([ctx.anchor!]);
    herdr.clearOverrides();
    vi.spyOn(ctx.deps, "arrangePane").mockRejectedValueOnce(new Error("grid down"));
    await expect(worker("sude-two")).rejects.toThrow("herdr could not place the pane: grid down");
    expect(panes()).toEqual([ctx.anchor!]);
  });
  it("closes the pane at the id a move gave it, not the one split", async () => {
    // herdr renumbers a pane when the move lands it; the fake cannot, so the renumbered id is a
    // seeded pane and the close is checked against that id.
    const moved = herdr.seedPane("workers");
    vi.spyOn(ctx.deps, "arrangePane").mockImplementationOnce(async (_h, _db, _farm, pane) =>
      ({ moved: [[pane, moved]], unplaced: [moved] }));
    await expect(worker("sude-one")).rejects.toThrow("the move changed nothing");
    expect(herdr.closedPanes()).toEqual([moved]);
  });
});

describe("spawn pane rollback through the real grid arrange", () => {
  const panes = () => herdr.paneLabels().map(([id]) => id);
  // The real arrangePane wiring from src/cli/modules.ts, so the onMove hand-off is under test.
  beforeEach(() => { ctx.deps.arrangePane = createSpawnCommandDeps().arrangePane; });

  it("closes the pane at the id a move gave it when arrange throws after the move", async () => {
    // herdr scopes pane ids to a workspace: a move that lands the pane elsewhere renumbers it, and
    // the pane list right after the move times out. The close has to follow the move, not the split.
    herdr.renumberOnMove();
    herdr.throwAfterMove("ETIMEDOUT");
    const err = await worker("sude-one").then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("herdr could not place the pane: fake transport error: ETIMEDOUT");
    expect(err?.message).not.toContain("was left open");
    const [now] = herdr.movedTo();
    expect(now).toBeString();
    expect(herdr.closedPanes()).toEqual([now!]);
    expect(panes()).toEqual([ctx.anchor!]);
    expect(agent("sude-one")).toBeUndefined();
  });

  it("keeps the pane's own id when the reported moves include another pane's", async () => {
    // `quaqua grid arrange` reports every pane it moved; only the pair whose old id is this
    // pane's follows the id the rollback closes.
    const own = herdr.seedPane("workers"), other = herdr.seedPane("main"), far = herdr.seedPane("elsewhere");
    vi.spyOn(ctx.deps, "arrangePane").mockImplementationOnce(async (_h, _db, _farm, pane) =>
      ({ moved: [[pane, own], [other, far]], unplaced: [own] }));
    await expect(worker("sude-one")).rejects.toThrow("the move changed nothing");
    expect(herdr.closedPanes()).toEqual([own]);
  });

  it("closes the pane it split when the agent row cannot be written after a good start", async () => {
    const started = vi.spyOn(herdr, "agentStart");
    db.exec("CREATE TRIGGER no_agent_row BEFORE INSERT ON agent BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await expect(worker("sude-one")).rejects.toThrow("database: disk full");
    expect(started).toHaveBeenCalledTimes(1);
    expect(agent("sude-one")).toBeUndefined();
    expect(herdr.closedPanes()).toHaveLength(1);
    expect(panes()).toEqual([ctx.anchor!]);
  });

  it("leaves a reused pane open when its tag or its arrange fails", async () => {
    const first = await worker("sude-one");
    herdr.setReply(Verb.PaneReportMetadata, Reply.err("bad_token"));
    await expect(worker("sude-one")).rejects.toThrow("herdr refused the pane tokens: bad_token");
    expect(herdr.closedPanes()).toEqual([]);
    herdr.clearOverrides();
    vi.spyOn(ctx.deps, "arrangePane").mockRejectedValueOnce(new Error("grid down"));
    await expect(worker("sude-one")).rejects.toThrow("herdr could not place the pane: grid down");
    expect(herdr.closedPanes()).toEqual([]);
    expect(panes()).toEqual([ctx.anchor!, first.pane]);
  });
});

describe("shared spawn path", () => {
  it("refuses a shared pane before asking herdr to start", async () => {
    const pane = herdr.seedPane("workers"), start = vi.spyOn(herdr, "agentStart");
    await spawnWith(db, herdr, ctx.deps, spec("ni-one", pane), 1, ready);
    await expect(spawnWith(db, herdr, ctx.deps, spec("ni-two", pane), 1, ready)).rejects.toMatchObject({ kind: "pane_busy" });
    expect(start).toHaveBeenCalledTimes(1);
  });
  it("accepts a trust dialog, waiting for a nonblank, dialog-free pane", async () => {
    const pane = herdr.seedPane("workers");
    const getDriver = ctx.deps.resolve;
    ctx.deps.resolve = (h) => ({ ...getDriver(h)!, trustsFolderDialog: true });
    herdr.setBlockNextStart(true);
    vi.spyOn(herdr, "agentWait").mockResolvedValueOnce(Reply.ok(""));
    vi.spyOn(herdr, "paneRead").mockResolvedValueOnce(Reply.ok("trust this folder")).mockResolvedValueOnce(Reply.ok(""))
      .mockResolvedValueOnce(Reply.ok("trust this folder")).mockResolvedValueOnce(Reply.ok("Claude ready"));
    const result = await spawnWith(db, herdr, ctx.deps, spec("ni-one", pane), 1, ready);
    expect(herdr.keys()).toEqual([["ni-one", ["down", "enter"]]]);
    expect(liveHarness(db, result.agentId)?.name).toBe(result.harness);
  });
  it("never records an unready or refused start", async () => {
    const pane = herdr.seedPane("workers");
    herdr.setReply(Verb.Start, Reply.err("agent_not_ready"));
    await expect(spawnWith(db, herdr, ctx.deps, spec("ni-one", pane), 1, ready)).rejects.toThrow("agent_not_ready");
    herdr.setReply(Verb.Start, Reply.err("agent_name_clash"));
    await expect(spawnWith(db, herdr, ctx.deps, spec("ni-one", pane), 1, ready)).rejects.toThrow("agent_name_clash");
    expect(agent("ni-one")).toBeUndefined();
  });
  it("roots lookup in the worktree or project repo, and does not wire it for a lead", async () => {
    const id = project(), lookup = vi.spyOn(ctx.deps, "codeLookupArgs").mockReturnValue(["--lookup"]);
    const start = vi.spyOn(herdr, "agentStart");
    const add = (name: string, role: "peer" | "lead", root?: string) => spawnWith(db, herdr, ctx.deps,
      { ...spec(name, herdr.seedPane("workers")), role, projectId: id }, 1, ready, root);
    await add("ni-one", "peer", "/worktree");
    await add("ni-two", "peer");
    await add("example-lead", "lead");
    expect(lookup.mock.calls.map((args) => args.slice(1))).toEqual([
      ["/worktree", path.join(ctx.runsDir, "lookup", "ni-one")],
      [repo, path.join(ctx.runsDir, "lookup", "ni-two")],
    ]);
    expect(start.mock.calls[0]?.[4]).toContain("--lookup");
    expect(start.mock.calls[2]?.[4]).not.toContain("--lookup");
  });
  it("holds a reused lookup home so a sweep cannot take it mid-spawn", async () => {
    const id = project();
    const lookup = path.join(ctx.runsDir, "lookup", "ni-again");
    // A worker that ended without cleanup left its home behind: the directory survives with an
    // aged mtime, and preparing it again only rewrites mcp.json inside it, which does not bump
    // the directory. Between that rewrite and the agent row, the name is not open yet.
    fs.mkdirSync(lookup, { recursive: true });
    fs.writeFileSync(path.join(lookup, "mcp.json"), "{}");
    const old = new Date(Date.now() - LOOKUP_HOME_GRACE_MS * 2);
    fs.utimesSync(lookup, old, old);
    vi.spyOn(ctx.deps, "codeLookupArgs").mockImplementation((_driver, _root, home) => {
      fs.writeFileSync(path.join(home, "mcp.json"), '{"mcpServers":{"code-lookup":{}}}');
      return ["--lookup"];
    });
    await spawnWith(db, herdr, ctx.deps, { ...spec("ni-again", herdr.seedPane("workers")), projectId: id }, 1, ready);
    // Simulate the window before the agent row exists: the name is not open, so only the home's
    // own age decides, and a sweep must not treat a home being prepared as abandoned.
    db.prepare("UPDATE agent SET ended_ms = 1 WHERE name = 'ni-again'").run();
    expect(sweepLookupHomes(db)).toEqual({ removed: [], errors: [] });
    expect(fs.existsSync(lookup)).toBe(true);
  });
  it("journals lookup misses separately without failing start", async () => {
    const lookup = vi.spyOn(ctx.deps, "codeLookupArgs").mockImplementation(() => { throw new Error("setup failed"); });
    const pane = herdr.seedPane("workers");
    await spawnWith(db, herdr, ctx.deps, spec("ni-one", pane), 1, ready, repo);
    expect(lookup).toHaveBeenCalledOnce();
    expect(db.prepare("SELECT workflow_id, kind FROM events").all()).toEqual([
      { workflow_id: "lookup:ni-one", kind: "code_lookup_skipped" },
    ]);
  });
});
