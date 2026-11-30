import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "../src/core/db/sqlite.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createSpawnCommandDeps } from "../src/cli/modules.js";
import { seed } from "../src/governance/config/index.js";
import { openDb } from "../src/core/db/index.js";
import { FakeHerdr } from "../src/orchestration/herdr/index.js";
import { TestWorkspace } from "./testkit/index.js";
import { gateScript } from "../src/orchestration/task/gate_hook.js";
import { runWorker, type Ctx } from "../src/orchestration/task/spawn_cmd.js";
import type { WorkerSpawned } from "../src/orchestration/task/spawn_cmd.js";

const fixture = readFileSync(new URL("./fixtures/team.toml", import.meta.url), "utf8");
const TEMPLATE_GATE = new URL("../templates/workspace/scripts/hooks/herdr-gate.sh", import.meta.url).pathname;
const ENGINE = new URL("../src/main.ts", import.meta.url).pathname;

const ALLOWED = { tool_name: "Bash", tool_input: { command: "git status" } };
const REFUSED = { tool_name: "Bash", tool_input: { command: "git push origin main" } };

let ws: TestWorkspace, db: DatabaseSync, herdr: FakeHerdr, ctx: Ctx, repo: string, workspace: string;
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

beforeEach(() => {
  ws = new TestWorkspace("gate-hook");
  workspace = ws.root;
  // The workspace as `quaqua init` leaves it: the gate shim is installed here,
  // and the repositories spawned from it are not initialised workspaces.
  mkdirSync(path.join(workspace, "scripts", "hooks"), { recursive: true });
  copyFileSync(TEMPLATE_GATE, path.join(workspace, "scripts", "hooks", "herdr-gate.sh"));
  process.env.QUAQUA_HOME = workspace;
  db = openDb(ws.dbPath());
  seed(db, fixture);
  repo = path.join(workspace, "example");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("-c", "user.email=tests@example.invalid", "-c", "user.name=Test", "commit", "-qm", "base", "--allow-empty");
  herdr = new FakeHerdr();
  const start = herdr.agentStart.bind(herdr);
  vi.spyOn(herdr, "agentStart").mockImplementation(async (name, ...args) => {
    const reply = await start(name, ...args);
    if (reply.ok) herdr.setStatus(name, "idle");
    return reply;
  });
  ctx = {
    db, herdr, runsDir: ws.runsDir(), anchor: herdr.seedPane("main"), nowMs: 1000,
    // installHook stays the real one: it is what this file verifies.
    deps: {
      ...createSpawnCommandDeps(),
      farmId: () => "farm",
      arrangePane: async () => ({ moved: [], unplaced: [] }),
    },
  };
});
afterEach(() => {
  delete process.env.QUAQUA_HOME;
  db.close();
  ws.cleanup();
  vi.restoreAllMocks();
});

/** The engine's own CLI as `quaqua gate`: what the workspace shim execs. */
const binDir = () => {
  const dir = path.join(ws.root, "bin");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "quaqua");
  writeFileSync(file, `#!/bin/sh\nexec bun '${ENGINE}' "$@"\n`, { mode: 0o755 });
  return file;
};

const claudeCommand = (worktree: string): string => {
  const settings = JSON.parse(readFileSync(path.join(worktree, ".claude/settings.local.json"), "utf8"));
  const commands: string[] = settings.hooks.PreToolUse.flatMap((group: { hooks: { command: string }[] }) => group.hooks)
    .map((hook: { command: string }) => hook.command)
    .filter((command: string) => command.endsWith("# qq-gate"));
  expect(commands.length).toBe(1);
  return commands[0]!;
};

const piGate = (worktree: string): string => {
  const source = readFileSync(path.join(worktree, ".qq", "pi-gate.ts"), "utf8");
  const gate = /^const GATE = (.+);$/m.exec(source)?.[1];
  expect(gate).toBeDefined();
  return JSON.parse(gate!);
};

describe("gateScript", () => {
  it("prefers the workspace's installed shim and falls back to an engine checkout", () => {
    const shim = path.join(workspace, "scripts", "hooks", "herdr-gate.sh");
    expect(gateScript(workspace)).toBe(shim);
    const engine = path.join(ws.root, "engine");
    const template = path.join(engine, "templates", "workspace", "scripts", "hooks", "herdr-gate.sh");
    mkdirSync(path.dirname(template), { recursive: true });
    copyFileSync(TEMPLATE_GATE, template);
    expect(gateScript(engine)).toBe(template);
  });
  it("refuses to name a gate that does not exist", () => {
    const empty = path.join(ws.root, "empty");
    mkdirSync(empty, { recursive: true });
    expect(() => gateScript(empty)).toThrow(/herdr-gate\.sh is missing: run `quaqua init`/);
  });
});

describe("the worker fence on a repository that is not a workspace", () => {
  it("installs a gate that exists and runs for the claude and the pi harness", async () => {
    expect(existsSync(path.join(repo, "scripts"))).toBe(false);
    const claude = await runWorker(ctx, ["ni-one", "ni", repo]) as WorkerSpawned;
    const pi = await runWorker(ctx, ["sude-one", "sude", repo]) as WorkerSpawned;
    const shim = path.join(workspace, "scripts", "hooks", "herdr-gate.sh");
    for (const placed of [claude, pi]) {
      expect(placed.worktree).not.toBe(repo);
      expect(existsSync(path.join(placed.worktree, "scripts"))).toBe(false);
    }
    const env = { ...process.env, QUAQUA_BIN: binDir(), QUAQUA_HOME: workspace };
    const claudeRun = (payload: unknown) => spawnSync("sh", ["-c", claudeCommand(claude.worktree)], {
      input: JSON.stringify({ ...(payload as object), cwd: claude.worktree }), env,
    });
    const piRun = (payload: unknown) => spawnSync(piGate(pi.worktree), ["gate"], {
      input: JSON.stringify({ ...(payload as object), cwd: pi.worktree }), env,
    });
    for (const [harness, run] of [["claude", claudeRun], ["pi", piRun]] as const) {
      const allowed = run(ALLOWED);
      expect(allowed.status, `${harness} git status: ${allowed.stderr}`).toBe(0);
      const refused = run(REFUSED);
      expect(refused.status, `${harness} git push: ${refused.stderr}`).toBe(2);
      expect(String(refused.stderr)).not.toBe("");
    }
    // Both harnesses run the workspace's own gate, which exists here and refuses nothing it should allow.
    expect(claudeCommand(claude.worktree)).toContain(shim);
    expect(piGate(pi.worktree)).toBe(shim);
    expect(existsSync(shim)).toBe(true);
  });

  it("still refuses when the binary behind the shim is missing", async () => {
    const pi = await runWorker(ctx, ["sude-one", "sude", repo]) as WorkerSpawned;
    const env = { ...process.env, QUAQUA_BIN: path.join(ws.root, "missing-binary"), QUAQUA_HOME: workspace };
    const run = (payload: unknown) => spawnSync(piGate(pi.worktree), ["gate"], {
      input: JSON.stringify({ ...(payload as object), cwd: pi.worktree }), env,
    });
    expect(run(ALLOWED).status).toBe(0);
    expect(run(REFUSED).status).toBe(2);
  });
});
