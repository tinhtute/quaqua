import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import { FOREIGN_UID, PRINCIPAL, UNMAPPED_PEER } from "../src/core/contracts/index.js";
import type { PeerResolver } from "../src/core/contracts/index.js";
import { openDb } from "../src/core/db/index.js";
import { DB_FILE } from "../src/core/db/path.js";
import { FakeHerdr, Reply } from "../src/orchestration/herdr/index.js";
import {
  COS_ADOPT,
  COS_START,
  COS_START_DEADLINE_MS,
  cosLabelIn,
  DEFAULT_COS_LABEL,
  farmOf,
  heal,
  HerdrPaneOps,
  INSTALL as installIdentity,
  isEligibleWorkspace,
  loadCosIdentity,
  registerProcFacts,
  retagCos,
  startCos,
  whichExecutable,
  type PaneOps,
} from "../src/governance/identity/index.js";
import { ancestry, getSocketFd, HerdrPeers, ownUid, readOsPeerCred } from "../src/governance/identity/peer.js";
import { CALLER_LOOKUP_VERB, registerCallerVerb } from "../src/daemon/caller.js";
import type { JsonValue } from "../src/core/rpc/index.js";
import { TestWorkspace } from "./testkit/index.js";

class FakePaneOps implements PaneOps {
  panes = new Map<string, Record<string, JsonValue>>();
  reports: Array<{ pane: string; source: string; tokens: Array<[string, string]>; displayAgent: string | null }> = [];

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
    this.reports.push({ pane, source, tokens: tokens.map(([k, v]) => [k, v]), displayAgent });
    const cur = this.panes.get(pane) ?? {};
    const existing = cur.tokens && typeof cur.tokens === "object" && !Array.isArray(cur.tokens)
      ? { ...(cur.tokens as Record<string, JsonValue>) }
      : {};
    for (const [k, v] of tokens) existing[k] = v;
    this.panes.set(pane, { ...cur, tokens: existing, display_agent: displayAgent });
  }
}

/** One open `agent` row as the daemon's spawn writes it. */
function seedAgentRow(runsDir: string, name: string, role: string, pane: string): void {
  const db = openDb(path.join(runsDir, DB_FILE));
  try {
    db.prepare("INSERT INTO agent (name, role, started_ms, pane_id) VALUES (?, ?, ?, ?)").run(name, role, Date.now(), pane);
  } finally {
    db.close();
  }
}

/**
 * The one open `cos` row the daemon keeps across restarts, as a cold start finds it:
 * the pane recorded, and the pid of a CoS that has since quit.
 */
function seedCosRow(runsDir: string, pane: string, pid = 610): void {
  const db = openDb(path.join(runsDir, DB_FILE));
  try {
    db.prepare(
      "INSERT INTO agent (name, role, started_ms, pane_id, harness, pid, start_ticks, boot_id, session) " +
        "VALUES ('cos', 'cos', ?, ?, 'claude', ?, 1, 'boot-fake', 'sess:old')",
    ).run(Date.now(), pane, pid);
  } finally {
    db.close();
  }
}

function callerAnswer(caller: string, pane: string | null): Record<string, unknown> {
  let handler: ((ctx: unknown, req: unknown) => unknown) | null = null;
  registerCallerVerb({ registerVerb: (_name: string, h: never) => { handler = h; } } as never);
  if (!handler) throw new Error("caller.lookup was not registered");
  return handler({}, { verb: CALLER_LOOKUP_VERB, caller, caller_pane: pane }) as Record<string, unknown>;
}

/**
 * The daemon's real wiring: the same `INSTALL` the daemon runs, with a fake herdr
 * and the fake kernel below. Nothing here is a test-only parameter of production
 * code — the verbs are the ones `registerVerb` got, and the resolver is the one
 * `requirePeer` got, with the registered `/proc` seam every daemon uses.
 */
function boot(runsDir: string, herdr: FakeHerdr) {
  const verbs = new Map<string, (ctx: unknown, req: unknown) => unknown>();
  let resolver: PeerResolver | null = null;
  installIdentity({ register: () => {}, } as never, {
    requirePeer: (peers: PeerResolver) => { resolver = peers; },
    herdr: () => herdr,
    runsDir: () => runsDir,
    registerVerb: (name: string, handler: never) => { verbs.set(name, handler as never); },
    registerKind: () => {},
    enableService: () => {},
    serve: async () => {},
  } as never);
  const db = openDb(path.join(runsDir, DB_FILE));
  const call = (verb: string, req: Record<string, unknown>) => {
    const handler = verbs.get(verb);
    if (!handler) throw new Error(`no verb ${verb}`);
    return Promise.resolve(handler({ runsDir, db, herdr }, req) as JsonValue);
  };
  return { resolver: () => resolver!, call, db };
}

/** What the daemon configures for the CoS: harness claude, model and effort. */
function seedLaunch(db: ReturnType<typeof openDb>): void {
  for (const [key, value] of [
    ["roles.cos.harness", "claude"],
    ["roles.cos.model", "opus.4"],
    ["roles.cos.effort", "high"],
  ] as const) {
    db.prepare("INSERT INTO setting (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO NOTHING").run(key, JSON.stringify(value));
  }
}

/**
 * A herdr whose harness reads the argv it is handed: a `--resume <id>` it will not
 * take makes it fail the way a real one does. `refuses` is the harness that prints
 * its refusal and exits, its pane back at a shell; `leaves-two` is the launch that
 * leaves two fresh processes holding the pane, so nothing can be told apart by text;
 * `timeout-live` is a healthy resume herdr stops waiting for at its window while the
 * harness keeps starting, which is what a real herdr 0.9.5 does.
 */
class ResumeRefused extends FakeHerdr {
  refusals = 0;
  shell = 0;
  /** Every readiness window herdr was handed, in the order the attempts asked. */
  windows: number[] = [];
  constructor(readonly mode: "refuses" | "leaves-two" | "timeout-live") { super(); }

