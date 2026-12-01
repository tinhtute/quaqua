import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { DatabaseSync } from "../core/db/sqlite.js";
import { resolve as resolveActor } from "../governance/authority/policy.js";
import type {
  DaemonHost,
  FileLockHandle,
  FileLockProvider,
  PeerCredProvider,
  PeerResolver,
  VerbHandler,
} from "../core/contracts/index.js";
import { PRINCIPAL, UNMAPPED_PEER } from "../core/contracts/index.js";
import {
  CliError,
  EXIT_USAGE,
  type Install,
  type Registry,
} from "../cli/index.js";
import { DB_FILE } from "../core/db/path.js";
import { CliHerdr, type HerdrClient } from "../orchestration/herdr/index.js";
import {
  agentOnlyRefusal,
  getSocketFd,
  OsPeerCredProvider,
} from "../governance/identity/peer.js";
import {
  BAD_REQUEST,
  call,
  createRequest,
  errResponse,
  okResponse,
  parseRequestLine,
  responseIntoResult,
  RpcError,
  socketPath,
  UNKNOWN_VERB,
  type JsonValue,
  type RpcRequest,
  type RpcResponse,
} from "../core/rpc/index.js";
import { registerCallerVerb } from "./caller.js";
import { registerGrantVerbs, type GrantDeps } from "./grant.js";
import { AtomicFileLockProvider, WORKSPACE_LOCK_FILE } from "./lock.js";
import { registerMemoryWriteVerb, type MemoryWriteDeps } from "./memory_write.js";
import { registerPrMergeVerb, type PrMergeDeps } from "./pr_merge.js";
import { registerPushDoorVerb, type PushDoorDeps } from "./push_door.js";
import {
  spawnScheduleRunner,
  type ScheduleJobsFactory,
} from "./schedule.js";
import {
  installService,
  ProcessServiceRunner,
  Service,
  spawnServiceLoop,
} from "./service.js";
import { Store, workflowRowToJson } from "./store.js";
import {
  Supervisor,
  type Factory,
  type LiveHook,
} from "./supervisor.js";
import {
  internalError,
  strArg,
  type FullDaemonCtx,
  type FullVerbHandler,
  type VerbRegistry,
} from "./types.js";
import {
  stateSweeper,
  watchAgent,
  watchReport,
  type WatchDeps,
  type WatchHandle,
} from "./watch.js";

export * from "./caller.js";
export * from "./grant.js";
export * from "./lock.js";
export * from "./memory_write.js";
export * from "./pr_merge.js";
export * from "./push_door.js";
export * from "./schedule.js";
export * from "./service.js";
export * from "./store.js";
export * from "./supervisor.js";
export * from "./types.js";
export * from "./watch.js";

/** Default socket wait when checking if a daemon is already up. */
const PING_TIMEOUT_MS = 1_000;
/** Maximum buffered bytes for a single newline-delimited RPC request. */
const MAX_REQUEST_BYTES = 1024 * 1024;

/** Returns true if a process is actively accepting connections on Unix `sockPath`. */
function isSocketListening(sockPath: string, timeoutMs = 300): Promise<boolean> {
  if (!fs.existsSync(sockPath)) return Promise.resolve(false);
  return new Promise((resolve) => {
    // Handlers before connect, for the same reason as `call` in core/rpc: a
    // failed unix connect must arrive as an 'error' event, never as an
    // uncaught exception that skips the settle path.
    const conn = new net.Socket();
    let done = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const finish = (listening: boolean) => {
      if (done) return;
      done = true;
      if (deadline !== undefined) clearTimeout(deadline);
      conn.destroy();
      resolve(listening);
    };
    conn.once("connect", () => finish(true));
    conn.once("error", () => finish(false));
    deadline = setTimeout(() => finish(false), timeoutMs);
    deadline.unref?.();
    try {
      conn.connect({ path: sockPath });
    } catch {
      finish(false);
    }
  });
}

