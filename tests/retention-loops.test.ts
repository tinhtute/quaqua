import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, watch, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { waitFor } from "./helpers.js";
import { ack, apply, EXPIRY_DAYS, findingId } from "../src/monitoring/auditor/ack.js";
import { ackFinding, runAuditor, runDeterministicPrechecksAt } from "../src/monitoring/auditor/index.js";
import { dateHour } from "../src/monitoring/auditor/clock.js";
import { decide, file, install as installBacklog, taskFromProposal } from "../src/workspace/backlog/index.js";
import { Registry } from "../src/cli/index.js";
import { Daemon } from "../src/daemon/index.js";
import { SENSORS_JOB, tickAt } from "../src/daemon/schedule.js";
import { openDb } from "../src/core/db/index.js";
import { JOURNAL_SCHEMA_SQL } from "../src/core/engine/journal_sqlite.js";
import { StaticPeerCredProvider } from "../src/governance/identity/peer.js";
import { CODE_LOOKUP_TOOLS, codeLookupConfig, enabledTools, zbrainCheck } from "../src/workspace/kb/index.js";
import { compactHint } from "../src/governance/memory/drift.js";
import { extractPrincipleCitations, loadPlaybooks, parsePlaybook } from "../src/workspace/playbook/index.js";
import { call, createRequest, responseIntoResult } from "../src/core/rpc/index.js";
import { inject, setFor } from "../src/workspace/skills/index.js";
import { pullNow, shippedSources } from "../src/workspace/source/index.js";
import { permit, PiSupervisorAgent } from "../src/monitoring/supervisor/agent.js";
import { loadRun, SCORE_JOB, scoreNewRuns, scoreRuns } from "../src/monitoring/supervisor/job.js";
import { defaults, parseRubrics } from "../src/monitoring/supervisor/rubric.js";
import { TestWorkspace } from "./testkit/index.js";

const projectChange = { reversible: true, projects: 1, surfaces: [], externalEffect: false };
const rubric = { id: "rule-following", criterion: "Needs evidence", surface: "rule" } as const;
const testTemplates = fileURLToPath(new URL("../templates/workspace/", import.meta.url));

function endedRuns(db: ReturnType<typeof openDb>) {
  db.exec(`
    INSERT INTO harness (name, driver) VALUES ('claude', 'native');
    INSERT INTO kind (name, harness, model) VALUES ('builder', 'claude', 'example');
    INSERT INTO agent (id,name,role,started_ms) VALUES (1,'builder','peer',0);
    INSERT INTO run (id,agent_id,kind,harness,model,started_ms,ended_ms,cost_state) VALUES
      (1,1,'builder','claude','example',0,10,'unknown'),
      (2,1,'builder','claude','example',0,20,'unknown'),
      (3,1,'builder','claude','example',0,NULL,'unknown');
    INSERT INTO run_transcript VALUES (1,2,6,'assistant','actual evidence'), (1,1,5,'user','request');
    INSERT INTO run_tool_call (id,run_id,seq,ts_ms,tool,ok) VALUES (1,1,1,7,'Read',1);
  `);
}