  override async agentStart(
    name: string,
    kind: string,
    pane: string,
    timeoutMs: number,
    argv: readonly string[] = [],
  ): Promise<Reply> {
    this.windows.push(timeoutMs);
    if (!argv.includes("--resume")) return super.agentStart(name, kind, pane, timeoutMs, argv);
    this.refusals += 1;
    if (this.mode === "refuses") {
      // The harness reads the id, prints its refusal and exits while starting, so
      // herdr reports the start failed and the pane is back at its own shell.
      return Reply.err("agent_start_failed");
    }
    if (this.mode === "timeout-live") {
      // The window ran out before the harness was ready; herdr reports `timeout` and
      // stops waiting, but nothing stops the harness, so the pane still holds it.
      this.forkChild(pane, kind);
      const live = this.procFacts().children(this.shell).map((child) => child.pid);
      this.setPanePids(pane, this.shell, live.slice(-1));
      return Reply.err("timeout");
    }
    const reply = await super.agentStart(name, kind, pane, timeoutMs, argv);
    this.forkChild(pane, kind);
    const left = this.procFacts().children(this.shell).map((child) => child.pid);
    this.setPanePids(pane, this.shell, left.slice(-1));
    return reply;
  }
}

/** A workspace, a fake herdr rooted there, the fake kernel, and the daemon wiring. */
function farm(name: string, herdr: FakeHerdr = new FakeHerdr()) {
  const ws = new TestWorkspace(name);
  herdr.setWorkspaceRoot(ws.root);
  // A `claude` the PATH resolves, so the executable test has a file to compare.
  const bin = path.join(ws.root, "bin");
  // The layout on this machine: `bin/claude` is a symlink into `bin/versions/`.
  const versions = path.join(bin, "versions");
  fs.mkdirSync(versions, { recursive: true });
  for (const version of ["2.1.333", "2.1.300"]) {
    fs.writeFileSync(path.join(versions, version), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  fs.symlinkSync(path.join(versions, "2.1.333"), path.join(bin, "claude"));
  const path0 = process.env.PATH;
  process.env.PATH = `${bin}:${path0 ?? ""}`;
  registerProcFacts(herdr.procFacts());
  const peers = boot(ws.runsDir(), herdr);
  seedLaunch(peers.db);
  return {
    ws,
    herdr,
    call: peers.call,
    resolver: peers.resolver,
    db: peers.db,
    /** A pane whose shell runs in the workspace root, with its shell pid. */
    pane(tab: string, shell: number, children: Array<{ pid: number; exe: string }> = []): string {
      const id = herdr.seedPane(tab);
      herdr.setPaneProcesses(id, shell, children);
      return id;
    },
    /** The pane id seeded under `tab`, for assertions after a call. */
    paneId(tab: string): string {
      for (const [id, label] of herdr.paneLabels()) if (label === tab) return id;
      throw new Error(`no pane for tab ${tab}`);
    },
    close(): void {
      process.env.PATH = path0;
      registerProcFacts(null);
      peers.db.close();
      ws.cleanup();
    },
  };
}

/** The deps the daemon's `cos.start` runs with, its scan poll and deadline shrunk to nothing. */
function startDeps(f: ReturnType<typeof farm>, herdr: FakeHerdr) {
  return {
    runsDir: f.ws.runsDir(), db: f.db, herdr, proc: herdr.procFacts(),
    sleep: () => Promise.resolve(), findMs: 0,
  };
}

/** A caller outside every pane, as `quaqua up` is. */
function upCall(verb: string, args: Record<string, string> = {}, callerPid = 4242): Record<string, unknown> {
  return { verb, caller: PRINCIPAL, caller_pane: null, caller_pid: callerPid, args };
}

describe("identity/peer", () => {
  it("ancestry walks parents and stops at init or cycle", () => {
    const parents = new Map<number, number>([[100, 50], [50, 20], [20, 1]]);
    expect(ancestry(100, (p) => parents.get(p) ?? null)).toEqual([100, 50, 20]);
    const cycle = new Map<number, number>([[10, 20], [20, 10]]);
    expect(ancestry(10, (p) => cycle.get(p) ?? null)).toEqual([10, 20]);
  });

  it("reads a real socket peer through the kernel, naming the caller and not us", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "qq-peercred-"));
    const sock = path.join(dir, "peer.sock");
    let child: ReturnType<typeof Bun.spawn> | null = null;
    try {
      const cred = await new Promise<{ pid: number; uid: number }>((resolve, reject) => {
        const server = require("node:net").createServer((conn: import("node:net").Socket) => {
          try {
            const fd = getSocketFd(conn);
            if (fd === null) throw new Error("no socket file descriptor on the accepted connection");
            resolve(readOsPeerCred(fd));
          } catch (err) {
            reject(err);
          } finally {
            conn.destroy();
            server.close();
          }
        });
        server.once("error", reject);
        server.listen(sock, () => {
          child = Bun.spawn([process.execPath, "-e", `require("net").connect(${JSON.stringify(sock)}).on("error", () => process.exit(1))`]);
        });
      });
      expect(child).not.toBeNull();
      expect(cred.pid).toBe(child!.pid);
      expect(cred.uid).toBe(ownUid());
    } finally {
      child?.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses foreign UID with foreign_uid", async () => {
    const herdr = new FakeHerdr();
    const peers = new HerdrPeers(herdr, null, () => null, 1000);
    await expect(peers.resolvePane({ pid: 123, uid: 1001 })).rejects.toMatchObject({ code: FOREIGN_UID });
  });

  it("names a worker from its engine row and never from a herdr name, token or session", async () => {
    const f = farm("peer-worker");
    try {
      const pane = f.pane("work", 600, [{ pid: 610, exe: "claude" }]);
      await f.herdr.agentStart("w1", "claude", pane, 5_000);
      seedAgentRow(f.ws.runsDir(), "w1", "peer", pane);
      f.herdr.link(610, 611);
      // Any pane may rename an agent, write a token and report a session.
      expect((await f.herdr.agentRename("w1", "cos")).ok).toBe(true);
      await f.herdr.paneReportMetadata(pane, "anyone", [["grid_role", "cos"]], "CoS");
      const resolved = await f.resolver().resolvePane({ pid: 611, uid: ownUid() });
      expect(resolved).toEqual({ caller: "w1", pane });
      expect(callerAnswer(resolved.caller, resolved.pane)).toEqual({ caller: "w1", cos: false });
    } finally {
      f.close();
    }
  });

  it("reports the matched pane for an unplaced caller and refuses it as an agent", async () => {
    const f = farm("peer-plain");
    try {
      const pane = f.pane("plain", 500);
      f.herdr.link(500, 501);
      expect(await f.resolver().resolvePane({ pid: 501, uid: ownUid() })).toEqual({ caller: PRINCIPAL, pane });
      expect(await f.resolver().resolvePane({ pid: 999, uid: ownUid() })).toEqual({ caller: PRINCIPAL, pane: null });
      await expect(f.resolver().resolve({ pid: 501, uid: ownUid() })).rejects.toMatchObject({ code: UNMAPPED_PEER });
    } finally {
      f.close();
    }
  });

  it("writes nothing while it resolves", async () => {
    const f = farm("peer-readonly");
    try {
      const pane = f.pane("plain", 500);
      f.herdr.link(500, 501);
      const before = fs.readdirSync(f.ws.runsDir()).sort();
      await f.resolver().resolvePane({ pid: 501, uid: ownUid() });
      expect(fs.readdirSync(f.ws.runsDir()).sort()).toEqual(before);
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM agent").get()).toEqual({ n: 0 });
      expect(f.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 12 });
      expect(pane.length).toBeGreaterThan(0);
    } finally {
      f.close();
    }
  });
});

