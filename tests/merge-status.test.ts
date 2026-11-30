import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { refusals } from "../src/governance/authority/policy.js";
import type { FullDaemonCtx } from "../src/daemon/types.js";
import { openDb } from "../src/core/db/index.js";
import { INTEG_CHECK_CMD, mergeVerb, resolveCheck, run } from "../src/orchestration/merge/index.js";
import { IDLE_SETTING, read, readWith, render, statusCommand } from "../src/monitoring/status/index.js";
import { TestWorkspace } from "./testkit/index.js";

let ws: TestWorkspace;

beforeEach(() => { ws = new TestWorkspace("t8-merge-status"); });
afterEach(() => { ws.cleanup(); });

function repository() {
  const repo = join(ws.root, "repo with spaces");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: ["ignore", "pipe", "pipe"] })
    .toString().trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  const commit = (file: string, contents: string) => {
    writeFileSync(join(repo, file), contents);
    git("add", "--", file);
    git("commit", "-m", file);
    return git("rev-parse", "HEAD");
  };
  const base = commit("base.txt", "base");
  git("branch", "demo-integ");
  git("switch", "-c", "candidate");
  const sha = commit("candidate.txt", "candidate");
  git("switch", "main");
  return { repo, git, commit, base, sha, request: { repo, integ: "demo-integ", entries: [{ branch: "candidate", sha }] } };
}

