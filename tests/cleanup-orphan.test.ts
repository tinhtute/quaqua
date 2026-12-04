import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "../src/core/db/sqlite.js";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { openDb } from "../src/core/db/index.js";
import { FakeHerdr, type HerdrClient } from "../src/orchestration/herdr/index.js";
import { cleanupLead, workerCleanupVerb } from "../src/orchestration/task/cleanup.js";
import type { CleanupRunDeps, GridPane } from "../src/orchestration/task/deps.js";
import { TestWorkspace } from "./testkit/index.js";

const NAME = "sude-orphan", REPORT = "Outcome: COMPLETE\n## Lessons\nnone\n";
let ws: TestWorkspace, repo: string, runs: string;
const deps: CleanupRunDeps = {
  openSpawned: async () => undefined, closeRun: () => {}, stopKeys: () => ["escape"],
};
beforeEach(() => {
  ws = new TestWorkspace("cleanup-orphan");
  runs = ws.runsDir();
  repo = path.join(ws.root, "engine");
  fs.mkdirSync(repo);
  fs.mkdirSync(path.join(ws.root, "memory"));
  fs.mkdirSync(path.join(ws.root, "projects"));
});
afterEach(() => ws.cleanup());

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function gitRepo(dir = repo): void {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base", "--allow-empty");
}
const project = (db: DatabaseSync, slug: string, dir: string) =>
  Number(db.prepare("INSERT INTO project(slug,repo_path,created_ms) VALUES (?,?,1)").run(slug, dir).lastInsertRowid);
const record = (dir = repo) => fs.writeFileSync(path.join(runs, `${NAME}.repo`), dir + "\n");
const worktreeOf = () => path.join(ws.root, ".wt", NAME);
const leadTreeOf = () => path.join(ws.root, ".wt", "engine-lead");

class Panes {
  constructor(private readonly herdr: HerdrClient, private readonly known: GridPane[] = []) {}
  async panes() {
    const reply = await this.herdr.paneList();
    const raw = JSON.parse(reply.body).result.panes as { pane_id: string }[];
    return raw.map(({ pane_id }) => this.known.find((p) => p.id === pane_id) ?? { id: pane_id });
  }
  async closePane(id: string) {
    if (!(await this.herdr.paneClose(id)).ok) throw new Error("could not close");
  }
}
const clean = (db: DatabaseSync, herdr: HerdrClient, allowDirty = false) =>
  workerCleanupVerb(db, new Panes(herdr), herdr, {}, runs, NAME, allowDirty, deps, 12);

it("cleans a worker whose worktree, branch and agent row are gone but whose spawn record names the repo", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    gitRepo();
    project(db, "engine", repo);
    record();
    fs.writeFileSync(path.join(runs, `.${NAME}.elapsed`), "1");
    fs.writeFileSync(path.join(runs, `${NAME}.md`), REPORT);
    await expect(clean(db, herdr)).resolves.toMatchObject({
      cleaned: NAME, journal: expect.stringContaining(`cleanup: COMPLETE`), journal_skipped: null,
    });
    expect(fs.existsSync(path.join(runs, `${NAME}.repo`))).toBe(false);
    expect(fs.existsSync(path.join(runs, `.${NAME}.elapsed`))).toBe(false);
    // The record is gone with the worker, so a second cleanup is a refusal again, not a fake success.
    await expect(clean(db, herdr)).rejects.toMatchObject({ code: "no_project" });
  } finally { db.close(); }
});

it("cleans a worker orphan that left only a worktree, refusing it while dirty", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    gitRepo();
    project(db, "engine", repo);
    record();
    git(repo, "worktree", "add", "-b", `quaqua/${NAME}`, worktreeOf());
    const tree = worktreeOf();
    fs.writeFileSync(path.join(tree, "draft"), "work");
    await expect(clean(db, herdr)).rejects.toThrow("dirty (pass --allow-dirty to discard): draft");
    expect(fs.existsSync(path.join(tree, "draft"))).toBe(true);
    await expect(clean(db, herdr, true)).resolves.toMatchObject({ cleaned: NAME });
    expect(fs.existsSync(worktreeOf())).toBe(false);
  } finally { db.close(); }
});

it("closes the leftover pane of a worker orphan through its recorded repo", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    gitRepo();
    project(db, "engine", repo);
    record();
    const pane = herdr.seedPane("main");
    await herdr.agentStart(NAME, "pi", pane, 1000);
    expect(db.prepare("SELECT 1 FROM agent WHERE name = ?").get(NAME)).toBeUndefined();
    await expect(clean(db, herdr)).resolves.toMatchObject({ cleaned: NAME });
    expect(await new Panes(herdr).panes()).toEqual([]);
  } finally { db.close(); }
});

it("refuses a spawn record that names a path outside every registered project", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  const outside = path.join(ws.root, "outside");
  const worktree = worktreeOf();
  try {
    fs.mkdirSync(outside);
    gitRepo(outside);
    git(outside, "worktree", "add", "-b", `quaqua/${NAME}`, worktree);
    record(outside);
    await expect(clean(db, herdr)).rejects.toMatchObject({ code: "no_project" });
    expect(fs.existsSync(worktree)).toBe(true);
    expect(git(outside, "rev-parse", `quaqua/${NAME}`)).toBeTruthy();
  } finally { db.close(); }
});

