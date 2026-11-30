import type { DatabaseSync } from "../db/sqlite.js";
import type { HerdrClient } from "../../orchestration/herdr/index.js";
import type { JsonValue, RpcRequest } from "../rpc/index.js";

/** Kernel peer credentials for a connected Unix domain socket. */
export interface PeerCred {
  pid: number;
  uid: number;
}

/**
 * OS-level peer credential reader (`SO_PEERCRED` on Linux, `LOCAL_PEERPID` + `getpeereid` on macOS).
 * Wrapped behind an interface so unit/integration tests can inject a mock provider
 * while production uses the OS helper (verified on real Linux/macOS machines).
 */
export interface PeerCredProvider {
  getPeerCred(fd: number): PeerCred;
}

/** Maps a socket peer credential to the agent caller identity (and optional pane id). */
export interface PeerResolver {
  resolve(cred: PeerCred): Promise<string>;
  resolvePane(cred: PeerCred): Promise<{ caller: string; pane: string | null }>;
}

/** Refusal codes shared between cli, daemon, and identity. */
export const UNMAPPED_PEER = "unmapped_peer";
export const PRINCIPAL = "owner";
export const AGENT_ONLY = "agent_only";
export const FOREIGN_UID = "foreign_uid";

/** Exclusive file lock contract (wraps flock or atomic lockfile). */
export interface FileLockHandle {
  release(): void;
}

export interface FileLockProvider {
  tryLockExclusive(lockPath: string): FileLockHandle | null;
}

/**
 * Minimal Daemon interface exposed to modules via the CLI `Install` seam.
 * Concrete implementation lives in `src/daemon/` (Wave 1 T2).
 */
export interface DaemonCtx {
  readonly runsDir: string;
  readonly socket: string;
  readonly db: DatabaseSync;
  readonly herdr: HerdrClient;
  requestShutdown(): void;
}

export type VerbHandler = (ctx: DaemonCtx, req: RpcRequest) => Promise<JsonValue> | JsonValue;

export interface DaemonHost {
  registerVerb(name: string, handler: VerbHandler): void;
  registerKind(kind: string, factory: unknown): void;
  enableService(): void;
  serve(): Promise<void>;
}