/**
 * Verbs that a Principal caller (same UID as the daemon, outside any agent pane)
 * is allowed to invoke. Every other verb is agent-only and refused with `agent_only`.
 */
export const PRINCIPAL_READ_VERBS: ReadonlySet<string> = new Set([
  "ping",
  "daemon.ping",
  "status",
  "workflow.list",
  "workflow.get",
  "agent.list",
  "agent.get",
  "task.list",
  "task.get",
  "mail.list",
  "mail.get",
  "proposal.list",
  "proposal.get",
  "setting.list",
  "setting.get",
  // `quaqua up` runs outside every pane, so the gate names it the Principal: these
  // two verbs refuse any caller that resolves to a pane, and up is that caller.
  "cos.start",
  "cos.adopt",
]);

export interface DaemonOptions {
  herdr?: HerdrClient;
  lockProvider?: FileLockProvider;
  peerCredProvider?: PeerCredProvider;
  grantDeps?: GrantDeps;
  memoryWriteDeps?: MemoryWriteDeps;
  prMergeDeps?: PrMergeDeps;
  pushDoorDeps?: PushDoorDeps;
  watchDeps?: WatchDeps;
  scheduleJobsFactory?: ScheduleJobsFactory;
  /** Disable background sweeper/schedule threads (useful in unit tests). */
  disableBackgroundLoops?: boolean;
}

/**
 * The quaqua workspace daemon: holds the workspace lock, serves JSON-line RPC
 * over a Unix domain socket, supervises durable workflows, and runs watchers.
 */
export class Daemon implements DaemonHost, VerbRegistry {
  private readonly _runsDir: string;
  private readonly _socket: string;
  private readonly _herdr: HerdrClient;
  private readonly _lockProvider: FileLockProvider;
  private _peerCredProvider: PeerCredProvider;
  private _peerResolver: PeerResolver | null = null;
  private readonly verbs = new Map<string, FullVerbHandler>();
  private readonly kinds = new Map<string, Factory>();
  private readonly liveHooks: LiveHook[] = [];
  private _serviceEnabled = false;
  private _shutdownFn: (() => void) | null = null;
  private _watchReportFn: ((workflow: string, filePath: string) => void) | null = null;
  private readonly _pendingReportWatches: Array<[string, string]> = [];
  private readonly opts: DaemonOptions;

  constructor(runsDir: string, opts: DaemonOptions = {}) {
    this._runsDir = runsDir;
    this._socket = socketPath(runsDir);
    this._herdr = opts.herdr ?? new CliHerdr();
    this._lockProvider = opts.lockProvider ?? new AtomicFileLockProvider();
    this._peerCredProvider = opts.peerCredProvider ?? new OsPeerCredProvider();
    this.opts = opts;

    this.registerCoreVerbs();
    registerCallerVerb(this);
    registerGrantVerbs(this, opts.grantDeps);
    registerMemoryWriteVerb(this, opts.memoryWriteDeps);
    registerPrMergeVerb(this, opts.prMergeDeps);
    registerPushDoorVerb(this, opts.pushDoorDeps);
  }

  static new(runsDir: string, opts: DaemonOptions = {}): Daemon {
    return new Daemon(runsDir, opts);
  }

  runsDir(): string {
    return this._runsDir;
  }

  socket(): string {
    return this._socket;
  }

  herdr(): HerdrClient {
    return this._herdr;
  }

  /** Enables peer-credential authentication using `resolver` and optional `credProvider`. */
  requirePeer(resolver: PeerResolver, credProvider?: PeerCredProvider): this {
    this._peerResolver = resolver;
    if (credProvider) {
      this._peerCredProvider = credProvider;
    }
    return this;
  }

  /** Registers a verb handler. Accepts either `FullVerbHandler` or contract `VerbHandler`. */
  registerVerb(name: string, handler: FullVerbHandler): void;
  registerVerb(name: string, handler: VerbHandler): void;
  registerVerb(name: string, handler: FullVerbHandler | VerbHandler): void {
    this.verbs.set(name, handler as FullVerbHandler);
  }