describe("merge queue", () => {
  it("uses a temporary worktree, merges the pinned commit, and converges on retry", async () => {
    const { git, sha, request } = repository();
    const before = git("worktree", "list", "--porcelain");
    const checked = { ...request, check: "test -f candidate.txt" };
    const first = run(checked);
    const retry = run(checked);
    expect(await first).toEqual([{ branch: "candidate", head: sha, merged_now: true }]);
    expect(await retry).toEqual([{ branch: "candidate", head: sha, merged_now: false }]);
    expect(git("symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(git("worktree", "list", "--porcelain")).toBe(before);
  });

  it("validates all reviewed tips before touching integration and guards protected branches", async () => {
    const { git, base, request } = repository();
    git("branch", "moved", "candidate");
    await expect(run({ ...request, entries: [...request.entries, { branch: "moved", sha: base }] }))
      .rejects.toMatchObject({ code: "sha_moved" });
    expect(git("rev-parse", "demo-integ")).toBe(base);
    await expect(run({ ...request, integ: "MAIN" })).rejects.toThrow("main or default branch");
    git("config", "init.defaultBranch", "demo-integ");
    await expect(run(request)).rejects.toThrow("main or default branch");
    git("config", "--unset", "init.defaultBranch");
    git("remote", "add", "another", ".");
    git("symbolic-ref", "refs/remotes/another/HEAD", "refs/remotes/another/demo-integ");
    await expect(run(request)).rejects.toThrow("main or default branch");
  });

  it("undoes a failed check, distinguishes a broken base, and preserves the earlier queue entries", async () => {
    const { git, commit, sha, request } = repository();
    git("switch", "candidate");
    git("switch", "-c", "later");
    const later = commit("break.txt", "no");
    git("switch", "demo-integ");
    await expect(run({ ...request, entries: [...request.entries, { branch: "later", sha: later }], check: "test ! -f break.txt" }))
      .rejects.toMatchObject({ code: "check_failed" });
    expect(git("rev-parse", "HEAD")).toBe(sha);
    expect(git("status", "--porcelain")).toBe("");
    await expect(run({ ...request, entries: [{ branch: "later" }], check: "false" }))
      .rejects.toMatchObject({ code: "base_broken" });
    expect(git("rev-parse", "HEAD")).toBe(sha);
    writeFileSync(join(request.repo, "Cargo.toml"), "[workspace]\n");
    expect(await resolveCheck(undefined, "demo-integ", request.repo)).toBe(INTEG_CHECK_CMD);
    expect(await resolveCheck(" ", "demo-integ", request.repo)).toBeUndefined();
  });

  it("aborts conflicts and refuses an initially dirty worktree", async () => {
    const { git, commit, request } = repository();
    git("switch", "demo-integ");
    const before = commit("candidate.txt", "conflicting");
    await expect(run(request)).rejects.toMatchObject({ code: "merge_conflict" });
    expect(git("rev-parse", "HEAD")).toBe(before);
    expect(git("status", "--porcelain")).toBe("");
    writeFileSync(join(request.repo, "dirty"), "untracked");
    await expect(run(request)).rejects.toThrow("is dirty");
  });

  it("rolls back the candidate and any commit made by a failed check", async () => {
    const { git, base, request } = repository();
    git("switch", "demo-integ");
    const commit = "git commit --quiet --allow-empty -m check";
    const checked = { ...request, check: `test ! -f candidate.txt || { ${commit}; false; }` };
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(run(checked)).rejects.toMatchObject({ code: "check_failed" });
      expect(git("rev-parse", "HEAD")).toBe(base);
      expect(git("status", "--porcelain")).toBe("");
    }
    await expect(run({ ...request, check: `${commit}; false` })).rejects.toMatchObject({ code: "base_broken" });
    expect(git("rev-parse", "HEAD")).toBe(base);
  });

  it("never publishes an unchecked candidate or discards a concurrent integration commit", async () => {
    const { git, base, request } = repository();
    git("switch", "demo-integ");
    const target = `git -C "${request.repo}"`;
    const check = `test -f candidate.txt && seen=$(${target} rev-parse HEAD) `
      + `&& ${target} commit --quiet --allow-empty -m developer && test "$seen" = ${base}`;
    await expect(run({ ...request, check })).rejects.toMatchObject({
      code: "merge_failed", message: "integration worktree changed during merge check",
    });
    expect(git("log", "-1", "--format=%s")).toBe("developer");
    expect(git("rev-parse", "HEAD^")).toBe(base);
    expect(git("ls-files", "candidate.txt")).toBe("");
    expect(git("status", "--porcelain")).toBe("");
  });

  it("preserves integration branch merge options during candidate preparation", async () => {
    const { git, base, sha, request } = repository();
    git("switch", "demo-integ");
    git("config", "branch.demo-integ.mergeOptions", "--no-ff");
    const before = git("worktree", "list", "--porcelain");
    const [result] = await run({ ...request, check: "test -f candidate.txt" });
    expect(result?.head).toBe(git("rev-parse", "HEAD"));
    expect(git("rev-list", "--parents", "-1", "HEAD")).toBe(`${result?.head} ${base} ${sha}`);
    expect(git("worktree", "list", "--porcelain")).toBe(before.replace(`HEAD ${base}`, `HEAD ${result?.head}`));
    expect(git("branch", "--list", "qq-merge-*")).toBe("");
  });

  it.each([false, true])("verifies the candidate with merge commit signing set to %s", async (signMerge) => {
    const { git, base, request } = repository();
    const key = join(request.repo, ".git", "test-signing-key");
    const allowed = join(request.repo, ".git", "allowed-signers");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    writeFileSync(allowed, `test@example.invalid ${readFileSync(`${key}.pub`, "utf8")}`);
    git("config", "extensions.worktreeConfig", "true");
    git("config", "--worktree", "gpg.format", "ssh");
    git("config", "--worktree", "gpg.ssh.allowedSignersFile", ".git/allowed-signers");
    git("config", "--worktree", "user.signingKey", ".git/test-signing-key");
    git("config", "--worktree", "commit.gpgSign", String(signMerge));
    const policy = join(ws.root, "signature-policy");
    writeFileSync(policy, "[merge]\n\tverifySignatures = true\n");
    git("config", "--worktree", "includeIf.onbranch:demo-integ.path", policy);
    git("config", "merge.ff", "false");
    git("switch", "demo-integ");
    const checked = { ...request, check: "test -f candidate.txt" };
    await expect(run(checked)).rejects.toThrow("does not have a GPG signature");
    expect(git("rev-parse", "HEAD")).toBe(base);
    git("switch", "candidate");
    git("commit", "--amend", "-S", "--no-edit");
    const signed = git("rev-parse", "HEAD");
    git("switch", "demo-integ");
    const [result] = await run({ ...checked, entries: [{ branch: "candidate", sha: signed }] });
    expect(git("rev-list", "--parents", "-1", "HEAD")).toBe(`${result?.head} ${base} ${signed}`);
    expect(git("show", "-s", "--format=%G?", "HEAD")).toBe(signMerge ? "G" : "N");
  });

  it("uses valid branch names that contain equals signs", async () => {
    const { git, base, sha, request } = repository();
    const integ = "quaqua/api=v2-integ";
    git("switch", "-c", integ);
    git("config", `branch.${integ}.mergeOptions`, "--no-ff");
    const [result] = await run({ ...request, integ, check: "test -f candidate.txt" });
    expect(git("rev-list", "--parents", "-1", "HEAD")).toBe(`${result?.head} ${base} ${sha}`);
  });

  it("does not publish over an ignored file in the integration worktree", async () => {
    const { git, base, request } = repository();
    git("switch", "demo-integ");
    writeFileSync(join(request.repo, ".git", "info", "exclude"), "candidate.txt\n", { flag: "a" });
    const ignored = join(request.repo, "candidate.txt");
    writeFileSync(ignored, "local data");
    git("config", "branch.demo-integ.mergeOptions", "--no-overwrite-ignore");
    await expect(run({ ...request, check: "test -f candidate.txt" })).rejects.toMatchObject({ code: "merge_failed" });
    expect(git("rev-parse", "HEAD")).toBe(base);
    expect(readFileSync(ignored, "utf8")).toBe("local data");
  });

  it("does not report an uncommitted empty candidate as merged", async () => {
    const { git, base, request } = repository();
    git("switch", "-c", "empty");
    git("commit", "--allow-empty", "-m", "empty");
    git("switch", "demo-integ");
    git("config", "branch.demo-integ.mergeOptions", "--no-ff --no-commit");
    await expect(run({ ...request, entries: [{ branch: "empty" }], check: "true" }))
      .rejects.toMatchObject({ code: "merge_failed" });
    expect(git("rev-parse", "HEAD")).toBe(base);
  });

  it("accepts no RPC-supplied check, refuses peers, and uses the daemon setting", async () => {
    const { request, git, base } = repository();
    const db = openDb(ws.dbPath());
    try {
      const ctx = { db } as FullDaemonCtx;
      db.exec("INSERT INTO agent (name, role, started_ms) VALUES ('lead', 'lead', 0), ('peer', 'peer', 0)");
      db.prepare("INSERT INTO setting VALUES ('merge.check', ?)").run(JSON.stringify("test ! -f candidate.txt"));
      await expect(mergeVerb(ctx, { verb: "merge", caller: "lead", args: { ...request, check: null } }))
        .rejects.toMatchObject({ code: "bad_request" });
      await expect(mergeVerb(ctx, { verb: "merge", caller: "peer", args: request }))
        .rejects.toMatchObject({ code: "refused" });
      expect(refusals(db)).toMatchObject([{ caller: "peer", target: "merge" }]);
      await expect(mergeVerb(ctx, { verb: "merge", caller: "lead", args: request }))
        .rejects.toMatchObject({ code: "check_failed" });
      expect(git("rev-parse", "demo-integ")).toBe(base);
    } finally {
      db.close();
    }
  });
});

describe("status", () => {
  it("renders open agents and unfinished or recent metrics, including unknown spend", () => {
    const db = openDb(ws.dbPath());
    const now = Date.now();
    try {
      db.exec(`
        INSERT INTO harness (name, driver) VALUES ('claude', 'native');
        INSERT INTO kind (name, harness, model) VALUES ('builder', 'claude', 'model');
        INSERT INTO project (id, slug, created_ms) VALUES (1, 'sample', 0);
        INSERT INTO agent (id, name, role, kind, project_id, started_ms, ended_ms)
        VALUES (1, 'peer-open', 'peer', 'builder', 1, 0, NULL), (2, 'peer-old', 'peer', 'builder', 1, 0, 1);
      `);
      const row = db.prepare(`
        INSERT INTO run (agent_id, kind, harness, model, started_ms, ended_ms, outcome, tokens_in, tokens_out, cost_usd, cost_state)
        VALUES (?, 'builder', 'claude', 'model', 0, ?, ?, 10, 20, ?, ?)
      `);
      row.run(1, null, null, null, "unknown");
      row.run(2, now - 500, "done", 1.23, "reported");
      row.run(2, now - 2 * 86_400_000, "old", 3, "reported");
      const env = { runsDir: ws.runsDir() };
      expect(statusCommand(env, [])).toBe("peer-open peer builder sample");
      expect(read(db).runs).toHaveLength(1);
      expect(readWith(db, false, { since: now - 500 }, now).runs).toHaveLength(2);
      expect(statusCommand(env, ["--metrics"])).toBe([
        "peer-open peer builder sample",
        "run - peer-open running in=10 out=20 cost=unknown",
        "run - peer-old done in=10 out=20 cost=$1.23",
      ].join("\n"));
      expect(statusCommand(env, ["--all", "--metrics"])).toContain("peer-old peer builder sample (ended)");
      expect(statusCommand(env, ["--all", "--metrics"])).toContain("peer-old old");
      expect(() => statusCommand(env, ["--invalid"])).toThrow("usage: status");
    } finally {
      db.close();
    }
  });

  it("only flags an idle farm after a real event and honors configured minutes", () => {
    const db = openDb(ws.dbPath());
    try {
      expect(read(db, false, 600_001).needs_you).toEqual([]);
      db.exec("INSERT INTO agent (name, role, started_ms) VALUES ('cos', 'cos', 1)");
      expect(read(db, false, 600_000).needs_you).toEqual([]);
      expect(render(read(db, false, 600_001))).toContain("needs you: no worker live and no event for 10 min");
      db.prepare("INSERT INTO setting VALUES (?, '0')").run(IDLE_SETTING);
      expect(read(db, false, 60_001).needs_you).toEqual(["no worker live and no event for 1 min"]);
      db.exec("INSERT INTO agent (name, role, started_ms) VALUES ('lead', 'lead', 1)");
      expect(read(db, false, 600_001).needs_you).toEqual([]);
    } finally {
      db.close();
    }
  });
});
