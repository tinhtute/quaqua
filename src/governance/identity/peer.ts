import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import type net from "node:net";
import path from "node:path";
import {
  AGENT_ONLY,
  FOREIGN_UID,
  PRINCIPAL,
  UNMAPPED_PEER,
  type PeerCred,
  type PeerCredProvider,
  type PeerResolver,
} from "../../core/contracts/index.js";
import { openDb } from "../../core/db/index.js";
import { DB_FILE, defaultRunsDir } from "../../core/db/path.js";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import type { HerdrClient, Reply } from "../../orchestration/herdr/index.js";
import { RpcError } from "../../core/rpc/index.js";
import { procFacts, rowBinding, verifyReload, type CosBinding, type ProcFacts } from "./bind.js";

export {
  linuxProc, procFacts, registerProcFacts, isHarness, whichExecutable, verifyReload,
  type Child, type CosBinding, type ProcFacts,
} from "./bind.js";

export {
  AGENT_ONLY,
  FOREIGN_UID,
  PRINCIPAL,
  UNMAPPED_PEER,
  type PeerCred,
  type PeerCredProvider,
  type PeerResolver,
};

/** Longest ancestry walked from the peer pid. */
const MAX_DEPTH = 64;

/** The pane a `pane get` reply describes. */
export interface CosIdentity {
  agentSession: string;
  paneId: string;
}

/**
 * The CoS the daemon bound, as `up` reads it: the pane, and the agent session as a
 * resume hint only (a harness that reports none leaves it empty). Nothing takes
 * this for proof; the kernel check in `resolvePane` is what names the CoS.
 */