const row = (db: DatabaseSync, name: string, pane: string | null, projectId?: number, role = "peer") =>
  db.prepare("INSERT INTO agent(name,role,pane_id,project_id,started_ms) VALUES (?,?,?,?,1)")
    .run(name, role, pane, projectId ?? null);
const stuck = (pane: string) => ({ panes: async () => [{ id: pane }], closePane: async () => {} });

it("keeps the spawn record while a failed orphan cleanup still has a pane, so it can be retried", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    gitRepo();
    project(db, "engine", repo);
    record();
    const pane = herdr.seedPane("main");
    await herdr.agentStart(NAME, "pi", pane, 1000);
    await expect(workerCleanupVerb(db, stuck(pane), herdr, {}, runs, NAME, false, deps, 12))
      .rejects.toThrow("not cleaned, still present");
    expect(fs.existsSync(path.join(runs, `${NAME}.repo`))).toBe(true);
    await expect(clean(db, herdr)).resolves.toMatchObject({ cleaned: NAME });
    expect(await new Panes(herdr).panes()).toEqual([]);
  } finally { db.close(); }
});

it("keeps the spawn record when the agent-row orphan path fails, so it can be retried", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    const pane = herdr.seedPane("main");
    await herdr.agentStart(NAME, "pi", pane, 1000);
    row(db, NAME, pane);
    record();
    await expect(workerCleanupVerb(db, stuck(pane), herdr, {}, runs, NAME, false, deps, 12))
      .rejects.toThrow("not cleaned, still present");
    expect(fs.existsSync(path.join(runs, `${NAME}.repo`))).toBe(true);
    await expect(clean(db, herdr)).resolves.toMatchObject({ cleaned: NAME });
  } finally { db.close(); }
});

it("refuses a record whose repo holds a worktree this worker did not create", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    gitRepo();
    project(db, "engine", repo);
    record();
    git(repo, "worktree", "add", "-b", "quaqua/sude-other", worktreeOf());
    await expect(clean(db, herdr)).rejects.toThrow("not on branch quaqua/sude-orphan");
    expect(fs.existsSync(worktreeOf())).toBe(true);
    expect(fs.existsSync(path.join(runs, `${NAME}.repo`))).toBe(true);
  } finally { db.close(); }
});

it("cleans under the real repo path when an alias project row matches the record first", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    gitRepo();
    const aliasDir = path.join(ws.root, "alias");
    fs.mkdirSync(aliasDir);
    fs.symlinkSync(repo, path.join(aliasDir, "engine-link"));
    project(db, "alias", path.join(aliasDir, "engine-link"));
    project(db, "engine", repo);
    record();
    git(repo, "worktree", "add", "-b", `quaqua/${NAME}`, worktreeOf());
    await expect(clean(db, herdr)).resolves.toMatchObject({ cleaned: NAME });
    expect(fs.existsSync(worktreeOf())).toBe(false);
  } finally { db.close(); }
});

it("refuses a Lead orphan whose name is open in another project", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  const leadTree = leadTreeOf();
  try {
    gitRepo();
    project(db, "engine", repo);
    const other = project(db, "other", repo);
    git(repo, "worktree", "add", "-b", "quaqua/engine-integ", leadTree);
    const pane = herdr.seedPane("main");
    row(db, "engine-lead", pane, other, "lead");
    await expect(cleanupLead(db, new Panes(herdr), {}, "engine", 12)).rejects.toThrow(/open outside project 'engine'/);
    expect(fs.existsSync(leadTree)).toBe(true);
    expect(db.prepare("SELECT ended_ms FROM agent WHERE name = 'engine-lead'").get()?.ended_ms).toBeNull();
  } finally { db.close(); }
});

it("cleans as before when the project repo is gone but a Lead trace is left", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  const gone = path.join(ws.root, "gone"), leadTree = leadTreeOf();
  try {
    project(db, "engine", gone);
    fs.mkdirSync(leadTree, { recursive: true });
    await expect(cleanupLead(db, new Panes(herdr), {}, "engine", 12)).resolves.toBeUndefined();
  } finally { db.close(); }
});

it("still refuses a worker name with no agent row and no trace", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  try {
    gitRepo();
    project(db, "engine", repo);
    await expect(clean(db, herdr)).rejects.toMatchObject({ code: "no_project" });
  } finally { db.close(); }
});

it("cleans a Lead that left a worktree but has no agent row", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  const leadTree = leadTreeOf();
  try {
    gitRepo();
    project(db, "engine", repo);
    git(repo, "worktree", "add", "-b", "quaqua/engine-integ", leadTree);
    expect(db.prepare("SELECT 1 FROM agent WHERE role = 'lead'").get()).toBeUndefined();
    await cleanupLead(db, new Panes(herdr), {}, "engine", 12);
    expect(fs.existsSync(leadTree)).toBe(false);
  } finally { db.close(); }
});

it("refuses a Lead orphan whose leftover worktree is dirty", async () => {
  const db = openDb(path.join(runs, "qq.db")), herdr = new FakeHerdr();
  const leadTree = leadTreeOf();
  try {
    gitRepo();
    project(db, "engine", repo);
    git(repo, "worktree", "add", "-b", "quaqua/engine-integ", leadTree);
    fs.writeFileSync(path.join(leadTree, "draft"), "work");
    await expect(cleanupLead(db, new Panes(herdr), {}, "engine", 12)).rejects.toThrow("dirty");
    expect(fs.existsSync(path.join(leadTree, "draft"))).toBe(true);
  } finally { db.close(); }
});