  registerKind(kind: string, factory: unknown): void {
    this.kinds.set(kind, factory as Factory);
  }

  onWorkflowLive(hook: LiveHook): void {
    this.liveHooks.push(hook);
  }

  enableService(): void {
    this._serviceEnabled = true;
  }

  /** Triggers clean in-process shutdown of an active `serve()` call. */
  requestShutdown(): void {
    this._shutdownFn?.();
  }

  /** Arms a report-file watcher for a workflow (queues if called before `serve()`). */
  watchReport(workflow: string, filePath: string): void {
    if (this._watchReportFn) {
      this._watchReportFn(workflow, filePath);
    } else {
      this._pendingReportWatches.push([workflow, filePath]);
    }
  }

  private registerCoreVerbs(): void {
    const pingHandler = () => ({
      pong: true,
      ok: true,
      pid: process.pid,
      socket: this._socket,
    });
    const stopHandler = (ctx: FullDaemonCtx) => {
      ctx.requestShutdown();
      return { stopping: true };
    };
    const signalHandler = (ctx: FullDaemonCtx, req: RpcRequest) => {
      const argsObj =
        req.args && typeof req.args === "object" && !Array.isArray(req.args)
          ? (req.args as Record<string, unknown>)
          : {};
      const id =
        typeof argsObj.workflow === "string"
          ? argsObj.workflow
          : typeof argsObj.id === "string"
            ? argsObj.id
            : null;
      if (!id) {
        throw new RpcError(BAD_REQUEST, "missing string argument 'workflow' (or 'id')");
      }
      const source = typeof argsObj.source === "string" ? argsObj.source : "cli";
      const name = strArg(req.args, "name");
      const payload: JsonValue =
        "payload" in argsObj ? ((argsObj.payload as JsonValue | undefined) ?? null) : null;
      const isPipelineControl =
        id.startsWith("pipeline:") &&
        (source === "pipeline" || name === "cancel" || name === "resume");
      if (isPipelineControl || req.caller != null) {
        const denied = (why: string) => new RpcError("refused", `signal ${id}: ${why}`);
        if (!req.caller) throw denied("no caller named");
        const actor = resolveActor(ctx.db, req.caller);
        if (!actor) throw denied(`${req.caller} is not an active agent`);
        if (isPipelineControl) {
          if (actor.role === "peer") {
            throw denied(`${req.caller} is a peer; only CoS, Supervisor, or project Lead may signal ${name}`);
          }
          if (actor.role === "lead") {
            const first = ctx.store.journal().loadEvents(id, 1).find((e) => e.kind === "workflow_started");
            let projectId: number | null = null;
            if (first) {
              try {
                const parsed = JSON.parse(first.payload_json) as { input?: { project_id?: unknown } };
                if (typeof parsed.input?.project_id === "number") {
                  projectId = parsed.input.project_id;
                }
              } catch {
                // fall through to refusal
              }
            }
            if (projectId === null || projectId !== actor.projectId) {
              throw denied(`${req.caller} leads another project`);
            }
          }
        } else if (actor.role === "peer" && (name === "cancel" || name === "resume")) {
          throw denied(`${req.caller} is a peer; cannot send ${name}`);
        }
      }
      try {
        ctx.supervisor.signal(id, source, name, payload);
        return { delivered: true, signaled: true, id, workflow: id };
      } catch (err) {
        throw new RpcError("no_such_workflow", err instanceof Error ? err.message : String(err));
      }
    };
    const statusHandler = (ctx: FullDaemonCtx, req: RpcRequest): JsonValue => {
      const argsObj =
        req.args && typeof req.args === "object" && !Array.isArray(req.args)
          ? (req.args as Record<string, unknown>)
          : null;
      const id =
        argsObj && typeof argsObj.workflow === "string"
          ? argsObj.workflow
          : argsObj && typeof argsObj.id === "string"
            ? argsObj.id
            : null;
      if (id) {
        const row = ctx.store.workflow(id);
        if (!row) {
          throw new RpcError("not_found", `workflow '${id}' not found`);
        }
        const snap = ctx.store.journal().loadLatestSnapshot(id);
        const running = ctx.supervisor.isRunning(id);
        return {
          ...workflowRowToJson(row),
          loop: running,
          live: running,
          snapshot: snap ? (JSON.parse(snap.state_json) as JsonValue) : null,
        };
      }
      return {
        workflows: ctx.store.workflows().map((w) => {
          const running = ctx.supervisor.isRunning(w.id);
          return {
            ...workflowRowToJson(w),
            loop: running,
            live: running,
          };
        }),
      };
    };

    this.registerVerb("ping", pingHandler);
    this.registerVerb("daemon.ping", pingHandler);
    this.registerVerb("stop", stopHandler);
    this.registerVerb("daemon.stop", stopHandler);
    this.registerVerb("signal", signalHandler);
    this.registerVerb("workflow.signal", signalHandler);
    this.registerVerb("status", statusHandler);

    this.registerVerb("workflow.start", async (ctx: FullDaemonCtx, req: RpcRequest) => {
      const kind = strArg(req.args, "kind");
      const id = strArg(req.args, "id");
      const input: JsonValue =
        req.args && typeof req.args === "object" && !Array.isArray(req.args) && "input" in req.args
          ? ((req.args as Record<string, JsonValue>).input ?? null)
          : null;
      try {
        const started = await ctx.supervisor.start(kind, id, input);
        return { started, id, kind };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith("unknown workflow kind")) {
          throw new RpcError(BAD_REQUEST, msg);
        }
        throw internalError(err);
      }
    });