describe("identity/cos verbs: the caller rule", () => {
  it("refuses a caller whose ancestor is a harness, and a caller in a pane with an engine row", async () => {
    const f = farm("cos-caller");
    try {
      const holder = f.pane("work", 600, [{ pid: 610, exe: "claude" }]);
      await f.herdr.agentStart("w1", "claude", holder, 5_000);
      seedAgentRow(f.ws.runsDir(), "w1", "peer", holder);
      // The caller is the harness itself: an ancestor comm names it.
      f.herdr.link(500, 610);
      await expect(f.call(COS_ADOPT, upCall(COS_ADOPT, {}, 610))).rejects.toMatchObject({
        message: expect.stringContaining("is 'claude' in this caller's ancestry"),
      });
      // The caller is in a pane the engine placed an agent in.
      await expect(
        f.call(COS_ADOPT, { verb: COS_ADOPT, caller: "w1", caller_pane: holder, caller_pid: 700, args: {} }),
      ).rejects.toMatchObject({ message: expect.stringContaining("holds the open agent 'w1'") });
      // A caller in a plain shell pane, or in no pane, is allowed.
      const plain = f.pane("plain", 800);
      expect(await f.call(COS_ADOPT, upCall(COS_ADOPT, {}, 801))).toEqual({ kind: "none", pane: null, pid: null });
      expect(plain.length).toBeGreaterThan(0);
    } finally {
      f.close();
    }
  });

  it("allows `quaqua up` typed in the leftover shell of the pane its own `cos` row records", async () => {
    const f = farm("cos-caller-leftover");
    try {
      const pane = f.pane("main", 500);
      // The CoS quit and left its own row open, naming this very pane. The shell
      // is a plain shell again, and the caller gains no identity: the start binds
      // the child it launches, never the caller.
      seedCosRow(f.ws.runsDir(), pane);
      f.herdr.advanceTicks();
      const started = (await f.call(COS_START, {
        verb: COS_START, caller: PRINCIPAL, caller_pane: pane, caller_pid: 700, args: { pane },
      })) as { kind: string; pid: number };
      expect(started).toMatchObject({ kind: "started", pane });
      expect(started.pid).toBeGreaterThan(0);
      expect(f.db.prepare("SELECT pid FROM agent WHERE role = 'cos'").get()).toEqual({ pid: started.pid });
      // A pane the engine placed another agent in is still refused.
      const work = f.pane("work", 800);
      seedAgentRow(f.ws.runsDir(), "w1", "peer", work);
      await expect(
        f.call(COS_ADOPT, { verb: COS_ADOPT, caller: PRINCIPAL, caller_pane: work, caller_pid: 801, args: {} }),
      ).rejects.toMatchObject({ message: expect.stringContaining("holds the open agent 'w1'") });
    } finally {
      f.close();
    }
  });
});

