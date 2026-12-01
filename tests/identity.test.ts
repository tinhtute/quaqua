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
  adoptCos,
  CosBindings,
  cosLabelIn,
  COS_ADOPT,
  COS_START,
  DEFAULT_COS_LABEL,
  farmOf,
  heal,
  HerdrPaneOps,
  isEligibleWorkspace,
  loadCosIdentity,
  retagCos,
  startCos,
  type CosBinding,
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


/** The binding `cos.start`/`cos.adopt` write: pane, pid, start ticks, boot id, harness. */
function bindCos(
  herdr: FakeHerdr,
  ws: TestWorkspace,
  pane: string,
  pid: number,
  opts: Partial<CosBinding> = {},
): CosBindings {
  const bindings = new CosBindings(ws.runsDir(), herdr.procFacts());
  bindings.set({
    paneId: pane,
    pid,
    startTicks: 1000 + pid,
    bootId: "boot-fake",
    harness: "claude",
    agentSession: "",
    boundMs: 1,
    by: COS_START,
    ...opts,
  });
  return bindings;
}

/** What the daemon keeps: pane -> shell pid, and the ancestry map a test gives the resolver. */
function ancestryOf(pairs: Array<[number, number]>): (pid: number) => number | null {
  const parents = new Map<number, number>(pairs);
  return (pid) => parents.get(pid) ?? null;
}

function verbDeps(herdr: FakeHerdr, ws: TestWorkspace, bindings: CosBindings, farm = "main") {
  const db = openDb(path.join(ws.runsDir(), DB_FILE));
  for (const [key, value] of [
    ["roles.cos.harness", "claude"],
    ["roles.cos.model", "opus.4"],
    ["roles.cos.effort", "high"],
  ] as const) {
    db.prepare("INSERT INTO setting (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO NOTHING").run(key, JSON.stringify(value));
  }
  return {
    runsDir: ws.runsDir(),
    db,
    herdr,
    bindings,
    proc: herdr.procFacts(),
    farm,
    sleep: () => Promise.resolve(),
  };
}

