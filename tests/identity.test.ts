import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import {
  FOREIGN_UID,
  PRINCIPAL,
  UNMAPPED_PEER,
} from "../src/core/contracts/index.js";
import { openDb } from "../src/core/db/index.js";
import { DB_FILE } from "../src/core/db/path.js";
import { FakeHerdr } from "../src/orchestration/herdr/index.js";
import {
  cosLabelIn,
  DEFAULT_COS_LABEL,
  farmOf,
  heal,
  HerdrPaneOps,
  isEligibleWorkspace,
  loadCosIdentity,
  recordIdentity,
  retagCos,
  type PaneOps,
} from "../src/governance/identity/index.js";
import {
  ancestry,
  getSocketFd,
  HerdrPeers,
  OsPeerCredProvider,
  ownUid,
  StaticPeerCredProvider,
} from "../src/governance/identity/peer.js";
import { CALLER_LOOKUP_VERB, registerCallerVerb } from "../src/daemon/caller.js";
import { RpcError, type JsonValue } from "../src/core/rpc/index.js";
import { TestWorkspace } from "./testkit/index.js";

class FakePaneOps implements PaneOps {
  panes = new Map<string, Record<string, JsonValue>>();
  reports: Array<{
    pane: string;
    source: string;
    tokens: Array<[string, string]>;
    displayAgent: string | null;
  }> = [];

  async paneGet(pane: string): Promise<JsonValue> {
    const p = this.panes.get(pane);
    if (!p) throw new Error(`pane '${pane}' not found`);
    return { result: { pane: p } };
  }

  async paneReportMetadata(
    pane: string,
    source: string,
    tokens: ReadonlyArray<readonly [string, string]>,
    displayAgent: string | null,
  ): Promise<void> {
    this.reports.push({
      pane,
      source,
      tokens: tokens.map(([k, v]) => [k, v]),
      displayAgent,
    });
    const cur = this.panes.get(pane) ?? {};
    const existingTokens =
      cur.tokens && typeof cur.tokens === "object" && !Array.isArray(cur.tokens)
        ? { ...(cur.tokens as Record<string, JsonValue>) }
        : {};
    for (const [k, v] of tokens) {
      existingTokens[k] = v;
    }
    this.panes.set(pane, {
      ...cur,
      tokens: existingTokens,
      display_agent: displayAgent,
    });
  }
}

/** One open `agent` row as the daemon's spawn writes it. */
function seedAgentRow(
  runsDir: string,
  name: string,
  role: string,
  pane: string,
  ended = false,
): void {
  const db = openDb(path.join(runsDir, DB_FILE));
  try {
    db.prepare(
      "INSERT INTO agent (name, role, started_ms, pane_id, ended_ms) VALUES (?, ?, ?, ?, ?)",
    ).run(name, role, Date.now(), pane, ended ? Date.now() : null);
  } finally {
    db.close();
  }
}

/** What the daemon answers to `caller.lookup` for an identified caller. */
function callerAnswer(caller: string, pane: string | null): Record<string, unknown> {
  let handler: ((ctx: unknown, req: unknown) => unknown) | null = null;
  registerCallerVerb({
    registerVerb: (_name: string, h: never) => {
      handler = h;
    },
  } as never);
  if (!handler) throw new Error("caller.lookup was not registered");
  return handler({}, { verb: CALLER_LOOKUP_VERB, caller, caller_pane: pane }) as Record<
    string,
    unknown
  >;
}