export function loadCosIdentity(runsDir: string): CosIdentity | null {
  let db;
  try {
    db = openDb(path.join(runsDir, DB_FILE));
    const binding = rowBinding(db);
    return binding === null ? null : { agentSession: binding.session, paneId: binding.paneId };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** A pane's live `agent_session`, as `pane get` reports it, from a parsed reply. */
export function paneAgentSession(obj: Record<string, unknown>): string | null {
  const result = obj.result as Record<string, unknown> | undefined;
  const pane = result?.pane as Record<string, unknown> | undefined;
  const s = pane?.agent_session;
  if (typeof s === "string" && s.length > 0) return s;
  if (s && typeof s === "object" && !Array.isArray(s)) {
    const inner = (s as Record<string, unknown>).value;
    if (typeof inner === "string" && inner.length > 0) return inner;
  }
  return null;
}

function verbHome(verb: string): string {
  if (verb === "stop" || verb.startsWith("config")) {
    return "the CoS pane";
  }
  return "an agent's pane (the CoS pane for `stop` and `config`)";
}

/**
 * The refusal every farm-changing verb answers when the gate named the caller
 * the read-only Principal.
 */
export function agentOnlyRefusal(verb: string, peer?: number | null): RpcError {
  const who = peer != null ? `caller pid ${peer} speaks` : "the caller speaks";
  return new RpcError(
    AGENT_ONLY,
    `'${verb}' changes the farm, so it must be run from ${verbHome(verb)}: ${who} as the ` +
      `read-only Principal '${PRINCIPAL}' — it is in no herdr pane, in one that hosts ` +
      `no known agent, or in one herdr could not describe`,
  );
}

/** The daemon's own effective uid. */
export function ownUid(): number {
  return typeof process.geteuid === "function" ? process.geteuid() : 0;
}

/** Extract the raw OS socket fd from a Node.js net.Socket when available. */
export function getSocketFd(socket: net.Socket): number | null {
  const handle = (socket as unknown as { _handle?: { fd?: unknown } })._handle;
  return typeof handle?.fd === "number" && handle.fd >= 0 ? handle.fd : null;
}

/** Test / custom provider returning a fixed or computed PeerCred. */
export class StaticPeerCredProvider implements PeerCredProvider {
  private readonly fn: (fd: number) => PeerCred;

  constructor(credOrFn: PeerCred | ((fd: number) => PeerCred)) {
    this.fn = typeof credOrFn === "function" ? credOrFn : () => credOrFn;
  }

  getPeerCred(fd: number): PeerCred {
    return this.fn(fd);
  }
}

export type OsPeerCredReader = (fd: number) => PeerCred;
let registeredOsReader: OsPeerCredReader | null = null;

/**
 * Replaces the in-process reader below, for a native addon or a test seam.
 * Passing `null` restores the built-in `bun:ffi` reader.
 */
export function registerOsPeerCredReader(reader: OsPeerCredReader | null): void {
  registeredOsReader = reader;
}

/** `getsockopt(2)` levels and names that name the connected peer. */
const SOL_SOCKET = 1;
const SO_PEERCRED = 17;
const SOL_LOCAL = 0;
const LOCAL_PEERPID = 2;
/** `struct ucred` on Linux: `pid_t pid`, `uid_t uid`, `gid_t gid`. */
const UCRED_BYTES = 12;

/** The subset of `bun:ffi` this file calls, loaded on demand. */
type BunFfi = typeof import("bun:ffi");

type CFunction = (...args: number[]) => number;
interface Libc {
  symbols: { getsockopt: CFunction; getpeereid?: CFunction };
}

let ffiCache: { mod: BunFfi | null } | null = null;
let libcCache: Libc | null = null;

function ffiModule(): BunFfi {
  if (ffiCache === null) {
    try {
      // `require` keeps the module loadable under a runtime without `bun:ffi`:
      // only reading a socket peer needs it, and that path says why it failed.
      const req = createRequire(import.meta.url);
      ffiCache = { mod: req("bun:ffi") as BunFfi };
    } catch {
      ffiCache = { mod: null };
    }
  }
  if (ffiCache.mod === null) {
    throw new Error("bun:ffi is unavailable, so the socket peer cannot be read from the kernel");
  }
  return ffiCache.mod;
}

function libc(): Libc {
  if (libcCache !== null) return libcCache;
  const { dlopen, FFIType } = ffiModule();
  const sockopt = { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 };
  if (process.platform === "linux") {
    libcCache = dlopen("libc.so.6", { getsockopt: sockopt }) as unknown as Libc;
  } else if (process.platform === "darwin") {
    libcCache = dlopen("libSystem.B.dylib", {
      getsockopt: sockopt,
      getpeereid: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    }) as unknown as Libc;
  } else {
    throw new Error(`no socket peer credential reader for platform '${process.platform}'`);
  }
  return libcCache;
}

/** One `getsockopt` call into a fresh `bytes`-sized out-parameter. */
function sockopt(fd: number, level: number, name: number, bytes: number): ArrayBuffer {
  const { ptr } = ffiModule();
  const value = new ArrayBuffer(bytes);
  const len = new DataView(new ArrayBuffer(4));
  len.setUint32(0, bytes, true);
  const rc = libc().symbols.getsockopt(fd, level, name, ptr(value), ptr(len.buffer));
  if (rc !== 0 || len.getUint32(0, true) !== bytes) {
    throw new Error(`getsockopt(${level}, ${name}) failed on fd ${fd}`);
  }
  return value;
}

/**
 * The connected peer's `pid`, `uid` and `gid`, read from the kernel on `fd`:
 * `SO_PEERCRED` on Linux, `LOCAL_PEERPID` plus `getpeereid` on macOS. Both
 * describe the process on the other end, so a caller can neither claim another
 * identity nor move after connecting.
 */
export function readOsPeerCred(fd: number): PeerCred & { gid: number } {
  if (!Number.isInteger(fd) || fd < 0) throw new Error(`not a socket file descriptor: ${fd}`);
  if (process.platform === "linux") {
    const ucred = new DataView(sockopt(fd, SOL_SOCKET, SO_PEERCRED, UCRED_BYTES));
    const pid = ucred.getInt32(0, true);
    const uid = ucred.getUint32(4, true);
    const gid = ucred.getUint32(8, true);
    if (pid <= 0) throw new Error(`SO_PEERCRED named no peer pid on fd ${fd}`);
    return { pid, uid, gid };
  }
  const pid = new DataView(sockopt(fd, SOL_LOCAL, LOCAL_PEERPID, 4)).getInt32(0, true);
  const getpeereid = libc().symbols.getpeereid;
  if (!getpeereid) throw new Error("libSystem exports no getpeereid");
  const { ptr } = ffiModule();
  const uidOut = new ArrayBuffer(4);
  const gidOut = new ArrayBuffer(4);
  if (getpeereid(fd, ptr(uidOut), ptr(gidOut)) !== 0) throw new Error(`getpeereid failed on fd ${fd}`);
  if (pid <= 0) throw new Error(`LOCAL_PEERPID named no peer pid on fd ${fd}`);
  return {
    pid,
    uid: new DataView(uidOut).getUint32(0, true),
    gid: new DataView(gidOut).getUint32(0, true),
  };
}

/**
 * Production PeerCredProvider: the kernel's view of the peer over `fd`
 * (`SO_PEERCRED` on Linux, `LOCAL_PEERPID` + `getpeereid` on macOS), read
 * in-process through `bun:ffi`. A reader registered with
 * `registerOsPeerCredReader` takes its place.
 */
export class OsPeerCredProvider implements PeerCredProvider {
  getPeerCred(fd: number): PeerCred {
    if (registeredOsReader) {
      return registeredOsReader(fd);
    }
    return readOsPeerCred(fd);
  }
}

/** The parent of `pid`, or `null` when it is gone or is pid 1's parent. */
export function parentPid(pid: number): number | null {
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      // `pid (comm) S ppid ...`: comm may hold spaces and parens, so cut at the last ')'.
      const idx = stat.lastIndexOf(")");
      if (idx === -1) return null;
      const parts = stat.slice(idx + 1).trim().split(/\s+/);
      const ppid = Number.parseInt(parts[1] ?? "", 10);
      return Number.isFinite(ppid) && ppid > 0 ? ppid : null;
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const ppid = Number.parseInt(out.trim(), 10);
      return Number.isFinite(ppid) && ppid > 0 ? ppid : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** `pid` and its ancestors, nearest first. */
export function ancestry(
  pid: number,
  getParent: (p: number) => number | null = parentPid,
): number[] {
  const chain: number[] = [pid];
  while (chain.length < MAX_DEPTH) {
    const last = chain[chain.length - 1] ?? pid;
    const p = getParent(last);
    if (p !== null && p > 1 && !chain.includes(p)) {
      chain.push(p);
    } else {
      break;
    }
  }
  return chain;
}

function refuse(why: string): RpcError {
  return new RpcError(UNMAPPED_PEER, `caller not identified: ${why}`);
}

function parseReplyJson(reply: Reply, what: string): Record<string, unknown> {
  if (!reply.ok) {
    throw refuse(`herdr ${what}: ${reply.body.trim()}`);
  }
  try {
    const parsed = JSON.parse(reply.body) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new Error("expected JSON object");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw refuse(`herdr ${what}: ${msg}`);
  }
}

/** Every open `agent` row for `pane`, newest first. */
export function agentRowsOn(db: DatabaseSync, pane: string): Array<{ name: string; role: string }> {
  return db
    .prepare("SELECT name, role FROM agent WHERE pane_id = ? AND ended_ms IS NULL ORDER BY id DESC")
    .all(pane) as Array<{ name: string; role: string }>;
}

/** The open, non-CoS agent the engine placed in `pane`, or `null`. */
export function openAgentOn(db: DatabaseSync, pane: string): { name: string; role: string } | null {
  return agentRowsOn(db, pane).find((row) => row.role !== "cos") ?? null;
}

/**
 * Resolves a peer through herdr: pane process info for the pid, then the process
 * the daemon bound as the CoS, then the agent the engine's own `agent` row
 * places in the pane. Resolving writes nothing.
 */
export class HerdrPeers implements PeerResolver {
  private readonly herdr: HerdrClient;
  private readonly cosRuns: string | null;
  private readonly getParent: (pid: number) => number | null;
  private readonly expectedUid: number;
  private readonly proc: ProcFacts;

  constructor(
    herdr: HerdrClient,
    cosRuns: string | null = defaultRunsDir(),
    getParent: (pid: number) => number | null = parentPid,
    expectedUid: number = ownUid(),
    proc: ProcFacts = procFacts(),
  ) {
    this.herdr = herdr;
    this.cosRuns = cosRuns;
    this.getParent = getParent;
    this.expectedUid = expectedUid;
    this.proc = proc;
  }

  /** The workspace root the binding must run in: the parent of `runsDir`. */
  private root(): string {
    const dir = this.cosRuns === null ? "" : path.dirname(this.cosRuns);
    try {
      return fs.realpathSync(dir);
    } catch {
      return dir;
    }
  }

  /** The open `cos` row's binding, read fresh from the engine's database. */
  private runsBinding(): CosBinding | null {
    if (this.cosRuns === null) return null;
    const db = this.openRuns();
    try {
      return rowBinding(db);
    } catch {
      return null;
    } finally {
      db.close();
    }
  }

  /** The engine's database: the `agent` rows that name a Lead or a worker. */
  private openRuns(): DatabaseSync {
    if (!this.cosRuns) {
      throw refuse("no runs directory, so the engine's agent rows cannot be read");
    }
    try {
      return openDb(path.join(this.cosRuns, DB_FILE));
    } catch (err) {
      throw refuse(`agent rows: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Agent identity only: a process in no agent must never be taken for an agent,
   * so the Principal is refused here even though `resolvePane` names it.
   */
  async resolve(cred: PeerCred): Promise<string> {
    const { caller, pane } = await this.resolvePane(cred);
    if (pane !== null && caller !== PRINCIPAL) {
      return caller;
    }
    const where = pane === null ? "no herdr pane" : `pane ${pane}, which the engine did not place an agent in`;
    throw refuse(`pid ${cred.pid} reaches ${where}: run it from an agent's pane`);
  }

  async resolvePane(cred: PeerCred): Promise<{ caller: string; pane: string | null }> {
    if (cred.uid !== this.expectedUid) {
      throw new RpcError(
        FOREIGN_UID,
        `caller uid ${cred.uid} does not match daemon uid ${this.expectedUid}`,
      );
    }
    // The ancestry comes from the kernel view in force, so the daemon and a test
    // read the same facts through the same production seam.
    const chain = ancestry(cred.pid, (p) => this.proc.parent(p) ?? this.getParent(p));

    let paneListReply: Reply;
    try {
      paneListReply = await this.herdr.paneList();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw refuse(`herdr pane list: ${msg}`);
    }
    const panesObj = parseReplyJson(paneListReply, "pane list");
    const resultObj = panesObj.result as Record<string, unknown> | undefined;
    const panes = Array.isArray(resultObj?.panes) ? resultObj.panes : null;
    if (!panes) {
      throw refuse("herdr pane list has no panes");
    }

    const owned: Array<{ id: string; pids: number[]; shell: number | null }> = [];
    for (const raw of panes) {
      if (!raw || typeof raw !== "object") continue;
      const p = raw as Record<string, unknown>;
      if (typeof p.pane_id !== "string") continue;
      const id = p.pane_id;

      let infoObj: Record<string, unknown>;
      try {
        const reply = await this.herdr.paneProcessInfo(id);
        infoObj = parseReplyJson(reply, "pane process-info");
      } catch {
        // A pane whose process info is unavailable cannot own the peer.
        continue;
      }

      const infoResult = infoObj.result as Record<string, unknown> | undefined;
      const procInfo = infoResult?.process_info as Record<string, unknown> | undefined;
      const shell = typeof procInfo?.shell_pid === "number" ? procInfo.shell_pid : null;
      const pids: number[] = [];
      if (shell !== null) {
        pids.push(shell);
      }
      if (Array.isArray(procInfo?.foreground_processes)) {
        for (const fg of procInfo.foreground_processes) {
          if (fg && typeof fg === "object" && typeof (fg as Record<string, unknown>).pid === "number") {
            pids.push((fg as Record<string, unknown>).pid as number);
          }
        }
      }

      owned.push({ id, pids, shell });
    }

    // The CoS is the caller whose kernel ancestry contains the bound harness pid,
    // in the pane whose shell started it. Kernel facts, not names: herdr's agent
    // name, its `display_agent`, a pane token and a reported session are display
    // only (`herdr agent rename`, `herdr pane report-metadata` and
    // `pane report-agent-session` take any value on any pane from any process).
    const binding = this.runsBinding();
    const reload = binding === null || !this.proc.supported
      ? { live: false, paneId: null }
      : verifyReload(binding, (shell) => owned.find((o) => o.shell === shell)?.id ?? null, this.root(), this.proc);
    if (binding !== null && reload.live && reload.paneId !== null) {
      const pane = owned.find((o) => o.id === reload.paneId);
      // The kernel proof: the bound pid is in this caller's ancestry, and so is
      // the pane's shell, which is what put that pid in that pane.
      if (chain.includes(binding.pid) && pane?.shell != null && chain.includes(pane.shell)) {
        // A pane the engine placed another agent in stays that agent: a binding
        // that names a worker's pane cannot promote the worker to the CoS.
        const db = this.openRuns();
        let holder: { name: string; role: string } | null = null;
        try {
          holder = openAgentOn(db, reload.paneId);
        } finally {
          db.close();
        }
        if (holder === null) return { caller: "cos", pane: reload.paneId };
        if (holder.name === "cos") {
          throw refuse(
            `pane ${reload.paneId} holds an open '${holder.role}' agent named 'cos'; only the CoS may carry that name`,
          );
        }
      }
    }

    // Nearest ancestor that a pane runs decides; which named agent that pane is
    // comes from the engine's own rows below.
    let matched: { id: string } | null = null;
    for (const a of chain) {
      const found = owned.find((o) => o.pids.includes(a));
      if (found) {
        matched = { id: found.id };
        break;
      }
    }

    if (!matched) {
      return { caller: PRINCIPAL, pane: null };
    }

    // Everything below reads state the engine wrote: the `agent` row the daemon
    // inserts when it places an agent in a pane.
    const db = this.openRuns();
    try {
      const rows = db
        .prepare("SELECT name, role FROM agent WHERE pane_id = ? AND ended_ms IS NULL ORDER BY id DESC")
        .all(matched.id) as Array<{ name: string; role: string }>;
      // A pane the engine placed a worker, a Lead or a supervisor in is that
      // agent, whatever the pane now calls itself; a closed row names nobody.
      const placed = rows.find((row) => row.role !== "cos");
      if (!placed) {
        // A pane the engine placed nobody in: the caller is the Principal, and
        // the pane is reported so the verbs can tell "in a pane" from "loose".
        return { caller: PRINCIPAL, pane: matched.id };
      }
      if (placed.name === "cos") {
        throw refuse(
          `pane ${matched.id} holds an open '${placed.role}' agent named 'cos'; only the CoS may carry that name`,
        );
      }
      return { caller: placed.name, pane: matched.id };
    } catch (err) {
      if (err instanceof RpcError) throw err;
      throw refuse(`agent rows: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      db.close();
    }
  }
}