describe("identity/cos verbs: adopt (no pane argument)", () => {
  it("binds the single harness the kernel scan allows, and none when there is none", async () => {
    const f = farm("cos-adopt");
    try {
      const pane = f.pane("main", 500);
      f.herdr.setProc(500, { comm: "zsh" });
      expect(await f.call(COS_ADOPT, upCall(COS_ADOPT, {}))).toEqual({ kind: "none", pane: null, pid: null });
      // A hand relaunch: the pane shell forked claude, running in the workspace root.
      f.herdr.advanceTicks();
      await f.herdr.agentStart("cos", "claude", pane, 5_000);
      f.herdr.setProc(901, { cwd: f.ws.root, exe: path.join(f.ws.root, "bin", "versions", "2.1.333") });
      const adopted = await f.call(COS_ADOPT, upCall(COS_ADOPT, {}));
      expect(adopted).toMatchObject({ kind: "adopted", pane, pid: 901 });
      // The row names the CoS, and the caller inside the harness is now cos.
      expect(loadCosIdentity(f.ws.runsDir())).toEqual({ agentSession: "sess:cos", paneId: pane });
      f.herdr.link(901, 950);
      expect(await f.resolver().resolvePane({ pid: 950, uid: ownUid() })).toEqual({ caller: "cos", pane });
    } finally {
      f.close();
    }
  });

  it("refuses two candidates, naming each pid and pane, and binds neither", async () => {
    const f = farm("cos-adopt-two");
    try {
      const one = f.pane("main", 500);
      const two = f.pane("main2", 600);
      f.herdr.advanceTicks();
      await f.herdr.agentStart("cos", "claude", one, 5_000);
      await f.herdr.agentStart("cos2", "claude", two, 5_000);
      f.herdr.setProc(901, { cwd: f.ws.root });
      f.herdr.setProc(902, { cwd: f.ws.root });
      await expect(f.call(COS_ADOPT, upCall(COS_ADOPT, {}))).rejects.toMatchObject({
        message: expect.stringMatching(/pid 90\d in pane p\d, pid 90\d in pane p\d/),
      });
      expect(loadCosIdentity(f.ws.runsDir())).toBeNull();
    } finally {
      f.close();
    }
  });

  it("ignores a pane token, a herdr name, a reported session and a written binding file", async () => {
    const f = farm("cos-adopt-spoof");
    try {
      const rogue = f.pane("work", 500, [{ pid: 610, exe: "bash" }]);
      await f.herdr.agentStart("cos", "claude", rogue, 5_000);
      await f.herdr.paneReportMetadata(rogue, "anyone", [["grid_role", "cos"]], "CoS");
      f.herdr.setPaneSession(rogue, "sess:cos");
      fs.writeFileSync(
        path.join(f.ws.runsDir(), "cos.binding.json"),
        JSON.stringify({ pane_id: rogue, pid: 610, start_ticks: 1, boot_id: "boot-fake", harness: "claude" }),
      );
      // The spoofed pane is not what the scan believes: it binds the one real
      // harness under that shell, not the bash the pane's token points at.
      expect(await f.call(COS_ADOPT, upCall(COS_ADOPT, {}))).toMatchObject({ kind: "adopted", pane: rogue });
      const bound = f.db.prepare("SELECT pid FROM agent WHERE role = 'cos'").get() as { pid: number };
      expect(bound.pid).not.toBe(610);
      f.herdr.link(610, 611);
      expect(await f.resolver().resolvePane({ pid: 611, uid: ownUid() })).toEqual({ caller: PRINCIPAL, pane: rogue });
    } finally {
      f.close();
    }
  });
  it("ignores a pane token, a herdr name, a reported session and a written binding file", async () => {
    const f = farm("cos-adopt-spoof");
    try {
      const rogue = f.pane("work", 500, [{ pid: 610, exe: "bash" }]);
      await f.herdr.agentStart("cos", "claude", rogue, 5_000);
      await f.herdr.paneReportMetadata(rogue, "anyone", [["grid_role", "cos"]], "CoS");
      f.herdr.setPaneSession(rogue, "sess:cos");
      fs.writeFileSync(
        path.join(f.ws.runsDir(), "cos.binding.json"),
        JSON.stringify({ pane_id: rogue, pid: 610, start_ticks: 1, boot_id: "boot-fake", harness: "claude" }),
      );
      // The spoofed pane is not what the scan believes: it binds the one real
      // harness under that shell, not the bash the pane's token points at.
      expect(await f.call(COS_ADOPT, upCall(COS_ADOPT, {}))).toMatchObject({ kind: "adopted", pane: rogue });
      const bound = f.db.prepare("SELECT pid FROM agent WHERE role = 'cos'").get() as { pid: number };
      expect(bound.pid).not.toBe(610);
      f.herdr.link(610, 611);
      expect(await f.resolver().resolvePane({ pid: 611, uid: ownUid() })).toEqual({ caller: PRINCIPAL, pane: rogue });
    } finally {
      f.close();
    }
  });

  it("does not bind a harness that ran elsewhere, or one in a pane with an engine row", async () => {
    const f = farm("cos-adopt-cwd");
    try {
      const elsewhere = f.pane("main", 500);
      f.herdr.advanceTicks();
      await f.herdr.agentStart("cos", "claude", elsewhere, 5_000);
      f.herdr.setProc(901, { cwd: "/tmp" });
      expect(await f.call(COS_ADOPT, upCall(COS_ADOPT, {}))).toEqual({ kind: "none", pane: null, pid: null });
      // In the root, named claude, but running another file outside the install.
      f.herdr.setProc(901, { cwd: f.ws.root, comm: "claude", exe: "/bin/true" });
      expect(await f.call(COS_ADOPT, upCall(COS_ADOPT, {}))).toEqual({ kind: "none", pane: null, pid: null });
      f.herdr.setProc(901, { cwd: f.ws.root });
      seedAgentRow(f.ws.runsDir(), "w1", "peer", elsewhere);
      expect(await f.call(COS_ADOPT, upCall(COS_ADOPT, {}))).toEqual({ kind: "none", pane: null, pid: null });
    } finally {
      f.close();
    }
  });
});

