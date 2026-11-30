import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { assemble, MODULES } from "../src/cli/modules.js";
import { EXIT_UNREACHABLE, EXIT_USAGE } from "../src/cli/index.js";
import { Daemon } from "../src/daemon/index.js";
import { openDb } from "../src/core/db/index.js";
import { FakeHerdr } from "../src/orchestration/herdr/fake.js";
import { StaticPeerCredProvider } from "../src/governance/identity/peer.js";
import {
  BUN_INTEG_CHECK_CMD,
  BUN_SUBDIR_INTEG_CHECK_CMD,
  INTEG_CHECK_CMD,
  mergeCmd,
  resolveCheck,
  TS_INTEG_CHECK_CMD,
  TS_SUBDIR_INTEG_CHECK_CMD,
} from "../src/orchestration/merge/index.js";
import { call, createRequest } from "../src/core/rpc/index.js";
import { TestWorkspace } from "./testkit/index.js";
import { registerPipeline } from "../src/orchestration/task/pipeline_io.js";
import { disputes, parseVerdict, verdictAsk } from "../src/orchestration/task/report_contract.js";

const workspaces: TestWorkspace[] = [];
const tempDirs: string[] = [];

function freshWorkspace(): TestWorkspace {
  const ws = new TestWorkspace("qq-t10-");
  workspaces.push(ws);
  return ws;
}

function freshDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (workspaces.length > 0) workspaces.pop()!.cleanup();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Wave 3 CLI wiring", () => {
  it("wires all 22 MODULES without command or verb collisions", () => {
    const ws = freshWorkspace();
    expect(MODULES).toHaveLength(22);

    const { registry, daemon } = assemble({ runsDir: ws.runsDir() }, new FakeHerdr());
    const usage = registry.usage();
    for (const command of [
      "auditor",
      "backlog",
      "call",
      "config",
      "daemon",
      "gate",
      "grid",
      "identity",
      "inbox",
      "init",
      "lead",
      "mail",
      "memory",
      "merge",
      "ping",
      "pipeline",
      "playbook",
      "push",
      "roster",
      "run",
      "signal",
      "source",
      "status",
      "stop",
      "supervisor",
      "task",
      "transcripts",
      "up",
      "worker",
    ]) {
      expect(usage).toContain(`  ${command}`);
    }
    expect(daemon.runsDir()).toBe(ws.runsDir());
  });

  it("registers merge as one JSON request forwarded to the verb", async () => {
    const ws = freshWorkspace();
    const env = { runsDir: ws.runsDir() };
    await expect(mergeCmd(env, [])).rejects.toMatchObject({ code: EXIT_USAGE });
    await expect(mergeCmd(env, ["{"])).rejects.toMatchObject({ code: EXIT_USAGE });
    // No daemon behind this runsDir: the command must fail to reach it, not parse differently.
    await expect(
      mergeCmd(env, ['{"repo":"/nowhere","integ":"quaqua/x-integ","entries":[]}']),
    ).rejects.toMatchObject({ code: EXIT_UNREACHABLE });
  });

  it("defaults merge.check to Bun or npm commands for TypeScript repos", async () => {
    const rootBun = freshDir("qq-merge-root-bun-");
    fs.writeFileSync(path.join(rootBun, "bun.lock"), "{}\n");
    expect(await resolveCheck(undefined, "feat-integ", rootBun)).toBe(BUN_INTEG_CHECK_CMD);

    const subdirBun = freshDir("qq-merge-subdir-bun-");
    fs.mkdirSync(path.join(subdirBun, "ts"));
    fs.writeFileSync(path.join(subdirBun, "ts", "bun.lock"), "{}\n");
    expect(await resolveCheck(undefined, "feat-integ", subdirBun)).toBe(BUN_SUBDIR_INTEG_CHECK_CMD);

    const rootTs = freshDir("qq-merge-root-ts-");
    fs.writeFileSync(path.join(rootTs, "package-lock.json"), "{}\n");
    expect(await resolveCheck(undefined, "feat-integ", rootTs)).toBe(TS_INTEG_CHECK_CMD);

    const subdirTs = freshDir("qq-merge-subdir-ts-");
    fs.mkdirSync(path.join(subdirTs, "ts"));
    fs.writeFileSync(path.join(subdirTs, "ts", "package-lock.json"), "{}\n");
    expect(await resolveCheck(undefined, "feat-integ", subdirTs)).toBe(TS_SUBDIR_INTEG_CHECK_CMD);

    const rustRepo = freshDir("qq-merge-rust-");
    fs.writeFileSync(path.join(rustRepo, "Cargo.toml"), "[workspace]\n");
    expect(await resolveCheck(undefined, "feat-integ", rustRepo)).toBe(INTEG_CHECK_CMD);
  });

  it("enforces caller authorization on RPC pipeline cancel and signal", async () => {
    const ws = freshWorkspace();
    const herdr = new FakeHerdr();
    const daemon = Daemon.new(ws.runsDir(), { herdr, disableBackgroundLoops: true });
    let activeCaller = "lead-p1";
    daemon.requirePeer(
      {
        resolve: async () => activeCaller,
        resolvePane: async () => ({ caller: activeCaller, pane: "p1" }),
      },
      new StaticPeerCredProvider({ pid: 1, uid: process.getuid!() }),
    );

    const db = openDb(ws.dbPath());
    try {
      db.prepare("INSERT INTO project (id, slug, repo_path, integ_branch, created_ms) VALUES (1, 'p1', '/tmp/p1', 'p1-integ', 1)").run();
      db.prepare("INSERT INTO project (id, slug, repo_path, integ_branch, created_ms) VALUES (2, 'p2', '/tmp/p2', 'p2-integ', 1)").run();
      db.prepare("INSERT INTO agent (name, role, project_id, pane_id, started_ms) VALUES ('cos', 'cos', NULL, 'p0', 1)").run();
      db.prepare("INSERT INTO agent (name, role, project_id, pane_id, started_ms) VALUES ('lead-p1', 'lead', 1, 'p1', 1)").run();
      db.prepare("INSERT INTO agent (name, role, project_id, pane_id, started_ms) VALUES ('lead-p2', 'lead', 2, 'p2', 1)").run();
      db.prepare("INSERT INTO agent (name, role, project_id, pane_id, started_ms) VALUES ('peer-1', 'peer', 1, 'p3', 1)").run();
      db.prepare("INSERT OR IGNORE INTO harness (name, driver) VALUES ('claude', 'native'), ('pi', 'native')").run();
      db.prepare("INSERT OR IGNORE INTO kind (name, harness, model, effort, can_review) VALUES ('b-kind', 'claude', 'claude-sonnet', NULL, 0)").run();
      db.prepare("INSERT OR IGNORE INTO kind (name, harness, model, effort, can_review) VALUES ('r-kind', 'pi', 'gpt-5', NULL, 1)").run();
    } finally {
      db.close();
    }

    registerPipeline(daemon, {
      herdr,
      runsDir: ws.runsDir(),
      graph: { unverifiedParents: () => [], settle: () => {} },
      review: { disputes, parseVerdict, verdictAsk },
      watch: () => {},
      existingPane: () => null,
      spawnPlaced: () => ({}),
      resolveRef: () => undefined,
      protectedInteg: () => false,
      merge: async () => [],
    });

    let ready!: (socket: string) => void;
    const socketReady = new Promise<string>((resolve) => { ready = resolve; });
    const serving = daemon.serve(ready);
    const socket = await socketReady;
    try {
      // Start a pipeline owned by project 1 as lead-p1.
      activeCaller = "lead-p1";
      const started = await call(
        socket,
        createRequest("pipeline", {
          task: "sec-test",
          brief: "brief.md",
          branch: "feat/sec",
          builder_kind: "b-kind",
          reviewer_kind: "r-kind",
          repo: "/tmp/p1",
          integ: "p1-integ",
          pane: "p1",
          project_id: 1,
        }),
      );
      expect(started, JSON.stringify(started)).toMatchObject({ ok: true });

      // 1) Inactive/unknown caller cannot cancel via `pipeline` or `signal`.
      activeCaller = "ghost";
      const ghostCancel = await call(socket, createRequest("pipeline", { cancel: "sec-test" }));
      expect(ghostCancel.ok).toBe(false);
      if (!ghostCancel.ok) expect(ghostCancel.error.code).toBe("refused");

      const ghostSig = await call(
        socket,
        createRequest("signal", { workflow: "pipeline:sec-test", source: "pipeline", name: "cancel", payload: null }),
      );
      expect(ghostSig.ok).toBe(false);
      if (!ghostSig.ok) expect(ghostSig.error.code).toBe("refused");

      // 2) Peer caller cannot cancel via `pipeline` or send `resume`/`cancel` via `signal`.
      activeCaller = "peer-1";
      const peerCancel = await call(socket, createRequest("pipeline", { cancel: "sec-test" }));
      expect(peerCancel.ok).toBe(false);
      if (!peerCancel.ok) expect(peerCancel.error.code).toBe("refused");

      const peerSig = await call(
        socket,
        createRequest("signal", { workflow: "pipeline:sec-test", source: "pipeline", name: "resume", payload: null }),
      );
      expect(peerSig.ok).toBe(false);
      if (!peerSig.ok) expect(peerSig.error.code).toBe("refused");

      // 3) Lead of project 2 cannot cancel or signal project 1's pipeline.
      activeCaller = "lead-p2";
      const otherLeadCancel = await call(socket, createRequest("pipeline", { cancel: "sec-test" }));
      expect(otherLeadCancel.ok).toBe(false);
      if (!otherLeadCancel.ok) expect(otherLeadCancel.error.code).toBe("refused");

      const otherLeadSig = await call(
        socket,
        createRequest("signal", { workflow: "pipeline:sec-test", source: "pipeline", name: "cancel", payload: null }),
      );
      expect(otherLeadSig.ok).toBe(false);
      if (!otherLeadSig.ok) expect(otherLeadSig.error.code).toBe("refused");

      // 4) Lead of project 1 IS allowed to cancel its own pipeline.
      activeCaller = "lead-p1";
      const okCancel = await call(socket, createRequest("pipeline", { cancel: "sec-test" }));
      expect(okCancel.ok).toBe(true);
    } finally {
      daemon.requestShutdown();
      await serving;
    }
  });
});
