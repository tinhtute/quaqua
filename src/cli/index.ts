import {
  AGENT_ONLY,
  FOREIGN_UID,
  UNMAPPED_PEER,
  type DaemonHost,
} from "../core/contracts/index.js";
import { defaultRunsDir } from "../core/db/path.js";
import {
  call,
  createRequest,
  responseIntoResult,
  RpcError,
  socketPath,
  type CallOptions,
  type JsonValue,
} from "../core/rpc/index.js";

export const VERSION = "4.0.0";

export interface CliEnv {
  runsDir: string;
}

/** Exit status for a usage error (sysexits EX_USAGE). */
export const EXIT_USAGE = 64;
/** Exit status when the daemon cannot be reached (sysexits EX_UNAVAILABLE). */
export const EXIT_UNREACHABLE = 69;
/** Exit status when the daemon refused the caller (sysexits EX_NOPERM). */
export const EXIT_REFUSED = 77;

export class CliError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "CliError";
    this.code = code;
  }
}

export type CommandRun = (env: CliEnv, args: readonly string[]) => Promise<string> | string;

export interface Command {
  name: string;
  help: string;
  run: CommandRun;
}

export class Registry {
  private readonly commands = new Map<string, Command>();

  register(cmd: Command): void {
    if (this.commands.has(cmd.name)) {
      throw new Error(`command '${cmd.name}' is already registered`);
    }
    this.commands.set(cmd.name, cmd);
  }

  usage(): string {
    let out = "usage: quaqua <command> [args]\n";
    const sorted = [...this.commands.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const c of sorted) {
      out += `  ${c.name.padEnd(8)} ${c.help}\n`;
    }
    return out;
  }

  async dispatch(env: CliEnv, args: readonly string[]): Promise<number> {
    const first = args[0];
    const cmd = first ? this.commands.get(first) : undefined;
    if (!cmd) {
      process.stderr.write(this.usage());
      return 2;
    }
    try {
      const out = await cmd.run(env, args.slice(1));
      if (out.length > 0) {
        console.log(out);
      }
      return 0;
    } catch (err) {
      if (err instanceof CliError) {
        console.error(`quaqua: ${err.message}`);
        return err.code;
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`quaqua: ${msg}`);
      return 1;
    }
  }
}

/** A module's seam: registers its CLI commands and its daemon verbs and workflow kinds. */
export type Install = (registry: Registry, daemon?: DaemonHost) => void;

/**
 * Every migrated module adds one line here in Wave 3 (T10).
 * Kept empty in Wave 0 so Wave 1–2 sessions can implement modules independently.
 */
export const MODULES: readonly Install[] = [];

export function callerClaim(): string | null {
  const v = process.env.QQ_AGENT;
  return v && v.length > 0 ? v : null;
}

export function rpcCall(
  env: CliEnv,
  verb: string,
  args: JsonValue = null,
  options: CallOptions = {},
): Promise<JsonValue> {
  return rpcCallAs(env, callerClaim(), verb, args, options);
}

/**
 * `options` bounds the wait for an answer; omitted, `call`'s own deadline holds, which
 * is right for every verb whose work finishes inside it. A verb that runs a harness
 * launch and the retry after it says so at the call, never here.
 */
export async function rpcCallAs(
  env: CliEnv,
  claim: string | null,
  verb: string,
  args: JsonValue = null,
  options: CallOptions = {},
): Promise<JsonValue> {
  const sock = socketPath(env.runsDir);
  const req = createRequest(verb, args);
  req.caller = claim;
  try {
    const resp = await call(sock, req, options);
    try {
      return responseIntoResult(resp);
    } catch (err) {
      if (err instanceof RpcError) {
        const refused =
          err.code === UNMAPPED_PEER || err.code === FOREIGN_UID || err.code === AGENT_ONLY;
        throw new CliError(refused ? EXIT_REFUSED : 1, err.message);
      }
      throw new CliError(1, String(err));
    }
  } catch (err) {
    if (err instanceof CliError) throw err;
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ECONNREFUSED") {
      throw new CliError(EXIT_UNREACHABLE, `daemon not running (socket ${sock})`);
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new CliError(1, `rpc failed: ${msg}`);
  }
}

function pretty(v: JsonValue): string {
  return JSON.stringify(v, null, 2);
}

function jsonArg(raw?: string): JsonValue {
  if (raw === undefined) return null;
  try {
    return JSON.parse(raw) as JsonValue;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CliError(2, `argument is not JSON: ${msg}`);
  }
}

export function coreCommands(): Command[] {
  return [
    {
      name: "ping",
      help: "check that the daemon answers",
      run: async (env) => pretty(await rpcCall(env, "ping", null)),
    },
    {
      name: "stop",
      help: "stop the daemon; workflows resume at the next start",
      run: async (env) => pretty(await rpcCall(env, "stop", null)),
    },
    {
      name: "signal",
      help: "signal <workflow> <name> [json-payload]",
      run: async (env, a) => {
        const wf = a[0];
        const name = a[1];
        if (!wf || !name) {
          throw new CliError(2, "usage: quaqua signal <workflow> <name> [json]");
        }
        const args: JsonValue = {
          workflow: wf,
          name,
          source: "cli",
          payload: jsonArg(a[2]),
        };
        return pretty(await rpcCall(env, "signal", args));
      },
    },
    {
      name: "call",
      help: "call <verb> [json-args]: send any daemon verb",
      run: async (env, a) => {
        const verb = a[0];
        if (!verb) {
          throw new CliError(2, "usage: quaqua call <verb> [json]");
        }
        return pretty(await rpcCall(env, verb, jsonArg(a[1])));
      },
    },
  ];
}

export function assemble(daemon?: DaemonHost): Registry {
  const registry = new Registry();
  for (const c of coreCommands()) {
    registry.register(c);
  }
  for (const install of MODULES) {
    install(registry, daemon);
  }
  return registry;
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  if (argv[0] === "--version" || argv[0] === "-V") {
    console.log(`quaqua ${VERSION}`);
    return 0;
  }
  const env: CliEnv = { runsDir: defaultRunsDir() };
  try {
    const registry = assemble();
    return await registry.dispatch(env, argv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`quaqua: ${msg}`);
    return 1;
  }
}