describe("identity/cos verbs: start", () => {
  it("binds only the child it launched, and the caller inside it is cos", async () => {
    const f = farm("cos-start");
    try {
      const pane = f.pane("main", 500);
      f.herdr.advanceTicks();
      const started = await f.call(COS_START, upCall(COS_START, { pane }));
      expect(started).toMatchObject({ kind: "started", pane });
      const pid = (started as { pid: number }).pid;
      expect(pid).toBeGreaterThan(0);
      expect(loadCosIdentity(f.ws.runsDir())).toEqual({ agentSession: "sess:cos", paneId: pane });
      const row = f.db.prepare("SELECT harness, pid, session FROM agent WHERE role = 'cos'").get();
      expect(row).toEqual({ harness: "claude", pid, session: "sess:cos" });
      f.herdr.link(pid, 950);
      expect(await f.resolver().resolvePane({ pid: 950, uid: ownUid() })).toEqual({ caller: "cos", pane });
    } finally {
      f.close();
    }
  });

  it("starts on a cold start in the pane its own open `cos` row records", async () => {
    const f = farm("cos-start-cold");
    try {
      const pane = f.pane("main", 500);
      // No herdr session and no harness running: the long-lived open row is the only
      // record of the pane, and its pid is the CoS that quit.
      seedCosRow(f.ws.runsDir(), pane);
      f.herdr.advanceTicks();
      expect(f.herdr.procFacts().children(500)).toHaveLength(0);
      const started = (await f.call(COS_START, upCall(COS_START, { pane }))) as { kind: string; pid: number };
      expect(started).toMatchObject({ kind: "started", pane });
      // The stale pid bound nothing: the one open row now names the fresh child.
      expect(started.pid).toBeGreaterThan(0);
      expect(f.herdr.procFacts().children(500).map((c) => c.pid)).toEqual([started.pid]);
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM agent WHERE role = 'cos'").get()).toEqual({ n: 1 });
      expect(f.db.prepare("SELECT pid, pane_id, ended_ms FROM agent WHERE role = 'cos'").get()).toEqual({
        pid: started.pid, pane_id: pane, ended_ms: null,
      });
      expect(loadCosIdentity(f.ws.runsDir())).toEqual({ agentSession: "sess:cos", paneId: pane });
    } finally {
      f.close();
    }
  });

  it("refuses while a candidate runs, so a process it did not launch is never bound", async () => {
    const f = farm("cos-start-existing");
    try {
      const pane = f.pane("main", 500);
      f.herdr.advanceTicks();
      await f.herdr.agentStart("cos", "claude", pane, 5_000);
      f.herdr.setProc(901, { cwd: f.ws.root });
      await expect(f.call(COS_START, upCall(COS_START, { pane }))).rejects.toMatchObject({
        message: expect.stringContaining("run `quaqua up`, which adopts it"),
      });
      expect(loadCosIdentity(f.ws.runsDir())).toBeNull();
    } finally {
      f.close();
    }
  });

  it("binds the new child, not one that was under the shell before the launch", async () => {
    const f = farm("cos-start-snapshot");
    try {
      const pane = f.pane("main", 500);
      // A claude that predates the request and runs outside the root: not a candidate.
      const old = f.herdr.forkChild(pane, "claude");
      f.herdr.setProc(old, { cwd: "/tmp" });
      const started = (await f.call(COS_START, upCall(COS_START, { pane }))) as { pid: number };
      expect(started.pid).not.toBe(old);
      expect(f.db.prepare("SELECT pid FROM agent WHERE role = 'cos'").get()).toEqual({ pid: started.pid });
    } finally {
      f.close();
    }
  });

  it("still refuses a pane holding an open agent row that is not the CoS's own", async () => {
    const f = farm("cos-start-holder");
    try {
      // A Lead's row, and a row that wears the CoS's name with another role: the
      // CoS's own row is the only open `cos` row a start may find in its pane.
      for (const [tab, shell, name, role] of [
        ["lead", 600, "L1", "lead"],
        ["impostor", 700, "cos", "peer"],
      ] as const) {
        const held = f.pane(tab, shell);
        seedAgentRow(f.ws.runsDir(), name, role, held);
        await expect(f.call(COS_START, upCall(COS_START, { pane: held }))).rejects.toMatchObject({
          message: expect.stringContaining(`pane ${held} holds the open agent '${name}'`),
        });
      }
      expect(loadCosIdentity(f.ws.runsDir())).toBeNull();
    } finally {
      f.close();
    }
  });

  it("refuses a busy pane, a shell outside the root, and a pane with an engine row", async () => {
    const f = farm("cos-start-refusals");
    try {
      const busy = f.pane("busy", 500);
      f.herdr.setPanePids(busy, 500, [777]);
      await expect(f.call(COS_START, upCall(COS_START, { pane: busy }))).rejects.toMatchObject({
        message: expect.stringContaining("is busy"),
      });
      const outside = f.pane("outside", 600);
      f.herdr.setProc(600, { cwd: "/tmp" });
      await expect(f.call(COS_START, upCall(COS_START, { pane: outside }))).rejects.toMatchObject({
        message: expect.stringContaining("not the workspace root"),
      });
      const holder = f.pane("work", 700);
      seedAgentRow(f.ws.runsDir(), "w1", "peer", holder);
      await expect(f.call(COS_START, upCall(COS_START, { pane: holder }))).rejects.toMatchObject({
        message: expect.stringContaining("holds the open agent 'w1'"),
      });
      expect(loadCosIdentity(f.ws.runsDir())).toBeNull();
    } finally {
      f.close();
    }
  });

  it("answers a trust dialog in the started pane only, and binds the new child", async () => {
    const f = farm("cos-start-trust");
    try {
      const other = f.pane("other", 600);
      const pane = f.pane("main", 500);
      f.herdr.setPaneText(pane, "Do you trust the files in this folder?");
      f.herdr.setPaneTextScript(pane, ["Do you trust the files in this folder?", "ready"]);
      f.herdr.setPaneText(other, "another pane, untouched");
      f.herdr.setBlockNextStart(true);
      f.herdr.advanceTicks();
      const started = (await f.call(COS_START, upCall(COS_START, { pane }))) as { kind: string; pid: number };
      expect(started).toMatchObject({ kind: "started", pane });
      // The keys went to the pane the daemon started, never to the other pane.
      expect(f.herdr.keysToPanes()).toEqual([[pane, ["down", "enter"]]]);
      const row = f.db.prepare("SELECT pid, pane_id FROM agent WHERE role = 'cos'").get();
      expect(row).toEqual({ pid: started.pid, pane_id: pane });
      expect(started.pid).toBeGreaterThan(0);
    } finally {
      f.close();
    }
  });

  it("refuses two new harnesses under the shell, naming both", async () => {
    const f = farm("cos-start-two");
    try {
      const pane = f.pane("main", 500);
      f.herdr.advanceTicks();
      // The kernel reports one more new 'claude' under the same shell: two launches.
      const real = f.herdr.procFacts();
      f.herdr.setProc(1401, {
        comm: "claude", cwd: f.ws.root, ticks: real.nowTicks() ?? 0, exe: whichExecutable("claude") ?? undefined,
      });
      registerProcFacts({
        ...real,
        children: (pid) => [...real.children(pid), ...(real.children(pid).length > 0 ? [{ pid: 1401, exe: "claude" }] : [])],
      });
      await expect(f.call(COS_START, upCall(COS_START, { pane }))).rejects.toMatchObject({
        message: expect.stringContaining("new 'claude' processes"),
      });
      expect(loadCosIdentity(f.ws.runsDir())).toBeNull();
    } finally {
      f.close();
    }
  });

  it("ignores a new child under the shell that was born before the request", async () => {
    const f = farm("cos-start-born");
    try {
      const pane = f.pane("main", 500);
      f.herdr.advanceTicks();
      // An older process reparented under the shell right after the snapshot: new
      // to the snapshot, but its start ticks predate the request.
      const real = f.herdr.procFacts();
      f.herdr.setProc(1401, { comm: "claude", cwd: f.ws.root, ticks: 1, exe: whichExecutable("claude") ?? undefined });
      registerProcFacts({
        ...real,
        children: (pid) => [...real.children(pid), ...(real.children(pid).length > 0 ? [{ pid: 1401, exe: "claude" }] : [])],
      });
      const started = (await f.call(COS_START, upCall(COS_START, { pane }))) as { pid: number };
      expect(started.pid).not.toBe(1401);
      expect(f.db.prepare("SELECT pid FROM agent WHERE role = 'cos'").get()).toEqual({ pid: started.pid });
    } finally {
      f.close();
    }
  });

  it("refuses a squatted herdr name, names the holder, and launches nothing", async () => {
    const f = farm("cos-start-clash");
    try {
      const squatter = f.pane("work", 600);
      const pane = f.pane("main", 500);
      // Another pane holds the herdr name 'cos' without being a CoS candidate.
      await f.herdr.agentStart("cos", "bash", squatter, 5_000);
      await expect(f.call(COS_START, upCall(COS_START, { pane }))).rejects.toMatchObject({
        message: expect.stringContaining(`pane ${squatter} holds the herdr name 'cos'`),
      });
      expect(f.herdr.procFacts().children(500)).toHaveLength(0);
      expect(loadCosIdentity(f.ws.runsDir())).toBeNull();
    } finally {
      f.close();
    }
  });

  it("starts a fresh CoS in the same pane when the harness will not take the recorded session", async () => {
    const refusal = new ResumeRefused("refuses");
    const f = farm("cos-start-resume-refused", refusal);
    try {
      const pane = f.pane("main", 500);
      refusal.shell = 500;
      f.herdr.advanceTicks();
      // The harness reads `--resume gone`, prints its refusal and exits at once: the
      // pane is back at its own shell, and the id it was handed is on disk.
      const started = (await startCos(startDeps(f, refusal),
        upCall(COS_START, { pane, resume: "gone" }) as never)) as { kind: string; pid: number };
      expect(refusal.refusals).toBe(1);
      expect(started).toMatchObject({ kind: "started", pane });
      expect(refusal.procFacts().children(500).map((child) => child.pid)).toEqual([started.pid]);
      expect(f.db.prepare("SELECT pid, session FROM agent WHERE role = 'cos'").get()).toEqual({
        pid: started.pid, session: "sess:cos",
      });
    } finally {
      f.close();
    }
  });

  it("still refuses a refused resume that left the pane holding what it launched", async () => {
    const refusal = new ResumeRefused("leaves-two");
    const f = farm("cos-start-resume-left", refusal);
    try {
      const pane = f.pane("main", 500);
      refusal.shell = 500;
      f.herdr.advanceTicks();
      // No second launch would be safe here: two fresh harnesses hold the pane.
      await expect(startCos(startDeps(f, refusal),
        upCall(COS_START, { pane, resume: "gone" }) as never)).rejects.toMatchObject({
        message: expect.stringContaining("left 2 new 'claude' processes"),
      });
      expect(refusal.refusals).toBe(1);
      expect(loadCosIdentity(f.ws.runsDir())).toBeNull();
    } finally {
      f.close();
    }
  });

  it("gives a recorded session a short window and the fresh retry the full one", async () => {
    // The window a start gets when no session is recorded is the full one.
    const plain = new ResumeRefused("refuses");
    const one = farm("cos-start-window-full", plain);
    let full: number;
    try {
      const pane = one.pane("main", 500);
      plain.shell = 500;
      one.herdr.advanceTicks();
      await startCos(startDeps(one, plain), upCall(COS_START, { pane }) as never);
      full = plain.windows[0]!;
    } finally {
      one.close();
    }
    // A recorded id herdr will not take spends the whole window looking for a
    // readiness that never comes, so the first attempt gets less of one than a
    // fresh start does; the retry is a fresh start and keeps the full window.
    const refusal = new ResumeRefused("refuses");
    const two = farm("cos-start-window-resume", refusal);
    try {
      const pane = two.pane("main", 500);
      refusal.shell = 500;
      two.herdr.advanceTicks();
      const started = (await startCos(startDeps(two, refusal),
        upCall(COS_START, { pane, resume: "gone" }) as never)) as { kind: string };
      expect(started.kind).toBe("started");
      expect(refusal.windows).toHaveLength(2);
      expect(refusal.windows[0]!).toBeLessThan(full);
      expect(refusal.windows[1]!).toBe(full);
    } finally {
      two.close();
    }
  });

  it("bounds the caller over every wait a start can burn, not only the two windows", () => {
    // One attempt can spend its readiness window, the backstop past it, one readiness
    // poll, and either the trust dialog or a single failure read (mutually exclusive,
    // counted once at the larger); the pane reads around the two attempts are herdr
    // calls too, four of them at the client's own backstop.
    const attempts = (30_000 + 15_000 + 10_000 + 30_500) + (60_000 + 15_000 + 10_000 + 30_500);
    const paneReads = 4 * 30_000;
    expect(COS_START_DEADLINE_MS).toBeGreaterThanOrEqual(attempts + paneReads);
  });

  it("says a timed-out recorded session may still be coming up and how to take it", async () => {
    const refusal = new ResumeRefused("timeout-live");
    const f = farm("cos-start-timeout-live", refusal);
    try {
      const pane = f.pane("main", 500);
      refusal.shell = 500;
      f.herdr.advanceTicks();
      let thrown: unknown;
      try { await startCos(startDeps(f, refusal), upCall(COS_START, { pane, resume: "gone" }) as never); }
      catch (err) { thrown = err; }
      const said = thrown instanceof Error ? thrown.message : String(thrown);
      // Nothing is bound and nothing is killed: the harness herdr stopped waiting for
      // is still starting in the pane, and the next `up` adopts it there.
      expect(said).toContain("may still be coming up in pane");
      expect(said).toContain("run `quaqua up` again");
      expect(loadCosIdentity(f.ws.runsDir())).toBeNull();
    } finally {
      f.close();
    }
  });
});