describe("identity/peer", () => {
  it("ancestry walks parents and stops at init or cycle", () => {
    const parents = new Map<number, number>([
      [100, 50],
      [50, 20],
      [20, 1],
    ]);
    expect(ancestry(100, (p) => parents.get(p) ?? null)).toEqual([100, 50, 20]);

    const cycle = new Map<number, number>([
      [10, 20],
      [20, 10],
    ]);
    expect(ancestry(10, (p) => cycle.get(p) ?? null)).toEqual([10, 20]);
  });

  it("StaticPeerCredProvider returns fixed credentials", () => {
    const prov = new StaticPeerCredProvider({ pid: 42, uid: 1000 });
    expect(prov.getPeerCred(7)).toEqual({ pid: 42, uid: 1000 });
  });

  it("reads a real socket peer through the kernel, naming the caller and not us", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qq-peercred-"));
    const sock = path.join(dir, "peer.sock");
    const provider = new OsPeerCredProvider();
    let child: ReturnType<typeof Bun.spawn> | null = null;
    try {
      const cred = await new Promise<{ pid: number; uid: number; gid?: number }>((resolve, reject) => {
        const server = net.createServer((conn) => {
          try {
            const fd = getSocketFd(conn);
            if (fd === null) throw new Error("no socket file descriptor on the accepted connection");
            resolve(provider.getPeerCred(fd));
          } catch (err) {
            reject(err);
          } finally {
            conn.destroy();
            server.close();
          }
        });
        server.once("error", reject);
        server.listen(sock, () => {
          // A separate process so the pid read is the peer's, never this one's.
          child = Bun.spawn([
            process.execPath,
            "-e",
            `require("net").connect(${JSON.stringify(sock)}).on("error", () => process.exit(1))`,
          ]);
        });
      });
      expect(child).not.toBeNull();
      expect(cred.pid).toBe(child!.pid);
      expect(cred.uid).toBe(ownUid());
      if (process.platform === "linux") expect(cred.gid).toBe(process.getgid!());
    } finally {
      child?.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses foreign UID with foreign_uid", async () => {
    const herdr = new FakeHerdr();
    const peers = new HerdrPeers(herdr, null, () => null, 1000);
    await expect(peers.resolvePane({ pid: 123, uid: 1001 })).rejects.toMatchObject({
      code: FOREIGN_UID,
    });
  });

  it("resolves the CoS pane its identity record names and keeps one open cos row", async () => {
    const ws = new TestWorkspace("peer-cos");
    try {
      openDb(path.join(ws.runsDir(), DB_FILE)).close();

      const herdr = new FakeHerdr();
      const cosPane = herdr.seedPane("main");
      herdr.setPanePids(cosPane, 500);
      await herdr.agentStart("cos", "claude", cosPane, 5_000);
      // The CoS pane's own SessionStart hook records it; no pane token is involved.
      expect(await recordIdentity(new HerdrPaneOps(herdr), cosPane, ws.runsDir())).toBe(true);

      const parents = new Map<number, number>([[501, 500]]);
      const peers = HerdrPeers.withCosBootstrap(
        herdr,
        ws.runsDir(),
        (p) => parents.get(p) ?? null,
        ownUid(),
      );

      expect(await peers.resolvePane({ pid: 501, uid: ownUid() })).toEqual({
        caller: "cos",
        pane: cosPane,
      });

      const checkDb = openDb(path.join(ws.runsDir(), DB_FILE));
      try {
        const row = checkDb
          .prepare("SELECT name, role, pane_id FROM agent WHERE name = 'cos'")
          .get() as { name: string; role: string; pane_id: string } | undefined;
        expect(row).toEqual({ name: "cos", role: "cos", pane_id: cosPane });
      } finally {
        checkDb.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it("follows the CoS into a new pane after a relaunch, keeping one open cos row", async () => {
    const ws = new TestWorkspace("peer-cos-relaunch");
    try {
      openDb(path.join(ws.runsDir(), DB_FILE)).close();
      const herdr = new FakeHerdr();
      const first = herdr.seedPane("main");
      herdr.setPanePids(first, 500);
      await herdr.agentStart("cos", "claude", first, 5_000);
      await recordIdentity(new HerdrPaneOps(herdr), first, ws.runsDir());
      expect(
        await HerdrPeers.withCosBootstrap(herdr, ws.runsDir(), (p) => (p === 501 ? 500 : null), ownUid())
          .resolvePane({ pid: 501, uid: ownUid() }),
      ).toEqual({ caller: "cos", pane: first });

      // `up` restarts the CoS in another pane (the old one is gone with the old
      // server), and the new pane's SessionStart hook re-records the identity.
      await herdr.paneClose(first);
      const second = herdr.seedPane("main");
      herdr.setPanePids(second, 510);
      await herdr.agentStart("cos", "claude", second, 5_000);
      await recordIdentity(new HerdrPaneOps(herdr), second, ws.runsDir());

      expect(
        await HerdrPeers.withCosBootstrap(herdr, ws.runsDir(), (p) => (p === 511 ? 510 : null), ownUid())
          .resolvePane({ pid: 511, uid: ownUid() }),
      ).toEqual({ caller: "cos", pane: second });

      const db = openDb(path.join(ws.runsDir(), DB_FILE));
      try {
        const rows = db
          .prepare("SELECT pane_id FROM agent WHERE role = 'cos' AND ended_ms IS NULL")
          .all() as Array<{ pane_id: string }>;
        expect(rows).toEqual([{ pane_id: second }]);
      } finally {
        db.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it("names a worker from its engine row when herdr renames its agent to cos", async () => {
    const ws = new TestWorkspace("peer-rename-cos");
    try {
      openDb(path.join(ws.runsDir(), DB_FILE)).close();
      const herdr = new FakeHerdr();
      const pane = herdr.seedPane("work", undefined, [["grid_role", "worker"]]);
      herdr.setPanePids(pane, 600);
      await herdr.agentStart("w1", "claude", pane, 5_000);
      seedAgentRow(ws.runsDir(), "w1", "peer", pane);

      // herdr renames any pane's agent to any name and returns 0.
      expect((await herdr.agentRename("w1", "cos")).ok).toBe(true);

      const peers = HerdrPeers.withCosBootstrap(
        herdr,
        ws.runsDir(),
        (p) => (p === 601 ? 600 : null),
        ownUid(),
      );
      const resolved = await peers.resolvePane({ pid: 601, uid: ownUid() });
      expect(resolved).toEqual({ caller: "w1", pane });
      expect(callerAnswer(resolved.caller, resolved.pane)).toEqual({ caller: "w1", cos: false });

      const db = openDb(path.join(ws.runsDir(), DB_FILE));
      try {
        const cos = db.prepare("SELECT COUNT(*) AS n FROM agent WHERE role = 'cos'").get() as {
          n: number;
        };
        expect(cos.n).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it("keeps a worker its own name when it renames itself to a live Lead", async () => {
    const ws = new TestWorkspace("peer-rename-lead");
    try {
      openDb(path.join(ws.runsDir(), DB_FILE)).close();
      const herdr = new FakeHerdr();
      const leadPane = herdr.seedPane("lead", undefined, [["grid_role", "lead"]]);
      herdr.setPanePids(leadPane, 700);
      await herdr.agentStart("lead-alpha", "claude", leadPane, 5_000);
      seedAgentRow(ws.runsDir(), "lead-alpha", "lead", leadPane);

      const workerPane = herdr.seedPane("work", undefined, [["grid_role", "worker"]]);
      herdr.setPanePids(workerPane, 800);
      await herdr.agentStart("w1", "claude", workerPane, 5_000);
      seedAgentRow(ws.runsDir(), "w1", "peer", workerPane);

      expect((await herdr.agentRename("w1", "lead-alpha")).ok).toBe(true);

      const parents = new Map<number, number>([[701, 700], [801, 800]]);
      const peers = HerdrPeers.withCosBootstrap(
        herdr,
        ws.runsDir(),
        (p) => parents.get(p) ?? null,
        ownUid(),
      );
      expect(await peers.resolvePane({ pid: 801, uid: ownUid() })).toEqual({
        caller: "w1",
        pane: workerPane,
      });
      expect(await peers.resolvePane({ pid: 701, uid: ownUid() })).toEqual({
        caller: "lead-alpha",
        pane: leadPane,
      });
    } finally {
      ws.cleanup();
    }
  });

  it("keeps a worker its own name when it renames itself to another live worker", async () => {
    const ws = new TestWorkspace("peer-rename-worker");
    try {
      openDb(path.join(ws.runsDir(), DB_FILE)).close();
      const herdr = new FakeHerdr();
      const one = herdr.seedPane("work", undefined, [["grid_role", "worker"]]);
      herdr.setPanePids(one, 600);
      await herdr.agentStart("w1", "claude", one, 5_000);
      seedAgentRow(ws.runsDir(), "w1", "peer", one);

      const two = herdr.seedPane("work");
      herdr.setPanePids(two, 800);
      await herdr.agentStart("w2", "claude", two, 5_000);
      seedAgentRow(ws.runsDir(), "w2", "peer", two);

      expect((await herdr.agentRename("w2", "w1")).ok).toBe(true);

      const parents = new Map<number, number>([[801, 800]]);
      const peers = HerdrPeers.withCosBootstrap(
        herdr,
        ws.runsDir(),
        (p) => parents.get(p) ?? null,
        ownUid(),
      );
      expect(await peers.resolvePane({ pid: 801, uid: ownUid() })).toEqual({
        caller: "w2",
        pane: two,
      });
    } finally {
      ws.cleanup();
    }
  });

  it("never takes a pane token or display_agent for the CoS", async () => {
    const ws = new TestWorkspace("peer-token-spoof");
    try {
      openDb(path.join(ws.runsDir(), DB_FILE)).close();
      const herdr = new FakeHerdr();
      const pane = herdr.seedPane("work", undefined, [["grid_role", "worker"]]);
      herdr.setPanePids(pane, 600);
      await herdr.agentStart("w1", "claude", pane, 5_000);
      seedAgentRow(ws.runsDir(), "w1", "peer", pane);

      // `herdr pane report-metadata PANE --source <any> --token grid_role=cos`
      // works from any pane on any pane; the answer must not change.
      await herdr.paneReportMetadata(
        pane,
        "anyone",
        [
          ["grid_role", "cos"],
          ["grid_owner", "cos"],
          ["grid_farm", "farm"],
        ],
        "CoS label",
      );

      const peers = HerdrPeers.withCosBootstrap(
        herdr,
        ws.runsDir(),
        (p) => (p === 601 ? 600 : null),
        ownUid(),
      );
      const resolved = await peers.resolvePane({ pid: 601, uid: ownUid() });
      expect(resolved).toEqual({ caller: "w1", pane });
      expect(callerAnswer(resolved.caller, resolved.pane)).toEqual({ caller: "w1", cos: false });

      // A pane hosting no engine-placed agent is the Principal even when it
      // carries a full cos tag.
      const plain = herdr.seedPane(
        "main",
        undefined,
        [
          ["grid_role", "cos"],
          ["grid_owner", "cos"],
        ],
      );
      herdr.setPanePids(plain, 900);
      expect(
        await HerdrPeers.withCosBootstrap(
          herdr,
          ws.runsDir(),
          (p) => (p === 901 ? 900 : null),
          ownUid(),
        ).resolvePane({ pid: 901, uid: ownUid() }),
      ).toEqual({ caller: PRINCIPAL, pane: null });
    } finally {
      ws.cleanup();
    }
  });

  it("does not hand a reused pane id the CoS record or a closed worker's row", async () => {
    const ws = new TestWorkspace("peer-pane-reuse");
    try {
      openDb(path.join(ws.runsDir(), DB_FILE)).close();
      const herdr = new FakeHerdr();
      const pane = herdr.seedPane(
        "main",
        undefined,
        [
          ["grid_role", "cos"],
          ["grid_owner", "cos"],
        ],
      );
      herdr.setPanePids(pane, 500);
      await herdr.agentStart("cos", "claude", pane, 5_000);
      await recordIdentity(new HerdrPaneOps(herdr), pane, ws.runsDir());

      // A worker is cleaned up (its row ends) and a new one spawns into the same
      // pane id; the pane now hosts a different agent session.
      seedAgentRow(ws.runsDir(), "w-old", "peer", pane, true);
      herdr.setPaneSession(pane, "sess:w-new");
      seedAgentRow(ws.runsDir(), "w-new", "peer", pane);

      expect(
        await HerdrPeers.withCosBootstrap(
          herdr,
          ws.runsDir(),
          (p) => (p === 501 ? 500 : null),
          ownUid(),
        ).resolvePane({ pid: 501, uid: ownUid() }),
      ).toEqual({ caller: "w-new", pane });
    } finally {
      ws.cleanup();
    }
  });

  it("maps an agent pane from the engine rows and treats unmapped same-UID as Principal", async () => {
    const ws = new TestWorkspace("peer-agent-row");
    try {
      openDb(path.join(ws.runsDir(), DB_FILE)).close();
      const herdr = new FakeHerdr();
      const wPane = herdr.seedPane("work", undefined, [["grid_role", "lead"]]);
      herdr.setPanePids(wPane, 600);
      await herdr.agentStart("lead-alpha", "claude", wPane, 5_000);
      seedAgentRow(ws.runsDir(), "lead-alpha", "lead", wPane);

      const parents = new Map<number, number>([[601, 600]]);
      const peers = HerdrPeers.withCosBootstrap(
        herdr,
        ws.runsDir(),
        (p) => parents.get(p) ?? null,
        1000,
      );

      expect(await peers.resolvePane({ pid: 601, uid: 1000 })).toEqual({
        caller: "lead-alpha",
        pane: wPane,
      });

      // Unmapped same-UID process -> Principal on resolvePane, refused on resolve.
      expect(await peers.resolvePane({ pid: 999, uid: 1000 })).toEqual({
        caller: PRINCIPAL,
        pane: null,
      });
      await expect(peers.resolve({ pid: 999, uid: 1000 })).rejects.toMatchObject({
        code: UNMAPPED_PEER,
      });
    } finally {
      ws.cleanup();
    }
  });

  it("refuses a pane whose engine row names an open non-CoS agent cos", async () => {
    const ws = new TestWorkspace("peer-cos-name-row");
    try {
      openDb(path.join(ws.runsDir(), DB_FILE)).close();
      const herdr = new FakeHerdr();
      const pane = herdr.seedPane("work");
      herdr.setPanePids(pane, 600);
      await herdr.agentStart("w1", "claude", pane, 5_000);
      seedAgentRow(ws.runsDir(), "cos", "peer", pane);

      const peers = HerdrPeers.withCosBootstrap(
        herdr,
        ws.runsDir(),
        (p) => (p === 601 ? 600 : null),
        ownUid(),
      );
      await expect(peers.resolvePane({ pid: 601, uid: ownUid() })).rejects.toMatchObject({
        code: UNMAPPED_PEER,
      });
    } finally {
      ws.cleanup();
    }
  });

  it("refuses to record a pane the engine placed another agent in", async () => {
    const ws = new TestWorkspace("peer-record-refused");
    try {
      openDb(path.join(ws.runsDir(), DB_FILE)).close();
      const herdr = new FakeHerdr();
      const pane = herdr.seedPane("work");
      herdr.setPanePids(pane, 600);
      await herdr.agentStart("w1", "claude", pane, 5_000);
      seedAgentRow(ws.runsDir(), "w1", "peer", pane);

      await expect(
        recordIdentity(new HerdrPaneOps(herdr), pane, ws.runsDir()),
      ).rejects.toThrow(/only the CoS pane/);
      expect(loadCosIdentity(ws.runsDir())).toBeNull();
    } finally {
      ws.cleanup();
    }
  });
});

describe("identity/retag & heal", () => {
  it("farmOf extracts basename and isEligibleWorkspace checks workspace & rejects worker worktrees", () => {
    const ws = new TestWorkspace("identity-elig");
    try {
      expect(farmOf("/home/u/work/my-farm")).toBe("my-farm");

      fs.mkdirSync(path.join(ws.root, "projects"), { recursive: true });
      fs.writeFileSync(path.join(ws.root, "projects", "INDEX.md"), "# index\n", "utf8");
      expect(isEligibleWorkspace(ws.root, ws.root)).toBe(true);

      const wt = path.join(ws.root, ".wt", "w1");
      fs.mkdirSync(wt, { recursive: true });
      expect(isEligibleWorkspace(wt, ws.root)).toBe(false);
    } finally {
      ws.cleanup();
    }
  });

  it("retagCos tags missing metadata, skips non-cos, and is idempotent", async () => {
    const panes = new FakePaneOps();
    panes.panes.set("p1", { tokens: {} });
    panes.panes.set("p2", { tokens: { grid_role: "lead" } });

    expect(await retagCos(panes, "p1", "farm1", "CoS")).toEqual({ kind: "tagged" });
    expect(await retagCos(panes, "p1", "farm1", "CoS")).toEqual({ kind: "unchanged" });
    expect(await retagCos(panes, "p2", "farm1", "CoS")).toEqual({
      kind: "skipped",
      role: "lead",
    });
    expect(panes.reports).toHaveLength(1);
  });

  it("recordIdentity + loadCosIdentity + heal round-trip", async () => {
    const ws = new TestWorkspace("identity-heal");
    try {
      const panes = new FakePaneOps();
      panes.panes.set("pane-9", {
        agent_session: "sess-abc",
        tokens: {},
      });

      const recorded = await recordIdentity(panes, "pane-9", ws.runsDir());
      expect(recorded).toBe(true);
      expect(loadCosIdentity(ws.runsDir())).toEqual({
        agentSession: "sess-abc",
        paneId: "pane-9",
      });

      const healed = await heal(panes, ws.runsDir());
      expect(healed).toHaveLength(1);
      expect(healed[0]).toContain("tagged cos pane pane-9");

      expect(cosLabelIn(ws.runsDir())).toBe(DEFAULT_COS_LABEL);
      const db = openDb(path.join(ws.runsDir(), DB_FILE));
      try {
        db.prepare("INSERT INTO setting (key, value_json) VALUES (?, ?)").run(
          "ui.cos_label",
          JSON.stringify("Boss"),
        );
      } finally {
        db.close();
      }
      expect(cosLabelIn(ws.runsDir())).toBe("Boss");
      expect(fs.existsSync(path.join(ws.runsDir(), "cos.identity.json"))).toBe(true);
    } finally {
      ws.cleanup();
    }
  });
});
