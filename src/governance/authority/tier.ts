import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "../../core/db/sqlite.js";

export enum Tier { Low, Medium, High }

export enum Action {
  PushNonMain, OpenPr, BranchDeleteMerged, BranchDeleteUnmerged, MergeRequest, Tag,
  Release, DeleteData, HistoryRewrite, Floor, PushMain, ForcePush, TrunkMove, Bypass,
  DbWrite, PaneInput, InstructionFile, GrantWrite,
}

export type Decision = "allow" | "ask" | "deny";

export function actionTier(action: Action): Tier | undefined {
  switch (action) {
    case Action.PushNonMain: case Action.OpenPr: case Action.BranchDeleteMerged: return Tier.Low;
    case Action.MergeRequest: case Action.Tag: case Action.Release: case Action.DeleteData: return Tier.Medium;
    case Action.HistoryRewrite: case Action.BranchDeleteUnmerged: return Tier.High;
    default: return undefined;
  }
}

export function decide(cos: boolean, action: Action, repo: Tier, lane: Tier): Decision {
  if (!cos) return "deny";
  switch (action) {
    case Action.PushMain: case Action.ForcePush: return "deny";
    case Action.Floor: case Action.TrunkMove: case Action.Bypass: case Action.DbWrite:
    case Action.InstructionFile: case Action.GrantWrite: return "ask";
    case Action.PaneInput: return "allow";
    default:
      return Math.max(repo, lane, actionTier(action) ?? Tier.High) <= Tier.Medium
        || action === Action.PushNonMain || action === Action.OpenPr ? "allow" : "ask";
  }
}

export function git(repo: string, args: readonly string[]): string | undefined {
  const out = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return out.status === 0 ? out.stdout.trim() : undefined;
}

function canonicalPath(input: string): string {
  const parts = input.split("/").filter((part) => part.length > 0 && part !== ".");
  let cur = input.startsWith("/") ? "/" : realpathSync(process.cwd());
  for (const part of parts) {
    cur = part === ".." ? dirname(cur) : realpathSync(join(cur, part));
  }
  return realpathSync(cur);
}

export function repoKey(path: string): string {
  let dir = path;
  try { dir = canonicalPath(path); } catch { /* No canonical path. */ }
  const common = git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return common === undefined ? dir : basename(common) === ".git" ? dirname(common) : common;
}

export const tierWord = (tier: Tier): string => ["low", "medium", "high"][tier] ?? "high";

function lookup(runsDir: string, query: string, key: string): unknown {
  try {
    const db = new DatabaseSync(join(runsDir, "qq.db"), { readOnly: true });
    try { return db.prepare(query).get(key)?.value; }
    finally { db.close(); }
  } catch { return undefined; }
}

function storedTier(word: unknown): Tier {
  return word === "low" ? Tier.Low : word === "medium" ? Tier.Medium : Tier.High;
}

export const repoTier = (runsDir: string, repo: string): Tier =>
  storedTier(lookup(runsDir, "SELECT tier AS value FROM repo_tier WHERE repo = ?", repoKey(repo)));
export const laneTierOf = (runsDir: string, lane: string): Tier =>
  storedTier(lookup(runsDir, "SELECT tier AS value FROM plan_lane WHERE lane = ?", lane));
export const laneTier = (): Tier => Tier.High;
export const grantFull = (runsDir: string, repo: string): boolean =>
  lookup(runsDir, "SELECT 1 AS value FROM grant_full WHERE repo = ?", repoKey(repo)) === 1;
export const applyGrant = (runsDir: string, repo: string, cos: boolean, base: Tier): Tier =>
  cos && grantFull(runsDir, repo) ? Tier.Low : base;
export const effectiveContextTier = (runsDir: string, dir: string, cos: boolean): Tier =>
  applyGrant(runsDir, dir, cos, Math.max(repoTier(runsDir, dir), laneTierOf(runsDir, repoKey(dir))));

export function branchDeleteClass(cwd: string, branch: string, remote?: string): Action {
  if (!branch || branch.startsWith("-") || remote?.startsWith("-")) return Action.BranchDeleteUnmerged;
  const verifies = (ref: string) => git(cwd, ["rev-parse", "--verify", "--quiet", ref]) !== undefined;
  const trunk = git(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
    ?? ["origin/main", "origin/master"].find(verifies);
  const tip = remote === undefined ? `refs/heads/${branch}` : `refs/remotes/${remote}/${branch}`;
  return trunk && verifies(tip) && git(cwd, ["merge-base", "--is-ancestor", tip, trunk]) !== undefined
    ? Action.BranchDeleteMerged : Action.BranchDeleteUnmerged;
}

export const branchDeleteAction = (cwd: string, branch: string): Action => branchDeleteClass(cwd, branch);