describe("identity/cos verbs: a failed bind write", () => {
  it("leaves the previous row, closes its transaction, and says why", async () => {
    const f = farm("cos-bind-failure");
    try {
      const pane = f.pane("main", 500);
      f.herdr.advanceTicks();
      const first = (await f.call(COS_START, upCall(COS_START, { pane }))) as { pid: number };
      const before = f.db.prepare("SELECT pid, harness, session FROM agent WHERE role = 'cos'").get();
      // The next write fails inside the transaction, as a full disk would.
      f.db.exec(
        "CREATE TRIGGER rv BEFORE UPDATE ON agent WHEN NEW.role = 'cos' BEGIN SELECT RAISE(ABORT, 'rv forced'); END",
      );
      f.herdr.advanceTicks();
      const second = f.pane("main2", 600);
      // A hand relaunch in the other pane makes that the single candidate.
      await f.herdr.agentStart("cos2", "claude", second, 5_000);
      f.herdr.setProc(902, { cwd: f.ws.root });
      await f.herdr.paneClose(pane);
      await expect(f.call(COS_ADOPT, upCall(COS_ADOPT, {}))).rejects.toMatchObject({
        message: expect.stringContaining("the binding could not be written"),
      });
      expect(f.db.prepare("SELECT pid, harness, session FROM agent WHERE role = 'cos'").get()).toEqual(before);
      // Rolled back, not left open: a second connection can write at once, which
      // an uncommitted transaction on the first would block.
      const other = openDb(path.join(f.ws.runsDir(), DB_FILE));
      try {
        other.prepare("INSERT INTO setting (key, value_json) VALUES ('rv.probe', '1')").run();
        expect(other.prepare("SELECT value_json FROM setting WHERE key = 'rv.probe'").get()).toEqual({ value_json: "1" });
      } finally {
        other.close();
      }
      expect(first.pid).toBeGreaterThan(0);
    } finally {
      f.close();
    }
  });
});

