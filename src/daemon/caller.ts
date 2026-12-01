import { UNMAPPED_PEER } from "../core/contracts/index.js";
import {
  call,
  createRequest,
  responseIntoResult,
  RpcError,
  socketPath,
  type RpcRequest,
} from "../core/rpc/index.js";
import type { VerbRegistry } from "./types.js";

export const CALLER_LOOKUP_VERB = "caller.lookup";

/** What the gate learns about the process that asked. */
export type Caller =
  | { kind: "cos" }
  | { kind: "other"; name: string }
  | { kind: "unknown" };

/**
 * The caller's name when the peer gate named it (it also sets `caller_pane`);
 * a claim the daemon did not verify is `null`.
 */
export function identified(req: RpcRequest): string | null {
  if (!req.caller_pane) return null;
  return req.caller ?? null;
}

/**
 * True only for the agent `cos`, named by the peer gate. The gate names a pane
 * `cos` only from the engine's own cos row and the CoS identity record, never
 * from a herdr agent name, a `display_agent` label or a pane token.
 */
export function isCos(req: RpcRequest): boolean {
  return identified(req) === "cos";
}

export function registerCallerVerb(d: VerbRegistry): void {
  d.registerVerb(CALLER_LOOKUP_VERB, (_ctx, req) => {
    const who = identified(req);
    if (!who) {
      throw new RpcError(
        UNMAPPED_PEER,
        "caller not identified: the daemon names no callers from the socket peer",
      );
    }
    return { caller: who, cos: who === "cos" };
  });
}

/** Asks the daemon of `runsDir`'s workspace who is calling. */
export async function lookupCaller(runsDir: string): Promise<Caller> {
  const socket = socketPath(runsDir);
  try {
    const resp = await call(socket, createRequest(CALLER_LOOKUP_VERB, null));
    const v = responseIntoResult(resp);
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      return { kind: "unknown" };
    }
    const obj = v as Record<string, unknown>;
    if (obj.cos === true) {
      return { kind: "cos" };
    }
    if (obj.cos === false && typeof obj.caller === "string") {
      return { kind: "other", name: obj.caller };
    }
    return { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
  }
}