describe("T9 retention loops and local tools", () => {
  let ws: TestWorkspace;
  let db: ReturnType<typeof openDb>;
  beforeEach(() => { ws = new TestWorkspace("t9"); db = openDb(ws.dbPath()); });
  afterEach(() => { if (db.isOpen) db.close(); ws.cleanup(); });

  it("derives risk and files approved work once", () => {
    db.exec("INSERT INTO project (id,slug,created_ms) VALUES (1,'repo',0)");
    const p = { loop: 1, projectId: 1, change: projectChange, text: {} };
    const high = file(db, { ...p, protocolFloor: "high" }, 1);
    expect(() => decide(db, high, "cos", true, null, 1)).toThrow("high risk");
    expect(db.prepare("SELECT * FROM decision").all()).toEqual([]);
    const low = file(db, p, 1);
    expect(() => taskFromProposal(db, low, "Fix", "engineer", null, 2)).toThrow("not approved");
    decide(db, low, "cos", true, "one project", 2);
    const task = taskFromProposal(db, low, "Fix", "engineer", null, 3);
    expect(taskFromProposal(db, low, "Duplicate", "engineer", null, 4)).toBe(task);
  });

  it("only accepts backlog decisions from the verified CoS", async () => {
    db.exec("INSERT INTO project (id,slug,created_ms) VALUES (1,'repo',0)");
    const id = file(db, { loop: 1, projectId: 1, change: projectChange, text: { observation: "Fix me" } }, 1);
    const daemon = Daemon.new(ws.runsDir(), { disableBackgroundLoops: true });
    const registry = new Registry();
    installBacklog(registry, daemon);
    let caller = "lead";
    daemon.requirePeer({
      resolve: async () => caller,
      resolvePane: async () => ({ caller, pane: "test-pane" }),
    }, new StaticPeerCredProvider({ pid: 1, uid: 1000 }));
    let done: Promise<void> | undefined;
    try {
      await new Promise<string>((ready, reject) => { done = daemon.serve(ready); done.catch(reject); });
      const decide = () => call(daemon.socket(), { ...createRequest("backlog.decide", { id, verdict: "approve" }), caller: "cos" });
      expect((await decide()).error?.code).toBe("refused");
      caller = "cos";
      expect(responseIntoResult(await decide())).toEqual({ id, status: "approved", task_id: 1 });
      expect(db.prepare("SELECT proposal_id, title FROM task").get()).toEqual({ proposal_id: id, title: "Fix me" });
    } finally {
      daemon.requestShutdown();
      await done;
    }
  });

  it("pulls deduplicated gate failures and owner ideas into the backlog", async () => {
    db.exec(JOURNAL_SCHEMA_SQL);
    db.exec("INSERT INTO project (id,slug,created_ms) VALUES (7,'repo',0)");
    const event = db.prepare("INSERT INTO events VALUES ('farm', ?, 1, 'pause_for_approval', ?)");
    event.run(1, JSON.stringify({ reason: "blocked 4: check_failed: gate" }));
    event.run(2, JSON.stringify({ reason: "blocked 4: check_failed: retry" }));
    db.prepare("INSERT INTO snapshots VALUES ('farm', 2, ?)").run(JSON.stringify({ input: { project_id: 7 } }));
    const ideas = path.join(ws.root, "inbox", "ideas");
    mkdirSync(ideas, { recursive: true });
    writeFileSync(path.join(ideas, "idea.md"), "# Improve setup\nExplain first run.");
    writeFileSync(path.join(ideas, ".skip.md"), "# Ignore");
    expect(await pullNow(db, shippedSources(ws.root), 3)).toHaveLength(2);
    expect(await pullNow(db, shippedSources(ws.root), 4)).toEqual([]);
    expect(db.prepare("SELECT loop, risk, project_id, question FROM proposal ORDER BY id").all()).toEqual([
      { loop: 1, risk: "low", project_id: 7, question: null },
      { loop: 3, risk: "high", project_id: null, question: "build: Improve setup?" },
    ]);
  });

  it("downgrades unquoted zeroes and saves quoted findings only once", async () => {
    endedRuns(db);
    expect(loadRun(db, 1)).toMatchObject({
      transcript: [["user", "request"], ["assistant", "actual evidence"]], toolCalls: [["Read", true]],
    });
    const scorer = { score: (_: unknown, run: { runId: number }) =>
      ({ value: 0, quote: run.runId === 1 ? "actual evidence" : " " }) };
    const agent = new PiSupervisorAgent();
    const report = await scoreRuns(db, [rubric], scorer, agent, 21);
    expect(report).toMatchObject({ scored: 2, low: 1, errors: [] });
    expect(report.proposals).toHaveLength(1);
    expect(db.prepare("SELECT value FROM score ORDER BY run_id").all()).toEqual([{ value: 0 }, { value: 1 }]);
    expect(db.prepare("SELECT risk, surface FROM proposal").get()).toEqual({ risk: "high", surface: "rule" });
    expect((await scoreRuns(db, [rubric], scorer, agent, 22)).scored).toBe(0);
    expect(() => permit("write-file")).toThrow("read-only");
  });

  it("skips scoring history and advances the schedule cursor past reported errors", async () => {
    endedRuns(db);
    const calls: number[] = [];
    const scorer = { score: (_: unknown, run: { runId: number }): never => {
      calls.push(run.runId);
      throw new Error("scorer unavailable");
    } };
    const agent = new PiSupervisorAgent();
    expect((await scoreNewRuns(db, [rubric], scorer, agent, 20)).scored).toBe(0);
    db.exec("UPDATE run SET ended_ms = 25 WHERE id = 3");
    expect((await scoreNewRuns(db, [rubric], scorer, agent, 26)).errors).toEqual(["run 3 'rule-following': scorer unavailable"]);
    expect((await scoreNewRuns(db, [rubric], scorer, agent, 27)).errors).toEqual([]);
    expect(calls).toEqual([3]);
    expect(db.prepare("SELECT cursor_ms FROM schedule WHERE name = ?").get(SCORE_JOB)?.cursor_ms).toBe(25);
  });

  it("runs the configured real schedule against a fake scorer executable", async () => {
    endedRuns(db);
    const scorer = path.join(ws.root, "scorer");
    writeFileSync(scorer, '#!/bin/sh\ngrep -q "actual evidence" && printf \'{"score":0,"quote":"actual evidence"}\' || printf \'{"score":2}\'\n', { mode: 0o700 });
    const rubrics = path.join(ws.root, "supervisor");
    mkdirSync(rubrics);
    writeFileSync(path.join(rubrics, "rubrics.toml"), '[[rubric]]\nid = "rule-following"\ncriterion = "Needs evidence"');
    db.prepare("INSERT INTO setting VALUES (?, ?)").run("limits.supervisor_scorer", JSON.stringify(scorer));
    db.prepare("UPDATE schedule SET cursor_ms = 0, next_due_ms = 20 WHERE name = ?").run(SCORE_JOB);
    expect(await tickAt(ws.runsDir(), 22)).toEqual([]);
    expect(db.prepare("SELECT value FROM score ORDER BY run_id").all()).toEqual([{ value: 0 }, { value: 2 }]);
  });

  it("cancels an active scorer on daemon shutdown without skipping unscored runs", async () => {
    endedRuns(db);
    const scorer = path.join(ws.root, "scorer");
    writeFileSync(scorer, '#!/bin/sh\nsleep 3 &\nprintf "%s\\n" "$!" >> "$(dirname "$0")/scorer-started"\nwait\n', { mode: 0o700 });
    db.prepare("INSERT INTO setting VALUES (?, ?)").run("limits.supervisor_scorer", JSON.stringify(scorer));
    db.prepare("UPDATE schedule SET cursor_ms = 0, next_due_ms = 0 WHERE name = ?").run(SCORE_JOB);
    const daemon = Daemon.new(ws.runsDir());
    const watcher = new AbortController();
    let done: Promise<void> | undefined;
    try {
      const timeout = AbortSignal.timeout(2000);
      await new Promise<void>((resolve, reject) => {
        timeout.addEventListener("abort", () => reject(timeout.reason), { once: true, signal: watcher.signal });
        watch(ws.root, { signal: watcher.signal }, (event, name) => {
          if ((event === "change" || event === "rename") && name === "scorer-started") resolve();
        });
        done = daemon.serve();
        done.catch(reject);
      });
    } finally {
      watcher.abort();
      daemon.requestShutdown();
      await done;
    }
    const worker = readFileSync(path.join(ws.root, "scorer-started"), "utf8").trim();
    expect(worker).toMatch(/^\d+$/);
    await waitFor(() => {
      const state = spawnSync("ps", ["-o", "stat=", "-p", worker], { encoding: "utf8" });
      expect(state.error).toBeUndefined();
      expect(state.stdout.trim()).toMatch(/^(?:Z.*)?$/);
    }, { timeout: 750 });
    expect(db.prepare("SELECT cursor_ms FROM schedule WHERE name = ?").get(SCORE_JOB)?.cursor_ms).toBe(0);
    expect(db.prepare("SELECT * FROM score").all()).toEqual([]);
    writeFileSync(scorer, '#!/bin/sh\ncat >/dev/null\nprintf \'{"score":2}\'\n', { mode: 0o700 });
    db.prepare("UPDATE schedule SET next_due_ms = 0 WHERE name = ?").run(SCORE_JOB);
    expect(await tickAt(ws.runsDir(), Date.now())).toEqual([]);
    expect(db.prepare("SELECT DISTINCT run_id FROM score ORDER BY run_id").all()).toEqual([{ run_id: 1 }, { run_id: 2 }]);
  });

  it("writes a clean deterministic audit and applies stable finding acknowledgments", async () => {
    const out = path.join(ws.root, "audit.md");
    await expect(runAuditor({ repo: ws.root, out, dryRun: true })).resolves.toBe(out);
    expect(readFileSync(out, "utf8")).toContain("Verdict: clean");
    const old = "- rules/sample.md:42: expired rule";
    const newLine = "- rules/sample.md:46: expired rule";
    expect(findingId(old)).toBe(findingId(newLine));
    const [shown, store] = apply([old], "", 1);
    expect(shown).toEqual([old]);
    expect(apply([newLine], ack(store, findingId(old))!, 2)[0]).toEqual([]);
    expect(apply([newLine], store, EXPIRY_DAYS * 86400 + 2)[0]).toEqual([]);
  });

  it("preserves an existing full audit from the same hour as a sensor run", async () => {
    const now = Date.now();
    const hour = dateHour(new Date(now));
    const reports = path.join(ws.root, "reports");
    mkdirSync(reports, { recursive: true });
    const full = path.join(reports, `audit-${hour}.md`);
    writeFileSync(full, "Verdict: model-only finding\n");
    db.prepare("UPDATE schedule SET next_due_ms = ? WHERE name = ?").run(now, SENSORS_JOB);
    expect(await tickAt(ws.runsDir(), now)).toEqual([]);
    expect(readFileSync(full, "utf8")).toBe("Verdict: model-only finding\n");
    expect(readFileSync(path.join(reports, "sensors", `audit-${hour}.md`), "utf8")).toContain("Verdict: clean");
    expect(compactHint(ws.root, false)).toContain(`- ${full}`);
  });

  it("flags unresolved pipelines and missing mail citations without hiding live findings", async () => {
    db.exec("INSERT INTO mail (sender, recipient, kind, body, created_ms) VALUES ('lead','cos','handoff','see runs/missing.md',1)");
    writeFileSync(path.join(ws.runsDir(), "pipeline-port.md"), "- status: disputed\n");
    const line = "- runs/pipeline-port.md: status disputed but no memory/YYYY-MM-DD.md line names pipeline-port";
    const live = "- mail #1 (lead): handoff cites 'runs/missing.md' that does not exist";
    expect(runDeterministicPrechecksAt(ws.root, [2026, 11, 29], Date.now() / 1000)).toEqual([line, live]);
    const out = path.join(ws.root, "audit.md");
    await runAuditor({ repo: ws.root, out, dryRun: true });
    expect(readFileSync(out, "utf8")).toContain(`[ack id: ${findingId(line)}]`);
    ackFinding(ws.root, findingId(line));
    await runAuditor({ repo: ws.root, out, dryRun: true });
    expect(readFileSync(out, "utf8")).toContain(`${live}\n\n## Workers\n- none\n\nVerdict: 1 findings`);
  });

  it("flags an accept that cites a report whose line 1 is a bare BLOCKED or DISPUTED", () => {
    writeFileSync(path.join(ws.runsDir(), "sude-gone.md"), "BLOCKED\n## Blockers\nwaiting on the registry\n");
    writeFileSync(path.join(ws.runsDir(), "sude-wrong.md"), "DISPUTED\n## Challenge\nnone\n");
    db.exec("INSERT INTO mail (sender, recipient, kind, body, created_ms) VALUES ('lead','cos','accept','see runs/sude-gone.md and runs/sude-wrong.md',1)");
    expect(runDeterministicPrechecksAt(ws.root, [2026, 11, 29], Date.now() / 1000)).toEqual([
      "- mail #1 (lead): accept cites 'runs/sude-gone.md' with Outcome: BLOCKED",
      "- mail #1 (lead): accept cites 'runs/sude-wrong.md' with Outcome: DISPUTED",
    ]);
  });

  it("audits pipeline reports and mail in the daemon's relocated runs directory", async () => {
    const now = Date.now();
    db.exec("INSERT INTO mail (sender, recipient, kind, body, created_ms) VALUES ('lead','cos','handoff','see runs/pipeline-port.md and runs/missing.md',1)");
    writeFileSync(path.join(ws.runsDir(), "pipeline-port.md"), "- status: disputed\n");
    db.prepare("UPDATE schedule SET next_due_ms = ? WHERE name = ?").run(now, SENSORS_JOB);
    db.close();
    const relocated = path.join(ws.root, "relocated");
    renameSync(ws.runsDir(), relocated);
    expect(await tickAt(relocated, now)).toEqual([]);
    const report = readFileSync(path.join(ws.root, "reports", "sensors", `audit-${dateHour(new Date(now))}.md`), "utf8");
    expect(report).toContain("runs/pipeline-port.md: status disputed");
    expect(report).toContain("handoff cites 'runs/missing.md' that does not exist");
    expect(report).not.toContain("handoff cites 'runs/pipeline-port.md' that does not exist");
  });

  it("reads only the final expiry tag on each rule line", () => {
    const rules = path.join(ws.root, "rules");
    mkdirSync(rules, { recursive: true });
    writeFileSync(path.join(rules, "expiry.md"), [
      "Future rule mentions [expires: example] [expires: 2027-01-01]",
      "Past rule mentions [expires: example] [expires: 2026-01-01]",
      "Malformed rule mentions [expires: example] [expires: 2026-99-01]",
    ].join("\n"));
    expect(runDeterministicPrechecksAt(ws.root, [2026, 11, 29], Date.now() / 1000)).toEqual([
      "- expired rule: rules/expiry.md:2: Past rule mentions [expires: example] [expires: 2026-01-01]",
      "- malformed expiry: rules/expiry.md:3: Malformed rule mentions [expires: example] [expires: 2026-99-01]",
    ]);
  });

  it("loads shipped playbooks and keeps skill and code access scoped to roles", () => {
    const principles = path.join(testTemplates, "principles");
    const books = loadPlaybooks(path.join(testTemplates, "playbooks"), principles);
    expect(books.map(b => b.name)).toContain("feature");
    expect(extractPrincipleCitations("principle-_ and principle-prove-it-works")).toEqual(["principle-prove-it-works"]);
    expect(() => parsePlaybook("---\nname: example\nwhen: anytime\n---\n## Orchestrator\n## Worker\n1. See principle-absent", principles))
      .toThrow("unknown principle");
    expect(defaults()).toHaveLength(17);
    expect(() => parseRubrics('[[rubric]]\nid="x"\ncriterion="X"\n[[rubric]]\nid="x"\ncriterion="Y"')).toThrow("duplicate");
    expect(setFor("supervisor")).toEqual([]);
    expect(setFor("lead").some(s => s.path.endsWith("/herdr-orchestration/SKILL.md"))).toBe(true);
    expect(inject({ driver: () => "generic", herdrKind: () => "generic" }, "peer", ws.root))
      .toMatchObject({ kind: "prompt", text: expect.stringContaining("playbooks/feature.md") });
    expect(() => zbrainCheck("supervisor-agent", "mcp__zbrain__claim_draft")).toThrow("only the CoS");
    const project = path.join(ws.root, "project");
    mkdirSync(project);
    expect(() => codeLookupConfig(project, path.join(project, "home"), ["typescript"])).toThrow("outside the project");
    const lookup = codeLookupConfig(project, path.join(ws.root, "serena"), ["typescript"]);
    const yml = readFileSync(lookup.projectYml, "utf8");
    expect(yml).toContain("read_only: true");
    expect(enabledTools(yml)).toEqual(CODE_LOOKUP_TOOLS);
  });
});