describe("identity/binding reload", () => {
  it("keeps the CoS across a daemon restart, even when herdr minted a new pane id", async () => {
    const f = farm("binding-reload");
    try {
      const pane = f.pane("main", 500);
      f.herdr.advanceTicks();
      const started = (await f.call(COS_START, upCall(COS_START, { pane }))) as { pid: number };
      f.herdr.link(started.pid, 950);
      // A herdr restart: the old pane is gone and the same shell lives in a new
      // pane id. The reload derives the pane from /proc, so the CoS keeps its id.
      const bound = f.db.prepare("SELECT pid, start_ticks FROM agent WHERE role = 'cos'").get() as {
        pid: number; start_ticks: number;
      };
      const moved = f.pane("main", 500, [{ pid: bound.pid, exe: "claude" }]);
      // The same harness lives under the same shell, which herdr handed a new pane id.
      f.herdr.setProc(bound.pid, { ticks: bound.start_ticks, cwd: f.ws.root, comm: "claude" });
      await f.herdr.paneClose(pane);
      const restarted = new HerdrPeers(f.herdr, f.ws.runsDir());
      expect(moved).not.toBe(pane);
      expect(await restarted.resolvePane({ pid: 950, uid: ownUid() })).toEqual({ caller: "cos", pane: moved });
      // The row already names this very process: adopt says live and writes nothing.
      const before = fs.readFileSync(path.join(f.ws.runsDir(), "qq.db"));
      expect(await f.call(COS_ADOPT, upCall(COS_ADOPT, {}))).toMatchObject({
        kind: "live", pane: moved, pid: started.pid,
      });
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM agent WHERE role = 'cos'").get()).toEqual({ n: 1 });
      expect(before.length).toBeGreaterThan(0);
      // A hand-written row pointing at a non-harness pid is not believed.
      f.db.prepare("UPDATE agent SET pid = 610 WHERE role = 'cos'").run();
      f.herdr.setProc(610, { comm: "bash" });
      f.herdr.link(610, 611);
      expect(await restarted.resolvePane({ pid: 611, uid: ownUid() })).toEqual({ caller: PRINCIPAL, pane: null });
      // A legacy row (pane, no pid) is unbound: still Principal, and still reporting
      // the pane 950 runs in (the harness descendant of the pane shell it moved to).
      f.db.prepare("UPDATE agent SET pid = NULL, start_ticks = NULL, boot_id = NULL WHERE role = 'cos'").run();
      expect(await restarted.resolvePane({ pid: 950, uid: ownUid() })).toEqual({ caller: PRINCIPAL, pane: moved });
    } finally {
      f.close();
    }
  });

  it("drops the reload when the pane shell, the harness name, the root or the holder disagrees", async () => {
    const f = farm("binding-reload-guards");
    try {
      const pane = f.pane("main", 500);
      f.herdr.advanceTicks();
      const started = (await f.call(COS_START, upCall(COS_START, { pane }))) as { pid: number };
      f.herdr.link(started.pid, 950);
      const peers = () => new HerdrPeers(f.herdr, f.ws.runsDir());
      expect(await peers().resolvePane({ pid: 950, uid: ownUid() })).toEqual({ caller: "cos", pane });
      // The bound pid is in the ancestry but the pane's shell is not: not the CoS.
      f.herdr.link(999, started.pid);
      expect(await peers().resolvePane({ pid: 950, uid: ownUid() })).toEqual({ caller: PRINCIPAL, pane: null });
      f.herdr.link(500, started.pid);
      // The kernel calls the pid something else than the recorded harness.
      f.herdr.setProc(started.pid, { comm: "bash" });
      expect(await peers().resolvePane({ pid: 950, uid: ownUid() })).toEqual({ caller: PRINCIPAL, pane });
      f.herdr.setProc(started.pid, { comm: "claude", cwd: "/tmp" });
      // The harness left the workspace root.
      expect(await peers().resolvePane({ pid: 950, uid: ownUid() })).toEqual({ caller: PRINCIPAL, pane });
      f.herdr.setProc(started.pid, { cwd: f.ws.root });
      // The pane now holds an open worker row: it is that agent, not the CoS.
      seedAgentRow(f.ws.runsDir(), "w1", "peer", pane);
      expect(await peers().resolvePane({ pid: 950, uid: ownUid() })).toEqual({ caller: "w1", pane });
    } finally {
      f.close();
    }
  });

  it("is the Principal when the pid is gone, reused, or from another boot", async () => {
    const f = farm("binding-kernel");
    try {
      const pane = f.pane("main", 500);
      f.herdr.advanceTicks();
      const started = (await f.call(COS_START, upCall(COS_START, { pane }))) as { pid: number };
      f.herdr.link(started.pid, 950);
      const peers = () => new HerdrPeers(f.herdr, f.ws.runsDir());
      expect(await peers().resolvePane({ pid: 950, uid: ownUid() })).toEqual({ caller: "cos", pane });
      // A sibling in the same pane, not a descendant of the harness.
      f.herdr.link(500, 951);
      expect(await peers().resolvePane({ pid: 951, uid: ownUid() })).toEqual({ caller: PRINCIPAL, pane });
      // Another boot.
      const boot = f.db.prepare("SELECT boot_id FROM agent WHERE role = 'cos'").get() as { boot_id: string };
      f.db.prepare("UPDATE agent SET boot_id = ? WHERE role = 'cos'").run("boot-other");
      expect(await peers().resolvePane({ pid: 950, uid: ownUid() })).toEqual({ caller: PRINCIPAL, pane });
      // A reused pid: same number, other ticks.
      f.db.prepare("UPDATE agent SET boot_id = ? WHERE role = 'cos'").run(boot.boot_id);
      f.herdr.setProc(started.pid, { ticks: 1 });
      expect(await peers().resolvePane({ pid: 950, uid: ownUid() })).toEqual({ caller: PRINCIPAL, pane });
    } finally {
      f.close();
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
    expect(await retagCos(panes, "p2", "farm1", "CoS")).toEqual({ kind: "skipped", role: "lead" });
    expect(panes.reports).toHaveLength(1);
  });

  it("heals the bound pane's tokens and reads the session from the row", async () => {
    const f = farm("identity-heal");
    try {
      const pane = f.pane("main", 500);
      f.herdr.advanceTicks();
      await f.call(COS_START, upCall(COS_START, { pane }));
      const panes = new FakePaneOps();
      panes.panes.set(pane, { agent_session: "sess:cos", tokens: {} });
      expect(loadCosIdentity(f.ws.runsDir())).toEqual({ agentSession: "sess:cos", paneId: pane });
      const healed = await heal(panes, f.ws.runsDir());
      expect(healed).toHaveLength(1);
      expect(healed[0]).toContain(`tagged cos pane ${pane}`);
      panes.panes.set(pane, { agent_session: "sess:someone-else", tokens: {} });
      expect(await heal(panes, f.ws.runsDir())).toEqual([]);
      expect(cosLabelIn(f.ws.runsDir())).toBe(DEFAULT_COS_LABEL);
      expect(new HerdrPaneOps(f.herdr)).toBeDefined();
    } finally {
      f.close();
    }
  });
});

describe("identity/cos verbs: the executable test follows the installation", () => {
  it("accepts a harness updated or deleted after launch, and refuses a foreign path", async () => {
    // The layout on this machine: bin/claude -> bin/versions/2.1.333.
    const ws = new TestWorkspace("cos-adopt-install");
    const herdr = new FakeHerdr();
    herdr.setWorkspaceRoot(ws.root);
    const versions = path.join(ws.root, "bin", "versions");
    fs.mkdirSync(versions, { recursive: true });
    for (const version of ["2.1.333", "2.1.300"]) {
      fs.writeFileSync(path.join(versions, version), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    fs.symlinkSync(path.join(versions, "2.1.333"), path.join(ws.root, "bin", "claude"));
    const path0 = process.env.PATH;
    process.env.PATH = `${path.join(ws.root, "bin")}:${path0 ?? ""}`;
    registerProcFacts(herdr.procFacts());
    const peers = boot(ws.runsDir(), herdr);
    seedLaunch(peers.db);
    try {
      const pane = herdr.seedPane("main");
      herdr.setPaneProcesses(pane, 500);
      herdr.advanceTicks();
      expect(await peers.call(COS_ADOPT, upCall(COS_ADOPT, {}))).toEqual({ kind: "none", pane: null, pid: null });
      await herdr.agentStart("cos", "claude", pane, 5_000);
      // Another harness in the same directory is not the installation, and a
      // doubled deleted marker is not a path the kernel hands out.
      herdr.setProc(901, { cwd: ws.root, comm: "claude", exe: path.join(versions, "python3") });
      expect(await peers.call(COS_ADOPT, upCall(COS_ADOPT, {}))).toEqual({ kind: "none", pane: null, pid: null });
      herdr.setProc(901, { exe: `${path.join(versions, "2.1.333")} (deleted) (deleted)` });
      expect(await peers.call(COS_ADOPT, upCall(COS_ADOPT, {}))).toEqual({ kind: "none", pane: null, pid: null });
      // Updated between launch and adopt: another version in the same install.
      herdr.setProc(901, { cwd: ws.root, comm: "claude", exe: path.join(versions, "2.1.300") });
      expect(await peers.call(COS_ADOPT, upCall(COS_ADOPT, {}))).toMatchObject({ kind: "adopted", pid: 901 });
      // Removed after launch: the kernel keeps the path with " (deleted)".
      peers.db.prepare("UPDATE agent SET pid = NULL WHERE role = 'cos'").run();
      herdr.setProc(901, { exe: `${path.join(versions, "2.1.333")} (deleted)` });
      expect(await peers.call(COS_ADOPT, upCall(COS_ADOPT, {}))).toMatchObject({ kind: "adopted", pid: 901 });
      // A claude outside the installation is never the CoS, however named.
      peers.db.prepare("UPDATE agent SET pid = NULL WHERE role = 'cos'").run();
      herdr.setProc(901, { exe: "/tmp/claude" });
      expect(await peers.call(COS_ADOPT, upCall(COS_ADOPT, {}))).toEqual({ kind: "none", pane: null, pid: null });
    } finally {
      process.env.PATH = path0;
      registerProcFacts(null);
      peers.db.close();
      ws.cleanup();
    }
  });
});
