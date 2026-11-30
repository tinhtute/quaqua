import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "bun:test";
import { seed } from "../src/config/index.js";
import { openDb } from "../src/db/index.js";
import { Registry } from "../src/driver/index.js";
import { Reply } from "../src/herdr/index.js";
import { byWorkflow, close, open } from "../src/run/index.js";
import { addArtifact, capture, captureClosed, openSpawned, parse } from "../src/run/capture.js";
import { runCommand } from "../src/run/show.js";
import { TestWorkspace } from "../src/testkit/index.js";

const sessions = readFileSync(new URL("../../crates/qq-core/tests/run.rs", import.meta.url), "utf8");
const claude = sessions.match(/const CLAUDE_SESSION: &str = r#"([\s\S]*?)"#;/)![1]!;
const pi = sessions.match(/const PI_SESSION: &str = r#"([\s\S]*?)"#;/)![1]!;

it("captures native sessions idempotently and renders runs, artifacts and events", async () => {
  const ws = new TestWorkspace("run");
  const db = openDb(ws.dbPath());
  try {
    seed(db, readFileSync(new URL("../../crates/qq-core/tests/fixtures/team.toml", import.meta.url), "utf8"));
    db.exec(`
      INSERT INTO project (slug, created_ms) VALUES ('p', 1), ('other', 1);
      CREATE TABLE IF NOT EXISTS events (workflow_id TEXT NOT NULL, seq INTEGER NOT NULL,
        ts_ms INTEGER NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY (workflow_id, seq));
    `);
    const projects = join(ws.root, "projects");
    mkdirSync(join(projects, "repo"), { recursive: true });
    const claudePath = join(projects, "repo", "session.jsonl");
    const piPath = join(ws.root, "pi.jsonl");
    writeFileSync(claudePath, claude);
    writeFileSync(piPath, pi);
    const drivers = Registry.fromConfig([{ name: "opencode", driver: "generic", spec: null }]);
    for (const [name, harness, session, project] of [
      ["c1", "claude", "session", 1], ["p1", "pi", piPath, 1],
      ["g1", "opencode", "/missing", 1], ["o1", "claude", null, 2],
    ] as const) {
      const { lastInsertRowid } = db.prepare(`
        INSERT INTO agent (name, role, kind, project_id, pane_id, started_ms) VALUES (?, 'peer', 'ni', ?, 'p1', 1)
      `).run(name, project);
      const workflowId = `worker:${name}`;
      db.prepare("INSERT INTO workflow (id, kind, state, started_ms, updated_ms) VALUES (?, 'worker', 'running', 1, 1)")
        .run(workflowId);
      const row = { workflowId, agentId: Number(lastInsertRowid), taskId: null, kind: "ni", harness,
        model: "m-1", effort: "low", base: "main", nowMs: 1_000 };
      const id = open(db, row);
      expect(open(db, row)).toBe(id);
      const driver = drivers.get(harness)!;
      const got = capture(db, workflowId, driver, session, projects);
      expect(capture(db, workflowId, driver, session, projects)).toEqual(got);
      expect(got !== null).toBe(name === "c1" || name === "p1");
      addArtifact(db, id, "report", "runs/x.md", null);
      addArtifact(db, id, "report", "runs/x.md", null);
      expect(close(db, workflowId, "verified", "abc", 9_000)).toBe(true);
      expect(close(db, workflowId, "failed", null, 10_000)).toBe(false);
      expect(byWorkflow(db, workflowId)).toMatchObject({ id, outcome: "verified", endedMs: 9_000 });
    }
    db.exec(`
      INSERT INTO events VALUES ('worker:c1', 1, 1000, 'workflow_started', '{}'),
        ('lookup:c1', 1, 1100, 'lookup_skipped', '{}');
    `);
    const env = { runsDir: ws.runsDir() };
    const c = runCommand(env, ["show", "1"]);
    for (const text of ["run worker:c1", "tokens in=130 out=12", "cost unknown", "report runs/x.md",
      "events (2)", "lookup_skipped", "transcript (3)", 'Bash ok args={"command":"ls"} result="a.rs"']) {
      expect(c).toContain(text);
    }
    expect(c.match(/report runs\/x.md/g)).toHaveLength(1);
    expect(runCommand(env, ["show", "worker:p1"])).toContain("cost $0.7500");
    expect(runCommand(env, ["show", "worker:p1"])).toContain("tokens in=153 out=13");
    expect(runCommand(env, ["show", "worker:p1"])).toContain("bash error");
    expect(runCommand(env, ["show", "worker:g1"])).toContain("transcript (0)");
    expect(runCommand(env, ["list", "--project", "p"]).split("\n")).toHaveLength(3);
    expect(runCommand(env, ["list"]).split("\n")).toHaveLength(4);
    expect(() => runCommand(env, ["list", "--project", "missing"])).toThrow("no project");
    expect(() => runCommand(env, ["show", "missing"])).toThrow("no run");
    expect(() => capture(db, "worker:c1", drivers.get("claude")!, "gone", projects)).toThrow("no session file");

    const appendEvent = vi.fn().mockReturnValue(1);
    const paneGet = vi.fn().mockResolvedValue(Reply.ok(JSON.stringify({
      result: { pane: { agent_session: { value: claudePath } } },
    })));
    expect(await openSpawned(db, { paneGet }, "c1", 11_000)).toBeNull();
    await captureClosed({ appendEvent }, { paneGet }, drivers, ws.dbPath(), "worker:c1");
    expect(appendEvent).not.toHaveBeenCalled();
    paneGet.mockResolvedValue(Reply.ok("{}"));
    await captureClosed({ appendEvent }, { paneGet }, drivers, ws.dbPath(), "worker:c1");
    expect(appendEvent).toHaveBeenCalledWith("worker:c1", expect.objectContaining({
      kind: "run_capture_failed", payload_json: '{"reason":"herdr reports no agent session"}',
    }));
  } finally { db.close(); ws.cleanup(); }
});

it("keeps reported token totals but marks mixed missing Pi cost unknown", () => {
  const extra = JSON.stringify({ message: { role: "assistant", usage: { input: 1 } } });
  expect(parse("pi", pi + extra)).toMatchObject({ tokensIn: 154, tokensOut: 13, costUsd: null });
  expect(parse("claude", '{"message":{"role":"user","content":"hi"}}').tokensIn).toBeNull();
});
