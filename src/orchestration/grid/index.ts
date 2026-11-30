import { CliError, rpcCall, type CliEnv, type CommandRun, type Install } from "../../cli/index.js";
import type { DaemonHost } from "../../core/contracts/index.js";
import { RpcError, type JsonValue } from "../../core/rpc/index.js";
import { arrangeFiltered } from "./arrange.js";
import { HerdrPanes } from "./herdr.js";
import { reconcile, scopeFromRunsDir } from "./layout.js";
import { takeGridLock } from "./lock.js";

export * from "./arrange.js";
export * from "./herdr.js";
export * from "./layout.js";
export * from "./lock.js";

const gridUsage = () => new CliError(1, "usage: grid reconcile [--only <names>] [--tab <label>] | grid acquire <repo>");

export function reconcileArgs(args: readonly string[]): { only: string[]; tab: string | null } {
  const only: string[] = [];
  let tab: string | null = null;
  for (let index = 0; index < args.length; index++) {
    const raw = args[index]!;
    const separator = raw.indexOf("=");
    const flag = separator === -1 ? raw : raw.slice(0, separator);
    if (flag !== "--only" && flag !== "--tab") throw gridUsage();
    const value = separator === -1 ? args[++index] : raw.slice(separator + 1);
    if (value === undefined) throw gridUsage();
    if (flag === "--only") only.push(...value.split(",").map((n) => n.trim()).filter(Boolean));
    else {
      if (!value) throw new CliError(1, "--tab requires a non-empty label");
      tab = value;
    }
  }
  return { only, tab };
}

export async function gridCommand(env: CliEnv, [verb, ...args]: readonly string[], call = rpcCall): Promise<string> {
  if (verb === "reconcile") return JSON.stringify(await call(env, "grid.reconcile_scoped", reconcileArgs(args)));
  if (verb === "acquire" && args[0] !== undefined) {
    return JSON.stringify(await call(env, "grid.acquire", { repo: args[0] }));
  }
  throw gridUsage();
}

export function leadCommand(spawn?: CommandRun, call = rpcCall): CommandRun {
  return async (env, [verb, ...args]) => {
    if (verb === "cleanup" && args[0] !== undefined) {
      return JSON.stringify(await call(env, "lead.cleanup", { project: args[0] }));
    }
    if (verb === "spawn" && spawn) return spawn(env, args);
    throw new CliError(1, "usage: lead spawn <slug> [--task <kickoff>] | lead cleanup <project>");
  };
}

const record = (value: JsonValue | undefined) => value && typeof value === "object" && !Array.isArray(value) ? value : {};

export function register(daemon: Pick<DaemonHost, "registerVerb">): void {
  daemon.registerVerb("grid.reconcile_scoped", async (ctx, req) => {
    const arg = record(req.args);
    const filter = {
      only: Array.isArray(arg.only) ? arg.only.filter((name) => typeof name === "string") : [],
      tab: typeof arg.tab === "string" ? arg.tab : undefined,
    };
    try {
      const lock = await takeGridLock(ctx.runsDir);
      try {
        const scope = scopeFromRunsDir(ctx.runsDir);
        const ops = new HerdrPanes(ctx.herdr);
        const closed = await reconcile(ops, ctx.db, scope, filter);
        const arranged = await arrangeFiltered(ops, ctx.db, scope, filter);
        return {
          closed: closed.length, panes: closed.map((op) => op.id), moved: arranged.moved.map(([, id]) => id),
          deferred: arranged.deferred, unplaced: arranged.unplaced,
        };
      } finally {
        lock.release();
      }
    } catch (err) {
      throw new RpcError("refused", err instanceof Error ? err.message : String(err));
    }
  });
}

export function installGrid(spawn?: CommandRun): Install {
  return (registry, daemon) => {
    registry.register({ name: "grid", help: "reconcile [--only <names>] [--tab <tab>] | acquire <repo>", run: gridCommand });
    registry.register({ name: "lead", help: "spawn <slug> [--task <kickoff>] | cleanup <project>", run: leadCommand(spawn) });
    if (daemon) register(daemon);
  };
}

export const INSTALL = installGrid();
