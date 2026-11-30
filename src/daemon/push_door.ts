import fs from "node:fs";
import type { DatabaseSync } from "../core/db/sqlite.js";
import { outputWithin } from "../core/proc.js";
import {
  BAD_REQUEST,
  call,
  createRequest,
  responseIntoResult,
  RpcError,
  socketPath,
  type JsonValue,
  type RpcRequest,
} from "../core/rpc/index.js";
import { identified, isCos } from "./caller.js";
import type { Tier } from "./grant.js";
import { effectiveContextTierFromDb } from "./pr_merge.js";
import type { FullDaemonCtx, VerbRegistry } from "./types.js";

export const PUSH_COS_VERB = "push.cos";

export type RemoteDefault =
  | { kind: "unknown" }
  | { kind: "empty" }
  | { kind: "branches"; branches: string[] };

/** Injectable dependency seam for Wave 3 wiring to `src/authority/push` and `tier`. */
export interface PushDoorDeps {
  plainBranch(repo: string, branch: string): Promise<boolean> | boolean;
  configuredRemote(repo: string, remote: string): Promise<boolean> | boolean;
  protectedBranch(repo: string, remote: string, branch: string): Promise<boolean> | boolean;
  resolveRemote(
    repo: string,
    remote: string,
  ): Promise<{ urls: string[]; defaultBranch: RemoteDefault }> | { urls: string[]; defaultBranch: RemoteDefault };
  sameBranch(a: string, b: string): boolean;
  effectiveContextTier(runsDir: string, repoDir: string, cos: boolean): Tier;
  allowPushNonMain(cos: boolean, tier: Tier): boolean;
  pushChecked(repo: string, urls: readonly string[], branch: string): Promise<void>;
  recordRefusal(db: DatabaseSync, who: string, verb: string, target: string, why: string): void;
}

const GIT_LIMIT_MS = 30_000;

async function gitOk(repo: string, args: readonly string[]): Promise<string | null> {
  try {
    const out = await outputWithin("git", args, GIT_LIMIT_MS, { cwd: repo });
    if (out.code !== 0) return null;
    return out.stdout.toString("utf8").trim();
  } catch {
    return null;
  }
}

export const DEFAULT_PUSH_DOOR_DEPS: PushDoorDeps = {
  async plainBranch(repo, branch) {
    if (!branch || branch.startsWith("-") || branch.includes(":") || branch.includes("..")) {
      return false;
    }
    const res = await gitOk(repo, ["check-ref-format", "--branch", branch]);
    return res !== null;
  },
  async configuredRemote(repo, remote) {
    const out = await gitOk(repo, ["remote"]);
    if (out === null) return false;
    return out.split(/\r?\n/).includes(remote);
  },
  async protectedBranch(repo, remote, branch) {
    const low = branch.toLowerCase();
    if (low === "main" || low === "master") return true;
    const sym = await gitOk(repo, ["symbolic-ref", `refs/remotes/${remote}/HEAD`]);
    if (sym) {
      const def = sym.replace(`refs/remotes/${remote}/`, "");
      if (def.toLowerCase() === low) return true;
    }
    return false;
  },
  async resolveRemote(repo, remote) {
    const urlOut = await gitOk(repo, ["remote", "get-url", "--push", "--all", remote]);
    if (!urlOut) return { urls: [], defaultBranch: { kind: "unknown" } };
    const urls = urlOut
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (urls.length === 0) return { urls: [], defaultBranch: { kind: "unknown" } };
    const branches: string[] = [];
    for (const url of urls) {
      const ls = await gitOk(repo, ["ls-remote", "--symref", url, "HEAD"]);
      if (ls === null) return { urls, defaultBranch: { kind: "unknown" } };
      if (ls.trim().length === 0) return { urls, defaultBranch: { kind: "empty" } };
      const match = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(ls);
      if (!match?.[1]) return { urls, defaultBranch: { kind: "unknown" } };
      branches.push(match[1]);
    }
    return { urls, defaultBranch: { kind: "branches", branches } };
  },
  sameBranch(a, b) {
    return a.toLowerCase() === b.toLowerCase();
  },
  effectiveContextTier: effectiveContextTierFromDb,
  allowPushNonMain(cos, _tier) {
    return cos;
  },
  async pushChecked(repo, urls, branch) {
    const refspec = `refs/heads/${branch}:refs/heads/${branch}`;
    for (const url of urls) {
      const out = await outputWithin("git", ["push", "--", url, refspec], GIT_LIMIT_MS, {
        cwd: repo,
      });
      if (out.code !== 0) {
        throw new Error(out.stderr.toString("utf8").trim() || `git push failed (${out.code})`);
      }
    }
  },
  recordRefusal() {
    // Wave 3 wires authority::refuse
  },
};