    this.registerVerb("workflow.list", (ctx: FullDaemonCtx) => {
      return {
        workflows: ctx.store.workflows().map(workflowRowToJson),
      };
    });

    this.registerVerb("workflow.get", (ctx: FullDaemonCtx, req: RpcRequest) => {
      const id = strArg(req.args, "id");
      const row = ctx.store.workflow(id);
      if (!row) {
        throw new RpcError("not_found", `workflow '${id}' not found`);
      }
      const snap = ctx.store.journal().loadLatestSnapshot(id);
      return {
        ...workflowRowToJson(row),
        snapshot: snap ? (JSON.parse(snap.state_json) as JsonValue) : null,
      };
    });
  }

  /**
   * Starts the daemon and resolves once `daemon.stop` (or `SIGINT`/`SIGTERM`)
   * triggers a clean shutdown.
   */
  async serve(onReady?: (socket: string) => void): Promise<void> {
    fs.mkdirSync(this._runsDir, { recursive: true });
    const lockPath = path.join(this._runsDir, WORKSPACE_LOCK_FILE);
    const lock: FileLockHandle | null = this._lockProvider.tryLockExclusive(lockPath);
    if (!lock) {
      throw new Error(`another daemon already holds ${lockPath}`);
    }
    if (await isSocketListening(this._socket)) {
      lock.release();
      throw new Error(`another daemon is already listening on ${this._socket}`);
    }

    const store = Store.open(path.join(this._runsDir, DB_FILE));
    const supervisor = new Supervisor(store, this.kinds);
    for (const hook of this.liveHooks) {
      supervisor.onLive(hook);
    }

    const abort = new AbortController();
    const watches: WatchHandle[] = [];
    const seenAgentWatches = new Set<string>();
    const seenReportWatches = new Set<string>();

    let server: net.Server | null = null;
    let shutdownRequested = false;
    let resolveServe!: () => void;
    const serveDone = new Promise<void>((r) => {
      resolveServe = r;
    });

    const requestShutdown = (): void => {
      if (shutdownRequested) return;
      shutdownRequested = true;
      abort.abort();
      if (server) {
        server.close(() => {
          resolveServe();
        });
      } else {
        resolveServe();
      }
    };
    this._shutdownFn = requestShutdown;

    const spawnAgentWatch = (workflow: string, agent: string): void => {
      const key = `${workflow}\0${agent}`;
      if (seenAgentWatches.has(key)) return;
      seenAgentWatches.add(key);
      store.rememberAgentWatch(workflow, agent, Date.now());
      watches.push(watchAgent(this._herdr, agent, workflow, supervisor, abort.signal));
    };

    const spawnReportWatch = (workflow: string, filePath: string): void => {
      const key = `${workflow}\0${filePath}`;
      if (seenReportWatches.has(key)) return;
      seenReportWatches.add(key);
      store.rememberReportWatch(workflow, filePath, Date.now());
      watches.push(watchReport(filePath, workflow, supervisor, abort.signal));
    };
    this._watchReportFn = spawnReportWatch;
    while (this._pendingReportWatches.length > 0) {
      const [wf, fp] = this._pendingReportWatches.shift()!;
      spawnReportWatch(wf, fp);
    }

    const ctx: FullDaemonCtx = {
      runsDir: this._runsDir,
      socket: this._socket,
      db: store.db,
      store,
      supervisor,
      herdr: this._herdr,
      requestShutdown,
      watchAgent: spawnAgentWatch,
      watchReport: spawnReportWatch,
    };

    try {
      // Recover unfinished workflows and their remembered watchers.
      await supervisor.recover();
      for (const [wf, agent] of store.agentWatches()) {
        if (supervisor.isRunning(wf)) {
          spawnAgentWatch(wf, agent);
        }
      }
      for (const [wf, filePath] of store.reportWatches()) {
        if (supervisor.isRunning(wf)) {
          spawnReportWatch(wf, filePath);
        }
      }

      // Abort cleanly if shutdown arrived during recovery before binding the socket.
      if (shutdownRequested) {
        return;
      }

      // Remove stale socket file before binding (lock is already held).
      try {
        fs.unlinkSync(this._socket);
      } catch {
        // ignore ENOENT
      }

      server = net.createServer((conn) => {
        void this.handleConnection(conn, ctx);
      });

      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(this._socket, () => {
          server!.off("error", reject);
          try {
            fs.chmodSync(this._socket, 0o600);
          } catch {
            // ignore on platforms that don't support chmod on sockets
          }
          resolve();
        });
      });

      if (!this.opts.disableBackgroundLoops) {
        watches.push(stateSweeper(ctx, abort.signal, this.opts.watchDeps));
        watches.push(spawnScheduleRunner(this._runsDir, abort.signal, this.opts.scheduleJobsFactory));
        const svcLoop = spawnServiceLoop(this._serviceEnabled, ctx, abort.signal);
        if (svcLoop) watches.push(svcLoop);
      }

      onReady?.(this._socket);

      await serveDone;
    } finally {
      this._shutdownFn = null;
      abort.abort();
      if (server && server.listening) {
        await new Promise<void>((resolve) => {
          server!.close(() => resolve());
        });
      }
      await Promise.allSettled(watches.map((w) => w.done));
      await supervisor.shutdown();
      try {
        fs.unlinkSync(this._socket);
      } catch {
        // ignore
      }
      store.close();
      lock.release();
    }
  }

  private async handleConnection(conn: net.Socket, ctx: FullDaemonCtx): Promise<void> {
    conn.pause();
    conn.setEncoding("utf8");
    let buffer = "";

    const peer = await this.authenticatePeer(conn);
    if (peer.kind === "error") {
      if (!conn.destroyed) {
        // Drain incoming bytes without buffering so the peer can finish writing
        // and read the refusal response without EPIPE, while bounding socket lifetime.
        conn.on("data", () => {});
        conn.resume();
        const timer = setTimeout(() => {
          if (!conn.destroyed) conn.destroy();
        }, 500);
        timer.unref();
        conn.once("end", () => {
          clearTimeout(timer);
          if (!conn.destroyed) conn.destroy();
        });
        conn.once("close", () => clearTimeout(timer));
        conn.end(`${JSON.stringify(errResponse(peer.err))}\n`);
      }
      return;
    }

    await new Promise<void>((resolve) => {
      let aborted = false;
      const processLine = async (line: string): Promise<void> => {
        if (aborted) return;
        const trimmed = line.trim();
        if (!trimmed) return;
        let resp: RpcResponse;
        try {
          const req = parseRequestLine(trimmed);
          resp = await this.dispatch(ctx, req, peer);
        } catch (err) {
          if (err instanceof RpcError) {
            resp = errResponse(err);
          } else {
            resp = errResponse(
              new RpcError(BAD_REQUEST, err instanceof Error ? err.message : String(err)),
            );
          }
        }
        if (!conn.destroyed) {
          conn.write(`${JSON.stringify(resp)}\n`);
        }
      };

      let chain = Promise.resolve();
      conn.on("data", (chunk: string) => {
        if (aborted) return;
        buffer += chunk;
        if (Buffer.byteLength(buffer, "utf8") > MAX_REQUEST_BYTES) {
          aborted = true;
          buffer = "";
          if (!conn.destroyed) {
            conn.end(
              `${JSON.stringify(errResponse(new RpcError(BAD_REQUEST, "request exceeds maximum allowed size")))}\n`,
            );
            conn.destroy();
          }
          resolve();
          return;
        }
        let idx: number;
        while ((idx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          chain = chain.then(() => processLine(line));
        }
      });

      conn.on("end", () => {
        if (aborted) return;
        if (buffer.trim().length > 0) {
          const rest = buffer;
          buffer = "";
          chain = chain.then(() => processLine(rest));
        }
        void chain.finally(() => {
          conn.end();
          resolve();
        });
      });

      conn.on("error", () => {
        resolve();
      });

      conn.resume();
    });
  }

  private async authenticatePeer(
    conn: net.Socket,
  ): Promise<
    | { kind: "open" }
    | { kind: "identified"; caller: string; pane: string | null; pid: number }
    | { kind: "error"; err: RpcError }
  > {
    if (!this._peerResolver) {
      return { kind: "open" };
    }
    try {
      const fd = getSocketFd(conn);
      if (fd === null) {
        throw new RpcError(UNMAPPED_PEER, "cannot read socket file descriptor for peer credentials");
      }
      const cred = this._peerCredProvider.getPeerCred(fd);
      const { caller, pane } = await this._peerResolver.resolvePane(cred);
      return { kind: "identified", caller, pane, pid: cred.pid };
    } catch (err) {
      if (err instanceof RpcError) {
        return { kind: "error", err };
      }
      return {
        kind: "error",
        err: new RpcError(
          UNMAPPED_PEER,
          err instanceof Error ? err.message : String(err),
        ),
      };
    }
  }

  private async dispatch(
    ctx: FullDaemonCtx,
    req: RpcRequest,
    peer:
      | { kind: "open" }
      | { kind: "identified"; caller: string; pane: string | null; pid: number }
      | { kind: "error"; err: RpcError },
  ): Promise<RpcResponse> {
    // Strip any client-supplied caller_pane claim before the gate runs.
    const verifiedReq: RpcRequest = {
      ...req,
      caller: req.caller,
      caller_pane: null,
    };

    if (peer.kind === "error") {
      return errResponse(peer.err);
    }

    if (peer.kind === "identified") {
      verifiedReq.caller = peer.caller;
      verifiedReq.caller_pane = peer.pane;
      // The socket peer's pid, so the CoS verbs can read its ancestry from the kernel.
      (verifiedReq as { caller_pid?: number }).caller_pid = peer.pid;
      verifiedReq.caller_principal = peer.caller === PRINCIPAL;
      if (peer.caller === PRINCIPAL && !PRINCIPAL_READ_VERBS.has(verifiedReq.verb)) {
        return errResponse(agentOnlyRefusal(verifiedReq.verb));
      }
    }

    const handler = this.verbs.get(verifiedReq.verb);
    if (!handler) {
      return errResponse(new RpcError(UNKNOWN_VERB, `unknown verb '${verifiedReq.verb}'`));
    }
    try {
      const value = await handler(ctx, verifiedReq);
      return okResponse(value);
    } catch (err) {
      if (err instanceof RpcError) {
        return errResponse(err);
      }
      return errResponse(new RpcError("internal", err instanceof Error ? err.message : String(err)));
    }
  }
}

