import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../db/index.js";
import { DB_FILE } from "../db/path.js";
import { BAD_REQUEST, RpcError, type JsonValue, type RpcRequest } from "../rpc/index.js";
import { internalError, strArg, type FullDaemonCtx, type VerbRegistry } from "./types.js";

export type Tier = "low" | "medium" | "high";

export interface OrchestrationDecision {
  allowed: boolean;
  caller?: string;
  target?: string;
  reason?: string;
}

/** Injectable dependency seam for Wave 3 wiring to `src/authority/`. */
export interface GrantDeps {
  checkConfigWrite(db: DatabaseSync, caller: string): OrchestrationDecision;
  repoKey(repoPath: string): string;
}

export function defaultRepoKey(repoPath: string): string {
  try {
    return fs.realpathSync(repoPath);
  } catch {
    return path.resolve(repoPath);
  }
}

export function defaultCheckConfigWrite(db: DatabaseSync, caller: string): OrchestrationDecision {
  const row = db
    .prepare("SELECT role FROM agent WHERE name = ? AND ended_ms IS NULL LIMIT 1")
    .get(caller) as { role: string } | undefined;
  if (!row) {
    return {
      allowed: false,
      caller,
      target: "config",
      reason: `no active agent row for '${caller}'`,
    };
  }
  if (row.role !== "cos") {
    return {
      allowed: false,
      caller,
      target: "config",
      reason: `role '${row.role}' cannot write config`,
    };
  }
  return { allowed: true };
}

export const DEFAULT_GRANT_DEPS: GrantDeps = {
  checkConfigWrite: defaultCheckConfigWrite,
  repoKey: defaultRepoKey,
};

function refused(why: string): RpcError {
  return new RpcError("refused", why);
}

function cosCaller(db: DatabaseSync, req: RpcRequest, deps: GrantDeps): string {
  // `caller_pane` is set only when the peer gate named the caller.
  if (!req.caller || !req.caller_pane) {
    throw refused("a grant write needs a caller the daemon identified");
  }
  const caller = req.caller;
  if (caller !== "cos") {
    throw refused(`${caller}: only cos writes a grant`);
  }
  const dec = deps.checkConfigWrite(db, caller);
  if (!dec.allowed) {
    throw refused(`${dec.caller ?? caller} -> ${dec.target ?? "config"}: ${dec.reason ?? "refused"}`);
  }
  return caller;
}

function tierArg(args: JsonValue | undefined): Tier {
  const raw = strArg(args, "tier");
  if (raw === "low" || raw === "medium" || raw === "high") {
    return raw;
  }
  throw new RpcError(BAD_REQUEST, `tier must be low, medium or high, not '${raw}'`);
}

function repoArg(args: JsonValue | undefined, deps: GrantDeps): string {
  const raw = strArg(args, "repo");
  if (!path.isAbsolute(raw)) {
    throw new RpcError(BAD_REQUEST, "repo must be an absolute path");
  }
  return deps.repoKey(raw);
}

function guard(ctx: FullDaemonCtx, req: RpcRequest, deps: GrantDeps): string {
  let db: DatabaseSync | undefined;
  try {
    db = openDb(path.join(ctx.runsDir, DB_FILE));
    return cosCaller(db, req, deps);
  } catch (err) {
    if (err instanceof RpcError) throw err;
    throw internalError(err);
  } finally {
    db?.close();
  }
}

async function applyGrantChange(
  ctx: FullDaemonCtx,
  caller: string,
  kind: string,
  subject: string,
  value: string,
  write: (db: DatabaseSync, nowMs: number) => void,
): Promise<JsonValue> {
  let db: DatabaseSync | undefined;
  try {
    db = openDb(path.join(ctx.runsDir, DB_FILE));
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      write(db, now);
      const res = db
        .prepare(
          "INSERT INTO grant_note (ts_ms, caller, kind, subject, value) VALUES (?, ?, ?, ?, ?)",
        )
        .run(now, caller, kind, subject, value);
      const id = Number(res.lastInsertRowid);

      // Notify before commit: a change the owner was not told about never stands.
      const body = `${caller} set ${kind} ${subject} = ${value}`;
      let failWhy: string | null = null;
      try {
        const reply = await ctx.herdr.notificationShow("quaqua: grant change", body, "request");
        if (!reply.ok) {
          failWhy = reply.body.trim().slice(0, 200);
        }
      } catch (err) {
        failWhy = err instanceof Error ? err.message : String(err);
      }

      if (failWhy !== null) {
        db.exec("ROLLBACK");
        throw new RpcError(
          "notify_failed",
          `no grant change without anh iu's notification: ${failWhy}`,
        );
      }

      db.prepare("UPDATE grant_note SET notified = 1 WHERE id = ?").run(id);
      db.exec("COMMIT");
      return { kind, subject, value, notified: true };
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      if (err instanceof RpcError) throw err;
      throw internalError(err);
    }
  } finally {
    db?.close();
  }
}

export function registerGrantVerbs(d: VerbRegistry, deps: GrantDeps = DEFAULT_GRANT_DEPS): void {
  d.registerVerb("grant.full", async (ctx, req) => {
    const caller = guard(ctx, req, deps);
    const repo = repoArg(req.args, deps);
    return applyGrantChange(ctx, caller, "full-grant", repo, "on", (db, now) => {
      db.prepare(
        "INSERT INTO grant_full (repo, granted_ms, granted_by) VALUES (?, ?, ?) " +
          "ON CONFLICT(repo) DO NOTHING",
      ).run(repo, now, caller);
    });
  });

  d.registerVerb("grant.tier", async (ctx, req) => {
    const caller = guard(ctx, req, deps);
    const repo = repoArg(req.args, deps);
    const tier = tierArg(req.args);
    return applyGrantChange(ctx, caller, "repo-tier", repo, tier, (db, now) => {
      db.prepare(
        "INSERT INTO repo_tier (repo, tier, set_ms, set_by) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(repo) DO UPDATE SET tier = ?, set_ms = ?, set_by = ?",
      ).run(repo, tier, now, caller, tier, now, caller);
    });
  });

  d.registerVerb("grant.lane", async (ctx, req) => {
    const caller = guard(ctx, req, deps);
    const lane = strArg(req.args, "lane");
    const tier = tierArg(req.args);
    return applyGrantChange(ctx, caller, "plan-lane", lane, tier, (db, now) => {
      db.prepare(
        "INSERT INTO plan_lane (lane, tier, set_ms, set_by) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(lane) DO UPDATE SET tier = ?, set_ms = ?, set_by = ?",
      ).run(lane, tier, now, caller, tier, now, caller);
    });
  });
}