function refused(
  ctx: FullDaemonCtx,
  req: RpcRequest,
  target: string,
  why: string,
  deps: PushDoorDeps,
): RpcError {
  const who = identified(req) ?? "unknown";
  try {
    ctx.store.withConn((db) => deps.recordRefusal(db, who, PUSH_COS_VERB, target, why));
  } catch {
    // best-effort
  }
  return new RpcError("refused", `${who} -> ${target}: ${why}`);
}

function requiredArg(req: RpcRequest, key: string): string {
  const argsObj =
    req.args && typeof req.args === "object" && !Array.isArray(req.args)
      ? (req.args as Record<string, unknown>)
      : {};
  const v = argsObj[key];
  if (typeof v === "string" && v.length > 0) return v;
  throw new RpcError(BAD_REQUEST, `missing argument '${key}'`);
}

export function registerPushDoorVerb(
  d: VerbRegistry,
  deps: PushDoorDeps = DEFAULT_PUSH_DOOR_DEPS,
): void {
  d.registerVerb(PUSH_COS_VERB, async (ctx: FullDaemonCtx, req: RpcRequest): Promise<JsonValue> => {
    if (!isCos(req)) {
      throw refused(ctx, req, PUSH_COS_VERB, "only the CoS pushes through this door", deps);
    }
    const rawRepo = requiredArg(req, "repo");
    const remote = requiredArg(req, "remote");
    const branch = requiredArg(req, "branch");

    let repoDir: string;
    try {
      repoDir = fs.realpathSync(rawRepo);
    } catch {
      throw refused(ctx, req, rawRepo, "repo is not a directory", deps);
    }

    const argsObj =
      req.args && typeof req.args === "object" && !Array.isArray(req.args)
        ? (req.args as Record<string, unknown>)
        : {};
    const forced = argsObj.force !== undefined && argsObj.force !== null && argsObj.force !== false;
    if (forced) {
      throw refused(ctx, req, branch, "force-push is never allowed", deps);
    }
    if (!(await deps.plainBranch(repoDir, branch))) {
      throw refused(ctx, req, branch, "branch must be a plain branch name", deps);
    }
    if (!(await deps.configuredRemote(repoDir, remote))) {
      throw refused(ctx, req, remote, "remote is not configured in the repo", deps);
    }
    if (await deps.protectedBranch(repoDir, remote, branch)) {
      throw refused(ctx, req, branch, "branch is the repo's main or default branch", deps);
    }

    const { urls, defaultBranch } = await deps.resolveRemote(repoDir, remote);
    if (defaultBranch.kind === "unknown" || defaultBranch.kind === "empty") {
      throw refused(ctx, req, remote, "cannot prove the remote's default branch", deps);
    }
    if (defaultBranch.branches.some((dBranch) => deps.sameBranch(dBranch, branch))) {
      throw refused(ctx, req, branch, "branch is the repo's main or default branch", deps);
    }

    const base = deps.effectiveContextTier(ctx.runsDir, repoDir, true);
    if (!deps.allowPushNonMain(true, base)) {
      const cap = base.charAt(0).toUpperCase() + base.slice(1);
      throw refused(ctx, req, branch, `tier ${cap} does not allow the CoS to push alone`, deps);
    }

    try {
      await deps.pushChecked(repoDir, urls, branch);
    } catch (err) {
      throw new RpcError("push_failed", err instanceof Error ? err.message : String(err));
    }
    return { pushed: true, remote, branch };
  });
}

/** Client side: asks the daemon of `runsDir`'s workspace to push. */
export async function pushCos(
  runsDir: string,
  repo: string,
  remote: string,
  branch: string,
): Promise<JsonValue> {
  const socket = socketPath(runsDir);
  const req = createRequest(PUSH_COS_VERB, { repo, remote, branch });
  let resp;
  try {
    resp = await call(socket, req);
  } catch (err) {
    throw new Error(`no daemon answer: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return responseIntoResult(resp);
  } catch (err) {
    if (err instanceof RpcError) {
      throw new Error(`${err.code}: ${err.message}`);
    }
    throw err;
  }
}
