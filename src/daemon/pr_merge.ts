import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "../core/db/sqlite.js";
import { openDb } from "../core/db/index.js";
import { DB_FILE } from "../core/db/path.js";
import { outputWithin, ProcTimeoutError, type ProcOutput } from "../core/proc.js";
import { BAD_REQUEST, RpcError, type JsonValue, type RpcRequest } from "../core/rpc/index.js";
import { identified, isCos } from "./caller.js";
import { defaultRepoKey, type Tier } from "./grant.js";
import type { FullDaemonCtx, VerbRegistry } from "./types.js";

export const PR_MERGE_VERB = "pr.merge";
const REFUSED = "refused";
const PIPELINE_KIND = "pipeline";
const GH_LIMIT_MS = 60_000;

/** Paths whose change makes a PR tier high whatever the grant (R13). */
const FENCE_PREFIXES: readonly string[] = [
  "src/governance/authority/",
  "src/governance/identity/",
  "src/orchestration/merge/",
  "src/daemon/",
  "src/core/db/sql/",
  // Keep pre-reorganization paths fenced for PRs branched before the src/ grouping refactor.
  "src/authority/",
  "src/identity/",
  "src/merge/",
  "src/db/sql/",
  "templates/workspace/scripts/hooks/",
  "templates/workspace/.claude/",
  ".github/",
];

const FENCE_FILES: readonly string[] = [
  ".claude/settings.json",
  "templates/workspace/AGENTS.md",
  "src/orchestration/driver/claude.ts",
  "src/driver/claude.ts",
];

const TIER_RANK: Record<Tier, number> = { low: 0, medium: 1, high: 2 };

export function maxTier(a: Tier, b: Tier): Tier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

export function isFullSha(s: string): boolean {
  return /^[0-9a-fA-F]{40}$/.test(s);
}

/** True when `p` (repo-relative) sits under a fence path. */
export function fencePath(raw: string): boolean {
  let p = raw.trim();
  while (p.startsWith('"')) p = p.slice(1);
  if (p.startsWith("./")) p = p.slice(2);
  return FENCE_FILES.includes(p) || FENCE_PREFIXES.some((f) => p.startsWith(f));
}

/** The tier of a PR whose diff touches `files`. */
export function prTier(repo: Tier, lane: Tier, files: readonly string[]): Tier {
  const base = maxTier(repo, lane);
  return files.some((f) => fencePath(f)) ? "high" : base;
}

/** Every path a unified diff names in its headers. */
export function diffPaths(diff: string): string[] {
  const headers = [
    "diff --git ",
    "rename from ",
    "rename to ",
    "copy from ",
    "copy to ",
    "--- ",
    "+++ ",
  ];
  const out: string[] = [];
  for (const line of diff.split(/\r?\n/)) {
    let rest: string | null = null;
    for (const h of headers) {
      if (line.startsWith(h)) {
        rest = line.slice(h.length);
        break;
      }
    }
    if (rest === null) continue;
    out.push(rest);
    for (const tok of rest.split(/\s+/)) {
      if (!tok) continue;
      const t = tok.replace(/^"+|"+$/g, "");
      if (t.startsWith("a/") || t.startsWith("b/")) {
        out.push(t.slice(2));
      } else {
        out.push(t);
      }
    }
  }
  return out;
}

export interface PrMergeDeps {
  effectiveContextTier(runsDir: string, repoDir: string, cos: boolean): Tier;
  applyGrant(runsDir: string, repoDir: string, cos: boolean, base: Tier): Tier;
  allowMergeRequest(cos: boolean, tier: Tier, base: Tier): boolean;
  recordRefusal(db: DatabaseSync, who: string, verb: string, target: string, why: string): void;
}

function parseTierWord(raw: unknown): Tier | null {
  return raw === "low" || raw === "medium" || raw === "high" ? raw : null;
}

