import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { z } from "zod";

export const SOCKET_FILE = "qq.sock";

/** Longest socket path used as is. sun_path holds 108 bytes on Linux and 104 on macOS. */
export const MAX_SOCKET_PATH = 100;

/** Refusal code for a verb the daemon has no handler for. */
export const UNKNOWN_VERB = "unknown_verb";

/** Refusal code for a request line that is not a request object. */
export const BAD_REQUEST = "bad_request";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface RpcRequest {
  verb: string;
  args?: JsonValue;
  caller?: string | null;
  /** Set only by the daemon, never read off the wire; used for placement, never as authority. */
  caller_pane?: string | null;
  /** Set only by the daemon peer gate, never read off the wire. */
  caller_principal?: boolean;
}

export interface RpcErrorData {
  code: string;
  message: string;
}

export class RpcError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "RpcError";
    this.code = code;
  }

  toJSON(): RpcErrorData {
    return { code: this.code, message: this.message.slice(this.code.length + 2) };
  }

  static fromData(data: RpcErrorData): RpcError {
    return new RpcError(data.code, data.message);
  }
}

export interface RpcResponse {
  ok: boolean;
  result: JsonValue;
  error?: RpcErrorData;
}

export function createRequest(verb: string, args: JsonValue = null): RpcRequest {
  return {
    verb,
    args,
    caller: null,
    caller_pane: null,
    caller_principal: false,
  };
}

export function okResponse(result: JsonValue = null): RpcResponse {
  return { ok: true, result };
}

export function errResponse(err: RpcError | RpcErrorData): RpcResponse {
  const data = err instanceof RpcError ? err.toJSON() : err;
  return { ok: false, result: null, error: data };
}

export function responseIntoResult(res: RpcResponse): JsonValue {
  if (res.ok) return res.result;
  if (res.error) throw RpcError.fromData(res.error);
  throw new RpcError("unknown", "failure without an error");
}

/**
 * Wire serialization for Request: strips daemon-internal fields (`caller_pane`, `caller_principal`).
 */
export function serializeRequest(req: RpcRequest): string {
  const wire: Record<string, unknown> = {
    verb: req.verb,
    args: req.args ?? null,
    caller: req.caller ?? null,
  };
  return JSON.stringify(wire) + "\n";
}

export const RpcErrorDataSchema = z.object({
  code: z.string(),
  message: z.string(),
});

export const RpcWireRequestSchema = z.object({
  verb: z.string(),
  args: z.unknown().optional(),
  caller: z.unknown().optional(),
});

export const RpcWireResponseSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: RpcErrorDataSchema.optional(),
});

/**
 * Parse a wire request line, always ignoring/stripping daemon-only fields.
 */
export function parseRequestLine(line: string): RpcRequest {
  const raw = JSON.parse(line);
  const parsed = RpcWireRequestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new RpcError(BAD_REQUEST, "request must be an object with a string 'verb'");
  }
  return {
    verb: parsed.data.verb,
    args: (parsed.data.args as JsonValue | undefined) ?? null,
    caller: typeof parsed.data.caller === "string" ? parsed.data.caller : null,
    caller_pane: null,
    caller_principal: false,
  };
}

/**
 * The socket for a runs dir: `<runs>/qq.sock`, or a short `/tmp/qq-<fnv1a64>.sock`
 * when that would exceed MAX_SOCKET_PATH. Uses FNV-1a 64-bit matching Rust identically.
 */
export function socketPath(runsDir: string): string {
  const direct = path.join(runsDir, SOCKET_FILE);
  if (Buffer.byteLength(direct) <= MAX_SOCKET_PATH) {
    return direct;
  }
  let canon = runsDir;
  try {
    canon = fs.realpathSync(runsDir);
  } catch {
    // keep as-is when path does not exist yet
  }
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const b of Buffer.from(canon, "utf8")) {
    h ^= BigInt(b);
    h = (h * prime) & mask;
  }
  return `/tmp/qq-${h.toString(16).padStart(16, "0")}.sock`;
}

export interface CallOptions {
  timeoutMs?: number;
}

/**
 * Client side: one request line, one response line, then close.
 *
 * The socket is built unconnected and every handler is attached before
 * `connect()` starts: when a caller connects to a runs dir with no daemon,
 * bun 1.3.x reports the failed unix connect as an uncaught exception instead of
 * an 'error' event if the listener arrives after the connect began, which left
 * the returned promise pending forever. Every failure path now settles it, and
 * one deadline bounds the connect and the response wait together.
 */
export function call(socket: string, req: RpcRequest, options: CallOptions = {}): Promise<RpcResponse> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  return new Promise((resolve, reject) => {
    const client = new net.Socket();
    client.setEncoding("utf8");
    let buf = "";
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (deadline !== undefined) clearTimeout(deadline);
      client.destroy();
      fn();
    };

    // Wall-clock bound on the whole call. Unref'd so a caller that gives up
    // cannot be kept alive by this timer alone.
    deadline = setTimeout(() => {
      const err = new Error("RPC call timed out") as NodeJS.ErrnoException;
      err.code = "ETIMEDOUT";
      finish(() => reject(err));
    }, timeoutMs);
    deadline.unref?.();

    client.on("connect", () => {
      client.write(serializeRequest(req));
    });

    client.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        finish(() => {
          try {
            const parsed = JSON.parse(line) as RpcResponse;
            resolve(parsed);
          } catch (e) {
            reject(e);
          }
        });
      }
    });

    client.on("end", () => {
      if (!settled) {
        const trimmed = buf.replace(/\r?\n$/, "");
        if (trimmed.length > 0) {
          finish(() => {
            try {
              resolve(JSON.parse(trimmed) as RpcResponse);
            } catch (e) {
              reject(e);
            }
          });
        } else {
          const err = new Error("daemon closed the socket") as NodeJS.ErrnoException;
          err.code = "ECONNRESET";
          finish(() => reject(err));
        }
      }
    });

    client.on("error", (err) => {
      finish(() => reject(err));
    });

    try {
      client.connect(socket);
    } catch (err) {
      finish(() => reject(err));
    }
  });
}
