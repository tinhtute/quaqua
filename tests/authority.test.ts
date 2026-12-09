import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "../src/core/db/sqlite.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { stubEnv, unstubAllEnvs } from "./helpers.js";
import { Registry } from "../src/cli/index.js";
import type { DaemonCtx, DaemonHost } from "../src/core/contracts/index.js";
import { migrate } from "../src/core/db/migrate.js";
import * as proc from "../src/core/proc.js";
import { INSTALL, checkMail, checkOrchestration, checkPrompt, checkQuestion, checkSpawn,
  gateEvaluateIn, protocol, push, refusals, resolve, tier } from "../src/governance/authority/index.js";

let root: string;
let runsDir: string;
let db: DatabaseSync;
let repo: string;
const env = () => ({ runsDir, lookupCaller: () => "cos" as const });
const hook = (tool: string, input: object, cwd = repo) => JSON.stringify({ tool_name: tool, tool_input: input, cwd });
const bash = (command: string) => hook("Bash", { command });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "qq-t3-"));
  repo = join(root, "repo");
  runsDir = join(root, "runs");
  mkdirSync(repo);
  mkdirSync(runsDir);
  db = new DatabaseSync(join(runsDir, "qq.db"));
  migrate(db);
  db.prepare("INSERT INTO project (slug, created_ms, repo_path) VALUES ('alpha', 0, ?)").run(repo);
  db.exec(`
    INSERT INTO project (slug, created_ms) VALUES ('beta', 0);
    INSERT INTO harness (name, driver) VALUES ('native', 'native'), ('generic', 'generic');
    INSERT INTO kind (name, harness, model) VALUES ('native', 'native', 'test'), ('generic', 'generic', 'test');
    INSERT INTO agent (name, role, project_id, started_ms, kind, harness) VALUES
      ('cos', 'cos', NULL, 1, NULL, NULL), ('lead-a', 'lead', 1, 1, 'generic', 'native'),
      ('lead-b', 'lead', 2, 1, 'generic', NULL), ('supervisor', 'supervisor', NULL, 1, NULL, NULL);
    INSERT INTO agent (name, role, project_id, spawner_id, started_ms) VALUES
      ('peer-a', 'peer', 1, 2, 1), ('peer-b', 'peer', 2, 3, 1);
    INSERT INTO topology_edge VALUES
      ('cos', 'lead', 'spawn'), ('lead', 'peer', 'spawn'), ('supervisor', 'peer', 'spawn'),
      ('supervisor', 'lead', 'question'), ('supervisor', 'peer', 'question');
    INSERT INTO setting VALUES ('roles.lead.can_prompt', '["peer"]'), ('roles.supervisor.can_prompt', '["peer"]');
  `);
});