/** Pings a running daemon on `runsDir`; returns true if it responds. */
export async function pingDaemon(runsDir: string, timeoutMs = PING_TIMEOUT_MS): Promise<boolean> {
  const socket = socketPath(runsDir);
  try {
    const resp = await call(socket, createRequest("daemon.ping", null), { timeoutMs });
    responseIntoResult(resp);
    return true;
  } catch {
    return false;
  }
}

/** CLI handler for `quaqua daemon [install [--dry-run] | start | stop | status]`. */
export async function daemonCmd(
  runsDir: string,
  args: readonly string[],
  factory?: () => Daemon,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const sub = args[0];
  if (!sub) {
    const d = factory ? factory() : Daemon.new(runsDir);
    d.enableService();
    const onSignal = () => {
      d.requestShutdown();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      await d.serve();
      return { stdout: "", stderr: "", exitCode: 0 };
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  if (sub === "install") {
    try {
      const out = await installService(runsDir, args);
      return { stdout: out, stderr: "", exitCode: 0 };
    } catch (err) {
      return {
        stdout: "",
        stderr: `${err instanceof Error ? err.message : String(err)}\n`,
        exitCode: 1,
      };
    }
  }

  if (sub === "stop") {
    try {
      const resp = await call(socketPath(runsDir), createRequest("daemon.stop", null));
      responseIntoResult(resp);
      return { stdout: "stopped\n", stderr: "", exitCode: 0 };
    } catch (err) {
      return {
        stdout: "",
        stderr: `${err instanceof Error ? err.message : String(err)}\n`,
        exitCode: 1,
      };
    }
  }

  if (sub === "status") {
    const up = await pingDaemon(runsDir);
    return {
      stdout: up ? "running\n" : "stopped\n",
      stderr: "",
      exitCode: up ? 0 : 1,
    };
  }

  if (sub === "start") {
    try {
      const svc = Service.forProcess(runsDir);
      const runner = new ProcessServiceRunner();
      if (!svc.installed(runner)) {
        return {
          stdout: "",
          stderr: "daemon service is not installed; run `quaqua daemon install` first\n",
          exitCode: 1,
        };
      }
      svc.start(runner);
      return { stdout: `started ${svc.names().unit}\n`, stderr: "", exitCode: 0 };
    } catch (err) {
      return {
        stdout: "",
        stderr: `${err instanceof Error ? err.message : String(err)}\n`,
        exitCode: 1,
      };
    }
  }

  return {
    stdout: "",
    stderr: `unknown daemon subcommand '${sub}' (expected install, start, stop, status)\n`,
    exitCode: 2,
  };
}

/** CLI module installer for the daemon command. */
export const INSTALL: Install = (registry: Registry): void => {
  registry.register({
    name: "daemon",
    help: "daemon [install [--dry-run] | start | stop | status]: run or manage the workspace daemon",
    run: async (env, args) => {
      const res = await daemonCmd(env.runsDir, args);
      if (res.exitCode !== 0) {
        throw new CliError(
          res.exitCode === 2 ? EXIT_USAGE : res.exitCode,
          res.stderr.trim() || `daemon exited ${res.exitCode}`,
        );
      }
      return res.stdout.trimEnd();
    },
  });
};
