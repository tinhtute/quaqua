import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import { waitFor } from "./helpers.js";
import {
  AGENT_ONLY,
  PRINCIPAL,
  UNMAPPED_PEER,
  type PeerCred,
  type PeerResolver,
} from "../src/core/contracts/index.js";
import {
  AtomicFileLockProvider,
  CALLER_LOOKUP_VERB,
  Daemon,
  lookupCaller,
  pingDaemon,
  stateSweeper,
  Store,
  Supervisor,
  watchAgent,
  watchReport,
  type Journal,
  type Progress,
  type WorkflowDriver,
  type WorkflowEvent,
} from "../src/daemon/index.js";
import { openDb } from "../src/core/db/index.js";
import { DB_FILE } from "../src/core/db/path.js";
import { FakeHerdr, Reply, Verb } from "../src/orchestration/herdr/index.js";
import { StaticPeerCredProvider } from "../src/governance/identity/peer.js";
import {
  BAD_REQUEST,
  call,
  createRequest,
  responseIntoResult,
  RpcError,
  socketPath,
  UNKNOWN_VERB,
} from "../src/core/rpc/index.js";
import { TestWorkspace } from "./testkit/index.js";

async function startTestDaemon(
  daemon: Daemon,
): Promise<{ socket: string; stop: () => Promise<void> }> {
  let resolveReady!: (s: string) => void;
  const ready = new Promise<string>((r) => {
    resolveReady = r;
  });
  const servePromise = daemon.serve((sock) => resolveReady(sock));
  const socket = await ready;
  return {
    socket,
    stop: async () => {
      try {
        await call(socket, createRequest("daemon.stop", null));
      } catch {
        // already stopped
      }
      await servePromise;
    },
  };
}

function makeCounterDriver(
  id: string,
  targetSignals: number,
  received: WorkflowEvent[],
): WorkflowDriver {
  let count = 0;
  return {
    advance(journal: Journal, events: WorkflowEvent[]): Progress {
      for (const ev of events) {
        received.push(ev);
        count += 1;
        journal.appendEvent(id, {
          seq: 0,
          ts_ms: Date.now(),
          kind: "signal",
          payload_json: JSON.stringify(ev),
        });
      }
      if (count >= targetSignals) {
        return { kind: "completed" };
      }
      return { kind: "running" };
    },
    nextDeadline(): number | null {
      return null;
    },
  };
}

