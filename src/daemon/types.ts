import type { DatabaseSync } from "../core/db/sqlite.js";
import type { DaemonCtx } from "../core/contracts/index.js";
import type { HerdrClient } from "../orchestration/herdr/index.js";
import { BAD_REQUEST, RpcError, type JsonValue, type RpcRequest } from "../core/rpc/index.js";
import type { Store } from "./store.js";
import type { Supervisor } from "./supervisor.js";

/** Concrete daemon context passed to built-in and registered verb handlers. */
export interface FullDaemonCtx extends DaemonCtx {
  readonly runsDir: string;
  readonly socket: string;
  readonly db: DatabaseSync;
  readonly store: Store;
  readonly supervisor: Supervisor;
  readonly herdr: HerdrClient;
  requestShutdown(): void;
  watchAgent(workflow: string, agent: string): void;
  watchReport(workflow: string, filePath: string): void;
}

export type FullVerbHandler = (
  ctx: FullDaemonCtx,
  req: RpcRequest,
) => Promise<JsonValue> | JsonValue;

export interface VerbRegistry {
  registerVerb(name: string, handler: FullVerbHandler): void;
}

export function strArg(args: JsonValue | undefined, key: string): string {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const v = (args as Record<string, unknown>)[key];
    if (typeof v === "string") return v;
  }
  throw new RpcError(BAD_REQUEST, `missing string argument '${key}'`);
}

export function internalError(err: unknown): RpcError {
  return new RpcError("internal", err instanceof Error ? err.message : String(err));
}