afterEach(() => {
  db?.close();
  rmSync(root, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, "-c", "user.name=T3", "-c", "user.email=t3@example.invalid",
    "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initRepo(): void {
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "initial");
}

describe("authority topology", () => {
  it("enforces edge checks and one Lead per project while recording refusals in order", () => {
    expect(checkSpawn(db, "cos", "lead", 1)).toMatchObject({ kind: "refused", refusal: { reason: "one Lead per project" } });
    expect(checkSpawn(db, "cos", "lead", null)).toMatchObject({ kind: "refused", refusal: { reason: "a Lead needs a project" } });
    expect(checkSpawn(db, "peer-a", "peer", 1).kind).toBe("refused");
    expect(checkSpawn(db, "supervisor", "peer", 1).kind).toBe("refused");
    expect(checkSpawn(db, "lead-a", "peer", 1).kind).toBe("allowed");
    expect(checkSpawn(db, "unknown", "peer", 1)).toMatchObject({ kind: "refused", refusal: { target: "peer" } });
    expect(refusals(db).map((entry) => entry.caller)).toEqual(["cos", "cos", "peer-a", "supervisor", "unknown"]);
    expect(db.prepare("SELECT seq FROM events ORDER BY seq").all().map((row) => row.seq)).toEqual([1, 2, 3, 4, 5]);
  });
  it("separates mail, prompt, and question and scopes Peer mail to its spawner", () => {
    expect(checkMail(db, "peer-a", "lead-a").kind).toBe("allowed");
    expect(checkMail(db, "peer-a", "lead-b").kind).toBe("refused");
    expect(checkMail(db, "peer-a", "peer-b").kind).toBe("refused");
    expect(checkMail(db, "lead-a", "peer-a").kind).toBe("allowed");
    expect(checkMail(db, "lead-a", "peer-b").kind).toBe("refused");
    expect(checkMail(db, "supervisor", "lead-a").kind).toBe("refused");
    expect(checkQuestion(db, "supervisor", "lead-a").kind).toBe("allowed");
    expect(checkQuestion(db, "supervisor", "peer-a").kind).toBe("refused");
    expect(checkPrompt(db, "supervisor", "peer-a").kind).toBe("refused");
    expect(checkPrompt(db, "lead-a", "peer-a").kind).toBe("allowed");
  });
  it("fails closed on unreadable DB, prefers the newest active actor and respects fences", () => {
    db.exec("INSERT INTO agent (name, role, started_ms, ended_ms) VALUES ('lead-a', 'peer', 5, 6), ('lead-a', 'peer', 2, NULL)");
    expect(resolve(db, "lead-a")?.role).toBe("peer");
    expect(checkOrchestration(db, "lead-a", "spawn", "fenced").kind).toBe("refused");
    expect(checkOrchestration(db, "lead-b", "push", "unfenced")).toMatchObject({
      kind: "refused", refusal: { reason: expect.stringContaining("an unfenced driver never pushes") },
    });
    const unmigrated = new DatabaseSync(":memory:");
    try { expect(() => checkMail(unmigrated, "cos", "lead-a")).toThrow("authority:"); }
    finally { unmigrated.close(); }
  });
});

describe("worker cap", () => {
  const cap = { cap: 4, key: "limits.max_workers_per_project" };
  it("counts active peers across spawners and excludes ended and other-project peers", () => {
    const fill = db.prepare("INSERT INTO agent (name, role, project_id, spawner_id, started_ms, ended_ms) VALUES (?, 'peer', 1, ?, 1, ?)");
    fill.run("ended", 2, 2);
    fill.run("second", 3, null);
    fill.run("third", 2, null);
    expect(protocol.checkWorkerCap(db, "lead-a", 1, cap).kind).toBe("allowed");
    fill.run("fourth", 3, null);
    expect(protocol.checkWorkerCap(db, "cos", 1, { cap: 3, key: "projects.alpha.max_workers_per_orchestrator" })).toMatchObject({
      kind: "refused",
      refusal: { edge: "spawn", target: "peer", reason: "worker cap 3 reached (4 active, projects.alpha.max_workers_per_orchestrator)" },
    });
    expect(refusals(db)).toHaveLength(1);
    expect(protocol.checkWorkerCap(db, "lead-a", 1, cap)).toMatchObject({ kind: "refused", refusal: { reason: "worker cap 4 reached (4 active, limits.max_workers_per_project)" } });
  });
  it("takes the cap as given and refuses a cap no config can produce", () => {
    expect(protocol.checkWorkerCap(db, "cos", 1, { cap: 0, key: "limits.max_workers_per_project" })).toMatchObject({ kind: "refused" });
    expect(() => protocol.checkWorkerCap(db, "cos", 1, { cap: -1, key: "limits.max_workers_per_project" })).toThrow("worker cap must be an integer");
  });
});

describe("gate tiers and protected files", () => {
  it("uses the stricter tier and leaves the floor unchanged under a full grant", async () => {
    const key = tier.repoKey(repo);
    const tag = async () => (await gateEvaluateIn(env(), bash("git tag v1"))).kind;
    expect(await tag()).toBe("ask");
    db.prepare("INSERT INTO repo_tier VALUES (?, 'low', 1, 'owner')").run(key);
    expect(await tag()).toBe("ask");
    db.prepare("INSERT INTO plan_lane VALUES (?, 'low', 1, 'owner')").run(key);
    expect(await tag()).toBe("allow");
    expect((await gateEvaluateIn(env(), bash("git filter-repo --force"))).kind).toBe("ask");
    db.prepare("INSERT INTO grant_full VALUES (?, 1, 'owner')").run(root);
    expect(tier.grantFull(runsDir, repo)).toBe(false);
    db.prepare("INSERT INTO grant_full VALUES (?, 1, 'owner')").run(key);
    expect((await gateEvaluateIn(env(), hook("mcp__plugin_tinyfish_tinyfish__top_up_wallet", {}))).kind).toBe("ask");
    expect((await gateEvaluateIn(env(), bash("git push origin main"))).kind).toBe("block");
    expect((await gateEvaluateIn(env(), bash("quaqua call grant.full"))).kind).toBe("ask");
    expect((await gateEvaluateIn({ runsDir, lookupCaller: () => "other" }, bash("git tag v1"))).kind).toBe("block");
  });
  it("uses the target repo for -C and does not assume a wrapper's moved cwd", async () => {
    initRepo();
    const key = tier.repoKey(repo);
    db.prepare("INSERT INTO grant_full VALUES (?, 1, 'owner')").run(key);
    expect((await gateEvaluateIn(env(), hook("Bash", { command: `git -C '${repo}' tag v1` }, root))).kind).toBe("allow");
    expect((await gateEvaluateIn(env(), bash(`env -iC '${repo}' git tag v1`))).kind).toBe("ask");
  });
  it("resolves symlinks before .. when checking a git -C grant", async () => {
    initRepo();
    const target = join(root, "target");
    mkdirSync(join(target, "child"), { recursive: true });
    git(target, "init", "-q", "-b", "main");
    symlinkSync(join(target, "child"), join(repo, "linked"));
    expect(tier.repoKey(`${repo}/linked/..`)).toBe(tier.repoKey(target));
    db.prepare("INSERT INTO grant_full VALUES (?, 1, 'owner')").run(tier.repoKey(repo));
    for (const command of ["git -C linked/.. tag v1", "git -C linked -C .. tag v1"]) {
      expect((await gateEvaluateIn(env(), bash(command))).kind).toBe("ask");
    }
  });
  it("classifies branch deletion using the deleted ref and the current origin default", async () => {
    initRepo();
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(repo, "branch", "merged");
    git(repo, "switch", "-qc", "unmerged");
    git(repo, "commit", "-q", "--allow-empty", "-m", "new commit");
    const key = tier.repoKey(repo);
    db.prepare("INSERT INTO repo_tier VALUES (?, 'low', 1, 'owner')").run(key);
    db.prepare("INSERT INTO plan_lane VALUES (?, 'low', 1, 'owner')").run(key);
    expect((await gateEvaluateIn(env(), bash("git branch -d merged"))).kind).toBe("allow");
    expect((await gateEvaluateIn(env(), bash("git branch -D unmerged"))).kind).toBe("ask");
    db.prepare("INSERT INTO grant_full VALUES (?, 1, 'owner')").run(key);
    expect((await gateEvaluateIn(env(), bash("git branch -D unmerged"))).kind).toBe("allow");
  });
  it("blocks direct memory writes for all, asks for live instructions, and allows reads or neighbors", async () => {
    const verdict = async (tool: string, input: object) => (await gateEvaluateIn(env(), hook(tool, input, root))).kind;
    expect(await verdict("Edit", { file_path: "USER.md" })).toBe("block");
    expect(await verdict("NotebookEdit", { notebook_path: "memory/rules.md" })).toBe("block");
    expect(await verdict("Write", { file_path: "AGENTS.md" })).toBe("ask");
    expect(await verdict("Write", { file_path: "repo/AGENTS.md" })).toBe("allow");
    for (const command of ["cat USER.md", "sed -n '1p' USER.md", "sort -k2,2 USER.md", "cp AGENTS.md repo/copy"]) {
      expect(await verdict("Bash", { command }), command).toBe("allow");
    }
    for (const command of ["echo x >| USER.md", "sort -oUSER.md repo/source", "sed 'w USER.md' repo/source", "uniq repo/source USER.md"]) {
      expect(await verdict("Bash", { command }), command).toBe("block");
    }
    expect(await verdict("Bash", { command: "echo data >> runs/qq.db" })).toBe("ask");
    expect(await verdict("Bash", { command: "sqlite3 -readonly runs/qq.db 'SELECT 1'" })).toBe("allow");
  });
});

describe("push Install seam", () => {
  it("uses the active profile only for a legacy unpinned harness", () => {
    stubEnv("QUAQUA_PROFILE", "");
    try {
      db.exec(`
        INSERT INTO profile VALUES ('native-lane'), ('generic-lane');
        INSERT INTO profile_kind (profile, kind, harness) VALUES ('native-lane', 'generic', 'native');
        INSERT INTO setting VALUES ('profile', '"native-lane"');
      `);
      expect(push.fenceOf(db, "lead-b")).toBe("fenced");
      stubEnv("QUAQUA_PROFILE", " generic-lane ");
      expect(push.fenceOf(db, "lead-b")).toBe("unfenced");
      db.exec("UPDATE kind SET harness = 'native' WHERE name = 'generic'");
      stubEnv("QUAQUA_PROFILE", "unknown-lane");
      expect(push.fenceOf(db, "lead-b")).toBe("unfenced");
      expect(push.fenceOf(db, "lead-a")).toBe("fenced");
    } finally {
      unstubAllEnvs();
    }
  });

  it("preserves verified identity, fencing and protected default branches", async () => {
    initRepo();
    const remote = join(root, "remote");
    mkdirSync(remote);
    git(remote, "init", "-q", "--bare", "-b", "main");
    git(repo, "push", "-q", "--", remote, "main");
    git(repo, "remote", "add", "origin", remote);
    git(repo, "branch", "feature");
    const registerVerb = vi.fn<DaemonHost["registerVerb"]>();
    const daemon = { registerVerb } as unknown as DaemonHost;
    const registry = new Registry();
    INSTALL(registry, daemon);
    expect(registry.usage()).toMatch(/gate[\s\S]*push/);
    expect(registerVerb).toHaveBeenCalledTimes(1);
    expect(registerVerb).toHaveBeenCalledWith("push", expect.any(Function));
    const handler = registerVerb.mock.calls[0]![1];
    const ctx = { db } as DaemonCtx;
    const args = { repo, remote: "origin", branch: "feature" };
    expect(push.fenceOf(db, "lead-a")).toBe("fenced");
    expect(push.fenceOf(db, "lead-b")).toBe("unfenced");
    await expect(handler(ctx, { verb: "push", caller: "lead-a", args })).rejects.toMatchObject({ code: "refused" });
    await expect(handler(ctx, { verb: "push", caller: "peer-a", caller_pane: "a", args })).rejects.toMatchObject({ code: "refused" });
    await expect(handler(ctx, { verb: "push", caller: "lead-a", caller_pane: "a", args: { ...args, branch: "main" } }))
      .rejects.toThrow("main or default branch");
    const boundedGit = vi.spyOn(proc, "outputWithin");
    try {
      await expect(handler(ctx, { verb: "push", caller: "lead-a", caller_pane: "a", args }))
        .resolves.toEqual({ pushed: true, remote: "origin", branch: "feature" });
      expect(boundedGit.mock.calls.some(([, argv, limit]) => argv[0] === "ls-remote" && limit === 20_000)).toBe(true);
      expect(boundedGit.mock.calls.some(([, argv]) => argv.includes("push"))).toBe(false);
    } finally {
      boundedGit.mockRestore();
    }
    expect(git(remote, "rev-parse", "refs/heads/feature")).toBe(git(repo, "rev-parse", "refs/heads/feature"));
  });
});