describe("daemon core, lock, rpc, supervisor", () => {
  it("serves ping, unknown_verb, bad_request, and enforces exclusive workspace lock", async () => {
    const ws = new TestWorkspace("daemon-core");
    try {
      const d1 = Daemon.new(ws.runsDir(), { disableBackgroundLoops: true });
      const { socket, stop } = await startTestDaemon(d1);

      expect(await pingDaemon(ws.runsDir())).toBe(true);

      // Second daemon on same runsDir fails to acquire lock.
      const d2 = Daemon.new(ws.runsDir(), { disableBackgroundLoops: true });
      await expect(d2.serve()).rejects.toThrow(/already holds/);

      // Unknown verb returns UNKNOWN_VERB.
      const unknown = await call(socket, createRequest("no.such.verb", null));
      expect(() => responseIntoResult(unknown)).toThrowError(RpcError);
      expect(unknown.error?.code).toBe(UNKNOWN_VERB);

      // Missing required arg returns BAD_REQUEST.
      const bad = await call(socket, createRequest("workflow.get", {}));
      expect(bad.error?.code).toBe(BAD_REQUEST);

      await stop();
      expect(await pingDaemon(ws.runsDir(), 200)).toBe(false);
    } finally {
      ws.cleanup();
    }
  });

  it("AtomicFileLockProvider recovers stale lockfiles", () => {
    const ws = new TestWorkspace("lock-stale");
    try {
      const lockPath = path.join(ws.runsDir(), ".qq.lock");
      fs.writeFileSync(lockPath, "999999999\n", "utf8");
      const prov = new AtomicFileLockProvider();
      const handle = prov.tryLockExclusive(lockPath);
      expect(handle).not.toBeNull();
      // Second attempt in same process fails.
      expect(prov.tryLockExclusive(lockPath)).toBeNull();
      handle!.release();
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      ws.cleanup();
    }
  });

  it("starts, signals, completes, and recovers workflows across restarts", async () => {
    const ws = new TestWorkspace("daemon-wf");
    try {
      const received: WorkflowEvent[] = [];

      const d1 = Daemon.new(ws.runsDir(), { disableBackgroundLoops: true });
      d1.registerKind("counter", (id: string) => makeCounterDriver(id, 2, received));
      const run1 = await startTestDaemon(d1);

      const started = responseIntoResult(
        await call(
          run1.socket,
          createRequest("workflow.start", { kind: "counter", id: "wf-1", input: null }),
        ),
      );
      expect(started).toEqual({ started: true, id: "wf-1", kind: "counter" });

      // Duplicate start is idempotent (started: false).
      const dup = responseIntoResult(
        await call(
          run1.socket,
          createRequest("workflow.start", { kind: "counter", id: "wf-1", input: null }),
        ),
      );
      expect(dup).toEqual({ started: false, id: "wf-1", kind: "counter" });

      // Send 1 signal, then shut down before completion.
      responseIntoResult(
        await call(
          run1.socket,
          createRequest("workflow.signal", {
            id: "wf-1",
            source: "test",
            name: "step",
            payload: { n: 1 },
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 40));
      await run1.stop();

      // Restart daemon; wf-1 should be recovered as running, then finish on 2nd signal.
      const d2 = Daemon.new(ws.runsDir(), { disableBackgroundLoops: true });
      d2.registerKind("counter", (id: string) => {
        // Replay: count existing events in journal? For this mock, 1 more signal finishes.
        return makeCounterDriver(id, 1, received);
      });
      const run2 = await startTestDaemon(d2);

      responseIntoResult(
        await call(
          run2.socket,
          createRequest("workflow.signal", {
            id: "wf-1",
            source: "test",
            name: "step",
            payload: { n: 2 },
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 40));

      const wf = responseIntoResult(
        await call(run2.socket, createRequest("workflow.get", { id: "wf-1" })),
      ) as Record<string, unknown>;
      expect(wf.state).toBe("completed");
      expect(wf.finished_ms).not.toBeNull();
      expect(received).toHaveLength(2);

      await run2.stop();
    } finally {
      ws.cleanup();
    }
  });
});

describe("daemon peer gate & caller.lookup", () => {
  it("allows Principal on read verbs, refuses Principal on write verbs, and identifies CoS", async () => {
    const ws = new TestWorkspace("daemon-peer");
    try {
      let currentCaller = PRINCIPAL;
      let currentPane: string | null = null;

      const resolver: PeerResolver = {
        async resolve(_cred: PeerCred) {
          return currentCaller;
        },
        async resolvePane(_cred: PeerCred) {
          return { caller: currentCaller, pane: currentPane };
        },
      };

      const d = Daemon.new(ws.runsDir(), { disableBackgroundLoops: true });
      d.requirePeer(resolver, new StaticPeerCredProvider({ pid: 123, uid: 1000 }));
      d.registerVerb("echo.caller", (_ctx, req) => ({
        caller: req.caller ?? null,
        caller_pane: req.caller_pane ?? null,
      }));
      const { socket, stop } = await startTestDaemon(d);

      // Principal can call read verbs like ping, daemon.ping, & status.
      const ping = responseIntoResult(await call(socket, createRequest("ping", null)));
      expect((ping as Record<string, unknown>).ok).toBe(true);
      const status = responseIntoResult(await call(socket, createRequest("status", null)));
      expect((status as Record<string, unknown>).workflows).toEqual([]);

      // Principal is refused on non-read verbs (including stop/daemon.stop) with agent_only.
      const writeAttempt = await call(socket, createRequest("echo.caller", null));
      expect(writeAttempt.ok).toBe(false);
      expect(writeAttempt.error?.code).toBe(AGENT_ONLY);

      const stopAttempt = await call(socket, createRequest("daemon.stop", null));
      expect(stopAttempt.ok).toBe(false);
      expect(stopAttempt.error?.code).toBe(AGENT_ONLY);

      // Switch peer to CoS pane.
      currentCaller = "cos";
      currentPane = "pane-cos";
      const spoofed = createRequest("echo.caller", null);
      spoofed.caller = "fake-attacker";
      const echoed = responseIntoResult(await call(socket, spoofed));
      expect(echoed).toEqual({ caller: "cos", caller_pane: "pane-cos" });

      expect(await lookupCaller(ws.runsDir())).toEqual({ kind: "cos" });

      // Switch peer to worker pane.
      currentCaller = "lead-7";
      currentPane = "pane-7";
      expect(await lookupCaller(ws.runsDir())).toEqual({ kind: "other", name: "lead-7" });

      // Clean up via identified agent (Principal cannot stop the daemon).
      await stop();
    } finally {
      ws.cleanup();
    }
  });

  it("caller.lookup refuses when daemon has no peer gate", async () => {
    const ws = new TestWorkspace("daemon-open-caller");
    try {
      const d = Daemon.new(ws.runsDir(), { disableBackgroundLoops: true });
      const { socket, stop } = await startTestDaemon(d);
      const res = await call(socket, createRequest(CALLER_LOOKUP_VERB, null));
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe(UNMAPPED_PEER);
      expect(await lookupCaller(ws.runsDir())).toEqual({ kind: "unknown" });
      await stop();
    } finally {
      ws.cleanup();
    }
  });
});

describe("daemon watchers", () => {
  it("delivers a report armed on the first advance of a recovered workflow", async () => {
    const ws = new TestWorkspace("daemon-recover-report");
    const store = Store.open(ws.dbPath());
    const abort = new AbortController();
    const id = "wf-recover-report";
    const reportFile = path.join(ws.runsDir(), "report.md");
    const events: WorkflowEvent[] = [];
    let reportWatch: ReturnType<typeof watchReport> | undefined;
    const sup = new Supervisor(store, new Map([
      ["w", (): WorkflowDriver => ({
        advance(_journal, batch) {
          if (!reportWatch) reportWatch = watchReport(reportFile, id, sup, abort.signal);
          events.push(...batch);
          return { kind: batch.length ? "completed" : "running" };
        },
        nextDeadline: () => null,
      })],
    ]));
    try {
      store.registerWorkflow(id, "w", Date.now());
      fs.writeFileSync(reportFile, "report after restart", "utf8");
      expect(await sup.recover()).toEqual([id]);
      await waitFor(() => expect(store.workflow(id)?.state).toBe("completed"));
      expect(events).toEqual([{
        kind: "signal", source: "report", name: "appeared",
        payload: { path: reportFile, bytes: 20 },
      }]);
    } finally {
      abort.abort();
      await reportWatch?.done;
      await sup.shutdown();
      store.close();
      ws.cleanup();
    }
  });

  it("watchAgent and watchReport deliver signals into supervisor", async () => {
    const ws = new TestWorkspace("daemon-watch");
    try {
      const store = Store.open(path.join(ws.runsDir(), DB_FILE));
      const events: WorkflowEvent[] = [];
      const kinds = new Map([
        ["w", (id: string) => makeCounterDriver(id, 2, events)],
      ]);
      const sup = new Supervisor(store, kinds);
      await sup.start("w", "wf-watch", null);

      const herdr = new FakeHerdr();
      herdr.setReply(
        Verb.Get,
        Reply.ok(JSON.stringify({ result: { agent: { agent_status: "working" } } })),
      );
      herdr.setReply(Verb.Wait, Reply.err("agent_not_found"));

      const abort = new AbortController();
      const reportFile = path.join(ws.runsDir(), "report.md");

      const hAgent = watchAgent(herdr, "lead-1", "wf-watch", sup, abort.signal);
      const hReport = watchReport(reportFile, "wf-watch", sup, abort.signal);

      fs.writeFileSync(reportFile, "done", "utf8");
      await new Promise((r) => setTimeout(r, 300));
      abort.abort();
      await Promise.all([hAgent.done, hReport.done]);
      await sup.shutdown();
      store.close();

      expect(events.some((e) => e.source === "herdr" && e.name === "status")).toBe(true);
      expect(events.some((e) => e.source === "report" && e.name === "appeared")).toBe(true);
    } finally {
      ws.cleanup();
    }
  });

  it("stateSweeper notifies on blocked/done transitions", async () => {
    const ws = new TestWorkspace("daemon-sweeper");
    try {
      const db = openDb(path.join(ws.runsDir(), DB_FILE));
      db.prepare(
        "INSERT INTO agent (name, role, started_ms) VALUES ('lead-1', 'lead', ?)",
      ).run(Date.now() - 60_000);
      db.prepare(
        "INSERT INTO setting (key, value_json) VALUES ('notify.sweep_ms', '15')",
      ).run();
      db.close();

      const store = Store.open(path.join(ws.runsDir(), DB_FILE));
      const sup = new Supervisor(store, new Map());
      const herdr = new FakeHerdr();
      herdr.setReply(
        Verb.Get,
        Reply.ok(JSON.stringify({ result: { agent: { agent_status: "blocked" } } })),
      );

      const mailed: Array<{ name: string; state: string }> = [];
      const abort = new AbortController();
      const ctx = {
        runsDir: ws.runsDir(),
        socket: socketPath(ws.runsDir()),
        db: store.db,
        store,
        supervisor: sup,
        herdr,
        requestShutdown: () => {},
        watchAgent: () => {},
        watchReport: () => {},
      };
      const handle = stateSweeper(ctx, abort.signal, {
        stateMail: (_c, name, _role, state) => {
          mailed.push({ name, state });
        },
      });
      await new Promise((r) => setTimeout(r, 80));
      abort.abort();
      await handle.done;
      await sup.shutdown();
      store.close();

      expect(mailed).toEqual([{ name: "lead-1", state: "blocked" }]);
    } finally {
      ws.cleanup();
    }
  });
});