export function readGrantFull(runsDir: string, repoDir: string): boolean {
  const dbPath = path.join(runsDir, DB_FILE);
  if (!fs.existsSync(dbPath)) return false;
  let db: DatabaseSync | undefined;
  try {
    db = openDb(dbPath);
    const key = defaultRepoKey(repoDir);
    return db.prepare("SELECT 1 FROM grant_full WHERE repo = ?").get(key) !== undefined;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export function applyGrantFromDb(
  runsDir: string,
  repoDir: string,
  cos: boolean,
  base: Tier,
): Tier {
  return cos && readGrantFull(runsDir, repoDir) ? "low" : base;
}

export function effectiveContextTierFromDb(
  runsDir: string,
  repoDir: string,
  cos: boolean,
): Tier {
  const dbPath = path.join(runsDir, DB_FILE);
  if (!fs.existsSync(dbPath)) return "high";
  let db: DatabaseSync | undefined;
  try {
    db = openDb(dbPath);
    const key = defaultRepoKey(repoDir);
    const repoRow = db.prepare("SELECT tier FROM repo_tier WHERE repo = ?").get(key) as
      | { tier: string }
      | undefined;
    const laneRow = db.prepare("SELECT tier FROM plan_lane WHERE lane = ?").get(key) as
      | { tier: string }
      | undefined;
    const repoTier = parseTierWord(repoRow?.tier) ?? "high";
    const laneTier = parseTierWord(laneRow?.tier) ?? "high";
    const base = maxTier(repoTier, laneTier);
    const hasGrant = db.prepare("SELECT 1 FROM grant_full WHERE repo = ?").get(key) !== undefined;
    return cos && hasGrant ? "low" : base;
  } catch {
    return "high";
  } finally {
    db?.close();
  }
}

export const DEFAULT_PR_MERGE_DEPS: PrMergeDeps = {
  effectiveContextTier: effectiveContextTierFromDb,
  applyGrant: applyGrantFromDb,
  allowMergeRequest(cos, tier, base): boolean {
    return cos && tier !== "high" && base !== "high";
  },
  recordRefusal(_db, _who, _verb, _target, _why): void {
    // Wave 3 wires authority::refuse
  },
};

interface TestHooks {
  gh: string;
  limitMs: number;
  repo: Tier;
  lane: Tier;
}

const testHooksMap = new Map<string, TestHooks>();

export function setTestHooks(runsDir: string, gh: string, repo: Tier, lane: Tier): void {
  testHooksMap.set(runsDir, { gh, limitMs: GH_LIMIT_MS, repo, lane });
}

export function setTestGhLimit(runsDir: string, limitMs: number): void {
  const h = testHooksMap.get(runsDir);
  if (h) h.limitMs = limitMs;
}

export function clearTestHooks(runsDir: string): void {
  testHooksMap.delete(runsDir);
}

function refused(why: string): RpcError {
  return new RpcError(REFUSED, why);
}

function bad(why: string): RpcError {
  return new RpcError(BAD_REQUEST, why);
}

function deny(
  ctx: FullDaemonCtx,
  req: RpcRequest,
  target: string,
  why: string,
  deps: PrMergeDeps,
): RpcError {
  const who = identified(req) ?? "unknown";
  try {
    ctx.store.withConn((db) => deps.recordRefusal(db, who, PR_MERGE_VERB, target, why));
  } catch {
    // best-effort refusal log
  }
  return refused(`${who} -> ${target}: ${why}`);
}

function runGh(
  program: string,
  limitMs: number,
  repo: string,
  args: readonly string[],
): Promise<ProcOutput> {
  return outputWithin(program, args, limitMs, {
    cwd: repo,
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
  });
}

async function okStdout(promise: Promise<ProcOutput>): Promise<string | null> {
  try {
    const out = await promise;
    if (out.code !== 0) return null;
    return out.stdout.toString("utf8").trim();
  } catch {
    return null;
  }
}

async function prStateMerged(
  program: string,
  limitMs: number,
  repo: string,
  pr: string,
): Promise<boolean | null> {
  const out = await okStdout(
    runGh(program, limitMs, repo, ["pr", "view", pr, "--json", "state,mergeCommit"]),
  );
  if (out === null) return null;
  try {
    const v = JSON.parse(out) as Record<string, unknown>;
    return v.state === "MERGED";
  } catch {
    return null;
  }
}

function reviewed(ctx: FullDaemonCtx, workflow: string): { repo: string; sha: string } | null {
  const rows = ctx.store.workflows();
  if (!rows.some((w) => w.id === workflow && w.kind === PIPELINE_KIND)) {
    return null;
  }
  const snap = ctx.store.journal().loadLatestSnapshot(workflow);
  if (!snap) return null;
  try {
    const v = JSON.parse(snap.state_json) as Record<string, unknown>;
    const stage = v.stage;
    const blocked = v.blocked as Record<string, unknown> | undefined;
    const atGate =
      stage === "gate" || stage === "merge" || (stage === "blocked" && blocked?.kind === "hold");
    if (!atGate || v.findings !== 0) return null;
    const sha = typeof v.reviewed === "string" ? v.reviewed : "";
    const input = v.input as Record<string, unknown> | undefined;
    const repo = typeof input?.repo === "string" ? input.repo : "";
    if (!repo || !isFullSha(sha)) return null;
    return { repo, sha };
  } catch {
    return null;
  }
}

async function checksGreen(
  program: string,
  limitMs: number,
  repo: string,
  pr: string,
): Promise<boolean> {
  const out = await okStdout(runGh(program, limitMs, repo, ["pr", "checks", pr, "--json", "bucket"]));
  if (out === null) return false;
  try {
    const rows = JSON.parse(out) as unknown;
    if (!Array.isArray(rows) || rows.length === 0) return false;
    return rows.every((r) => {
      if (!r || typeof r !== "object") return false;
      const b = (r as Record<string, unknown>).bucket;
      return b === "pass" || b === "skipping";
    });
  } catch {
    return false;
  }
}

export function registerPrMergeVerb(
  d: VerbRegistry,
  deps: PrMergeDeps = DEFAULT_PR_MERGE_DEPS,
): void {
  d.registerVerb(PR_MERGE_VERB, async (ctx: FullDaemonCtx, req: RpcRequest): Promise<JsonValue> => {
    if (!isCos(req)) {
      throw deny(ctx, req, PR_MERGE_VERB, "only the CoS merges to main", deps);
    }
    const argsObj =
      req.args && typeof req.args === "object" && !Array.isArray(req.args)
        ? (req.args as Record<string, unknown>)
        : {};

    const workflow = typeof argsObj.workflow === "string" && argsObj.workflow.length > 0 ? argsObj.workflow : null;
    if (!workflow) throw bad("missing string argument 'workflow'");

    let pr: string;
    if (typeof argsObj.pr === "string") {
      pr = argsObj.pr;
    } else if (typeof argsObj.pr === "number") {
      pr = String(argsObj.pr);
    } else {
      throw bad("missing argument 'pr'");
    }
    if (pr.length === 0 || pr.length > 9 || !/^\d+$/.test(pr)) {
      throw deny(ctx, req, PR_MERGE_VERB, "pr must be a PR number", deps);
    }

    const rawSha = typeof argsObj.sha === "string" ? argsObj.sha : "";
    if (!isFullSha(rawSha)) {
      throw deny(ctx, req, pr, "sha must be a full 40-hex sha", deps);
    }
    const sha = rawSha.toLowerCase();
    const target = `pr ${pr} @ ${sha}`;

    const rev = reviewed(ctx, workflow);
    if (!rev) {
      throw deny(ctx, req, target, "workflow has no clean reviewed sha", deps);
    }
    if (rev.sha.toLowerCase() !== sha) {
      throw deny(ctx, req, target, "sha is not the reviewed sha", deps);
    }

    const hook = testHooksMap.get(ctx.runsDir);
    let program: string;
    let limitMs: number;
    let base: Tier;
    if (hook) {
      program = hook.gh;
      limitMs = hook.limitMs;
      const hookBase = maxTier(hook.repo, hook.lane);
      base = deps.applyGrant(ctx.runsDir, rev.repo, true, hookBase);
    } else {
      program = "gh";
      limitMs = GH_LIMIT_MS;
      base = deps.effectiveContextTier(ctx.runsDir, rev.repo, true);
    }

    if (base === "high") {
      throw deny(ctx, req, target, "tier High does not allow the CoS to merge alone", deps);
    }

    const head = await okStdout(
      runGh(program, limitMs, rev.repo, [
        "pr",
        "view",
        pr,
        "--json",
        "headRefOid",
        "--jq",
        ".headRefOid",
      ]),
    );
    if (!head || head.toLowerCase() !== sha) {
      throw deny(ctx, req, target, "PR head is not the reviewed sha", deps);
    }

    const diffOut = await okStdout(
      runGh(program, limitMs, rev.repo, ["pr", "diff", pr, "--color", "never"]),
    );
    const tier: Tier = diffOut !== null ? prTier(base, base, diffPaths(diffOut)) : "high";
    if (!deps.allowMergeRequest(true, tier, base)) {
      const tierCap = tier.charAt(0).toUpperCase() + tier.slice(1);
      throw deny(
        ctx,
        req,
        target,
        `tier ${tierCap} does not allow the CoS to merge alone`,
        deps,
      );
    }

    if (!(await checksGreen(program, limitMs, rev.repo, pr))) {
      throw deny(ctx, req, target, "checks are not green on the sha", deps);
    }

    let out: ProcOutput;
    try {
      out = await runGh(program, limitMs, rev.repo, [
        "pr",
        "merge",
        pr,
        "--match-head-commit",
        sha,
        "--merge",
      ]);
    } catch (err) {
      if (err instanceof ProcTimeoutError) {
        const merged = await prStateMerged(program, limitMs, rev.repo, pr);
        if (merged === true) {
          return { merged: true, pr, sha };
        }
        throw new RpcError(
          "merge_unknown",
          `gh pr merge timed out and the PR state is unconfirmed: ${err.message}`,
        );
      }
      throw new RpcError("merge_failed", err instanceof Error ? err.message : String(err));
    }
    if (out.code !== 0) {
      throw new RpcError("merge_failed", out.stderr.toString("utf8").trim());
    }
    return { merged: true, pr, sha };
  });
}
