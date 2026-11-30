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

  it("resolves CoS pane and bootstraps agent row in DB", async () => {
    const ws = new TestWorkspace("peer-cos");
    try {
      const db = openDb(path.join(ws.runsDir(), DB_FILE));
      db.close();

      const herdr = new FakeHerdr();
      const cosPane = herdr.seedPane("main", undefined, [["grid_role", "cos"]]);
      herdr.setPanePids(cosPane, 500);

      const parents = new Map<number, number>([[501, 500]]);
      const peers = HerdrPeers.withCosBootstrap(
        herdr,
        ws.runsDir(),
        (p) => parents.get(p) ?? null,
        ownUid(),
      );

      const resolved = await peers.resolvePane({ pid: 501, uid: ownUid() });
      expect(resolved).toEqual({ caller: "cos", pane: cosPane });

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

  it("maps agent pane via agent_list and treats unmapped same-UID as Principal", async () => {
    const herdr = new FakeHerdr();
    const wPane = herdr.seedPane("work", undefined, [["grid_role", "lead"]]);
    herdr.setPanePids(wPane, 600);
    await herdr.agentStart("lead-alpha", "claude", wPane, 5_000);

    const parents = new Map<number, number>([[601, 600]]);
    const peers = new HerdrPeers(
      herdr,
      null,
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