/** A caller outside every pane, which is what `quaqua up` is. */
function upReq(pane: string, resume?: string): never {
  return { verb: COS_START, caller: PRINCIPAL, caller_pane: null, args: { pane, resume } } as never;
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

  it("names the CoS from the bound pid, whose start ticks and boot id the daemon checks", async () => {
    const ws = new TestWorkspace("peer-bound-cos");
    try {
      openDb(path.join(ws.runsDir(), DB_FILE)).close();
      const herdr = new FakeHerdr();
      const pane = herdr.seedPane("main");
      herdr.setPaneProcesses(pane, 500, [{ pid: 950, exe: "claude" }]);
      await herdr.agentStart("cos", "claude", pane, 5_000);

      // Caller 501 runs inside harness 950, which pane 500's shell started.
      const peers = HerdrPeers.withCosBootstrap(
        herdr,
        ws.runsDir(),
        ancestryOf([[501, 950], [950, 500], [500, 1]]),
        ownUid(),
        bindCos(herdr, ws, pane, 950),
      );
      expect(await peers.resolvePane({ pid: 501, uid: ownUid() })).toEqual({ caller: "cos", pane });
      expect(callerAnswer("cos", pane)).toEqual({ caller: "cos", cos: true });
    } finally {
      ws.cleanup();
    }
  });

  it("follows the CoS to the pane the daemon bound after a relaunch", async () => {
    const ws = new TestWorkspace("peer-cos-relaunch");
    try {
      openDb(path.join(ws.runsDir(), DB_FILE)).close();
      const herdr = new FakeHerdr();
      const first = herdr.seedPane("main");
      herdr.setPaneProcesses(first, 500, [{ pid: 950, exe: "claude" }]);
      await herdr.agentStart("cos", "claude", first, 5_000);
      const bindings = bindCos(herdr, ws, first, 950);
      expect(
        await HerdrPeers.withCosBootstrap(herdr, ws.runsDir(), ancestryOf([[501, 950], [950, 500], [500, 1]]), ownUid(), bindings)
          .resolvePane({ pid: 501, uid: ownUid() }),
      ).toEqual({ caller: "cos", pane: first });

      // `up` starts a new CoS in another pane and the daemon rebinds there.
      await herdr.paneClose(first);
      const second = herdr.seedPane("main");
      herdr.setPaneProcesses(second, 510, [{ pid: 960, exe: "claude" }]);
      await herdr.agentStart("cos", "claude", second, 5_000);
      bindings.set({
        paneId: second, pid: 960, startTicks: 1960, bootId: "boot-fake", harness: "claude",
        agentSession: "sess:cos", boundMs: 2, by: COS_ADOPT,
      });

      expect(
        await HerdrPeers.withCosBootstrap(herdr, ws.runsDir(), ancestryOf([[511, 960], [960, 510], [510, 1]]), ownUid(), bindings)
          .resolvePane({ pid: 511, uid: ownUid() }),
      ).toEqual({ caller: "cos", pane: second });
      // The old pane's caller, if a pid were reused there, is not the CoS.
      expect(
        await HerdrPeers.withCosBootstrap(herdr, ws.runsDir(), ancestryOf([[501, 950], [950, 500], [500, 1]]), ownUid(), bindings)
          .resolvePane({ pid: 501, uid: ownUid() }),
      ).toEqual({ caller: PRINCIPAL, pane: null });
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

  it("is the Principal after a reboot, a reused pid, a clear-less session change or a hand relaunch", async () => {
    const ws = new TestWorkspace("peer-binding-checks");
    try {
      openDb(path.join(ws.runsDir(), DB_FILE)).close();
      const herdr = new FakeHerdr();
      const pane = herdr.seedPane("main");
      herdr.setPaneProcesses(pane, 500, [{ pid: 950, exe: "claude" }]);
      await herdr.agentStart("cos", "claude", pane, 5_000);
      const parents = ancestryOf([[501, 950], [950, 500], [500, 1]]);
      const resolveWith = (bindings: CosBindings) =>
        HerdrPeers.withCosBootstrap(herdr, ws.runsDir(), parents, ownUid(), bindings)
          .resolvePane({ pid: 501, uid: ownUid() });

      // A /clear keeps the pid and its start ticks and only changes the session.
      herdr.setPaneSession(pane, "sess:after-clear");
      const cleared = bindCos(herdr, ws, pane, 950, { agentSession: "sess:before-clear" });
      expect(await resolveWith(cleared)).toEqual({ caller: "cos", pane });

      // Another boot: the file's boot id no longer matches, so nothing is proven.
      expect(await resolveWith(bindCos(herdr, ws, pane, 950, { bootId: "boot-other" }))).toEqual({
        caller: PRINCIPAL, pane: null,
      });
      // A pid the kernel handed to another process: same number, other ticks.
      expect(await resolveWith(bindCos(herdr, ws, pane, 950, { startTicks: 1 }))).toEqual({
        caller: PRINCIPAL, pane: null,
      });
      // A hand relaunch: the old pid is gone, the new harness was never bound.
      herdr.setPaneProcesses(pane, 500, [{ pid: 960, exe: "claude" }]);
      expect(await resolveWith(bindCos(herdr, ws, pane, 950))).toEqual({ caller: PRINCIPAL, pane: null });
      // The pane's shell is not in the caller's ancestry: still not the CoS.
      expect(
        await HerdrPeers.withCosBootstrap(herdr, ws.runsDir(), ancestryOf([[501, 960]]), ownUid(),
          bindCos(herdr, ws, pane, 960)).resolvePane({ pid: 501, uid: ownUid() }),
      ).toEqual({ caller: PRINCIPAL, pane: null });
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

  it("writes nothing while it resolves, and takes no session, token or name for the CoS", async () => {
    const ws = new TestWorkspace("peer-binding-readonly");
    try {
      openDb(path.join(ws.runsDir(), DB_FILE)).close();
      const herdr = new FakeHerdr();
      const pane = herdr.seedPane("work", undefined, [["grid_role", "worker"]]);
      herdr.setPaneProcesses(pane, 600, [{ pid: 960, exe: "claude" }]);
      await herdr.agentStart("w1", "claude", pane, 5_000);
      seedAgentRow(ws.runsDir(), "w1", "peer", pane);
      // A Pi CoS reports no session at all: herdr says nothing for its pane.
      const bindings = bindCos(herdr, ws, pane, 960, { agentSession: "" });
      const before = fs.readdirSync(ws.runsDir()).sort();
      const peers = HerdrPeers.withCosBootstrap(
        herdr,
        ws.runsDir(),
        ancestryOf([[601, 960], [960, 600], [600, 1]]),
        ownUid(),
        bindings,
      );
      // The binding says this pane and this pid, but the engine placed a worker
      // there: the row wins, so a binding cannot promote another agent's pane.
      expect(await peers.resolvePane({ pid: 601, uid: ownUid() })).toEqual({ caller: "w1", pane });

      const db = openDb(path.join(ws.runsDir(), DB_FILE));
      try {
        expect(db.prepare("SELECT COUNT(*) AS n FROM agent WHERE role = 'cos'").get()).toEqual({ n: 0 });
      } finally {
        db.close();
      }
      expect(fs.readdirSync(ws.runsDir()).sort()).toEqual(before);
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

  it("loads the binding's pane and session as the up resume hint, and heals its tokens", async () => {
    const ws = new TestWorkspace("identity-heal");
    try {
      const panes = new FakePaneOps();
      panes.panes.set("pane-9", { agent_session: "sess-abc", tokens: {} });

      const herdr = new FakeHerdr();
      herdr.setPaneSession("pane-9", "sess-abc");
      herdr.setStartTicks(42, 1042);
      const bindings = new CosBindings(ws.runsDir(), herdr.procFacts());
      bindings.set({
        paneId: "pane-9", pid: 42, startTicks: 1042, bootId: "boot-fake", harness: "claude",
        agentSession: "sess-abc", boundMs: 1, by: COS_START,
      });
      expect(loadCosIdentity(ws.runsDir())).toEqual({ agentSession: "sess-abc", paneId: "pane-9" });
      expect(bindings.current()?.pid).toBe(42);

      const healed = await heal(panes, ws.runsDir());
      expect(healed).toHaveLength(1);
      expect(healed[0]).toContain("tagged cos pane pane-9");

      // A pane id herdr handed on fails the session check and is left alone.
      herdr.setPaneSession("pane-9", "sess:someone-else");
      expect(await heal(panes, ws.runsDir())).toEqual([]);

      expect(cosLabelIn(ws.runsDir())).toBe(DEFAULT_COS_LABEL);
      const db = openDb(path.join(ws.runsDir(), DB_FILE));
      try {
        db.prepare("INSERT INTO setting (key, value_json) VALUES (?, ?)").run("ui.cos_label", JSON.stringify("Boss"));
      } finally {
        db.close();
      }
      expect(cosLabelIn(ws.runsDir())).toBe("Boss");
      expect(fs.existsSync(path.join(ws.runsDir(), "cos.binding.json"))).toBe(true);
      // An old-format record is inert: nothing reads it as the CoS.
      fs.writeFileSync(path.join(ws.runsDir(), "cos.identity.json"), '{"agent_session":"x","pane_id":"pane-9"}');
      expect(fs.existsSync(path.join(ws.runsDir(), "cos.identity.json"))).toBe(true);
    } finally {
      ws.cleanup();
    }
  });
});

describe("identity/cos verbs", () => {
  it("starts the harness in the pane, binds it, and the caller inside it is then the CoS", async () => {
    const ws = new TestWorkspace("cos-start");
    try {
      const herdr = new FakeHerdr();
      const pane = herdr.seedPane("main");
      herdr.setPaneProcesses(pane, 500);
      const bindings = new CosBindings(ws.runsDir(), herdr.procFacts());
      const deps = verbDeps(herdr, ws, bindings);
      try {
        const started = (await startCos(deps, upReq(pane))) as Record<string, unknown>;
        expect(started.kind).toBe("started");
        const pid = started.pid as number;
        expect(pid).toBeGreaterThan(0);
        // The kernel child of the shell is what got bound, with its own ticks and boot.
        expect(bindings.current()).toMatchObject({ paneId: pane, pid, startTicks: 1000 + pid, bootId: "boot-fake", by: COS_START });
        expect(loadCosIdentity(ws.runsDir())).toEqual({ paneId: pane, agentSession: "sess:cos" });
        // One open cos row, pointed at the pane.
        expect(deps.db.prepare("SELECT pane_id FROM agent WHERE role = 'cos' AND ended_ms IS NULL").all())
          .toEqual([{ pane_id: pane }]);
        // A caller that runs inside the started harness is the CoS.
        const peers = HerdrPeers.withCosBootstrap(
          herdr, ws.runsDir(), ancestryOf([[501, pid], [pid, 500], [500, 1]]), ownUid(), bindings,
        );
        expect(await peers.resolvePane({ pid: 501, uid: ownUid() })).toEqual({ caller: "cos", pane });
      } finally {
        deps.db.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it("never rebinds while the bound process is alive, and refuses an agent caller", async () => {
    const ws = new TestWorkspace("cos-rebind");
    try {
      const herdr = new FakeHerdr();
      const pane = herdr.seedPane("main");
      const other = herdr.seedPane("main2");
      herdr.setPaneProcesses(pane, 500);
      herdr.setPaneProcesses(other, 700);
      const bindings = new CosBindings(ws.runsDir(), herdr.procFacts());
      const deps = verbDeps(herdr, ws, bindings, "main");
      try {
        const first = (await startCos(deps, upReq(pane))) as Record<string, unknown>;
        // A second start in another pane is a no-op: the live CoS keeps its pane.
        const second = (await startCos(deps, upReq(other))) as Record<string, unknown>;
        expect(second).toMatchObject({ kind: "live", pane, pid: first.pid });
        expect(bindings.current()?.paneId).toBe(pane);
        // An agent's call is refused: only a caller outside every pane may start it
        // (a live binding is a no-op first, so this asks with a fresh binding).
        const fresh = new CosBindings(ws.runsDir(), herdr.procFacts(), null);
        await expect(
          startCos({ ...deps, bindings: fresh }, { verb: COS_START, caller: "w1", caller_pane: other, args: { pane: other } } as never),
        ).rejects.toMatchObject({ code: "refused", message: expect.stringContaining("outside every agent pane") });
      } finally {
        deps.db.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it("adopts a harness a hand relaunch left in the pane, which read only until it does", async () => {
    const ws = new TestWorkspace("cos-adopt");
    try {
      const herdr = new FakeHerdr();
      const pane = herdr.seedPane("main");
      herdr.setPaneProcesses(pane, 500);
      const bindings = new CosBindings(ws.runsDir(), herdr.procFacts());
      const deps = verbDeps(herdr, ws, bindings);
      try {
        // A hand relaunch: the harness runs, nothing bound it.
        await herdr.agentStart("cos", "claude", pane, 5_000);
        const pid = herdr.procFacts().children(500)[0]!.pid;
        const parents = ancestryOf([[501, pid], [pid, 500], [500, 1]]);
        expect(
          await HerdrPeers.withCosBootstrap(herdr, ws.runsDir(), parents, ownUid(), bindings)
            .resolvePane({ pid: 501, uid: ownUid() }),
        ).toEqual({ caller: PRINCIPAL, pane: null });
        const adopted = (await adoptCos(deps, upReq(pane))) as Record<string, unknown>;
        expect(adopted).toMatchObject({ kind: "adopted", pane, pid });
        expect(bindings.current()).toMatchObject({ paneId: pane, pid, by: COS_ADOPT });
        expect(
          await HerdrPeers.withCosBootstrap(herdr, ws.runsDir(), parents, ownUid(), bindings)
            .resolvePane({ pid: 501, uid: ownUid() }),
        ).toEqual({ caller: "cos", pane });
      } finally {
        deps.db.close();
      }
    } finally {
      ws.cleanup();
    }
  });

  it("refuses a pane outside the farm's workspace or one holding another agent", async () => {
    const ws = new TestWorkspace("cos-refuse");
    try {
      const herdr = new FakeHerdr();
      const pane = herdr.seedPane("elsewhere");
      herdr.setPaneProcesses(pane, 500);
      const bindings = new CosBindings(ws.runsDir(), herdr.procFacts());
      const deps = verbDeps(herdr, ws, bindings, "another-farm");
      try {
        await expect(startCos(deps, upReq(pane))).rejects.toMatchObject({
          message: expect.stringContaining("not the farm's workspace"),
        });
        const inside = verbDeps(herdr, ws, bindings);
        try {
          seedAgentRow(ws.runsDir(), "w1", "peer", pane);
          await expect(startCos(inside, upReq(pane))).rejects.toMatchObject({
            message: expect.stringContaining("holds the open agent 'w1'"),
          });
        } finally {
          inside.db.close();
        }
      } finally {
        deps.db.close();
      }
    } finally {
      ws.cleanup();
    }
  });
});
