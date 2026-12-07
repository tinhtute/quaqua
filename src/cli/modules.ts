import path from "node:path";
import type { DatabaseSync } from "../core/db/sqlite.js";
import { install as installAuditor } from "../monitoring/auditor/index.js";
import { INSTALL as installAuthority } from "../governance/authority/index.js";
import { checkOrchestration } from "../governance/authority/policy.js";
import { install as installBacklog } from "../workspace/backlog/verbs.js";
import { INSTALL as installBus } from "../workspace/bus/index.js";
import { installConfig, type CheckConfigWrite } from "../governance/config/verbs.js";
import type { Harness } from "../governance/config/index.js";
import type { DaemonHost } from "../core/contracts/index.js";
import { Daemon, daemonCmd } from "../daemon/index.js";
import { defaultRunsDir } from "../core/db/path.js";
import {
  lookupArgs,
  Registry as DriverRegistry,
  type HarnessDriver,
} from "../orchestration/driver/index.js";
import {
  acquire as gridAcquire,
  arrange as gridArrange,
  deferredStatuses,
  HerdrPanes,
  installGrid,
  reconcile as gridReconcile,
  scopeFromRunsDir,
} from "../orchestration/grid/index.js";
import { CliHerdr, type HerdrClient } from "../orchestration/herdr/index.js";
import {
  cliPanes,
  farmOf,
  INSTALL as installIdentity,
  sessionRetag,
} from "../governance/identity/index.js";
import { installInit } from "../governance/init/index.js";
import { install as installKb, prepareCodeLookup } from "../workspace/kb/index.js";
import { installMemory } from "../governance/memory/index.js";
import { installMcp } from "../daemon/mcp/index.js";
import {
  INSTALL as installMerge,
  protectedInteg,
  resolve as resolveGitRef,
  run as runMerge,
} from "../orchestration/merge/index.js";
import { install as installPlaybook } from "../workspace/playbook/index.js";
import { captureClosed, openSpawned } from "../orchestration/run/capture.js";
import { close as closeRun, INSTALL as installRun, open as openRun } from "../orchestration/run/index.js";
import { install as installSkills } from "../workspace/skills/index.js";
import { install as installSource } from "../workspace/source/index.js";
import { INSTALL as installStatus } from "../monitoring/status/index.js";
import { install as installSupervisor } from "../monitoring/supervisor/index.js";
import { register as registerCleanup } from "../orchestration/task/cleanup.js";
import { INSTALL as installTaskCreate } from "../orchestration/task/create.js";
import type {
  CleanupRunDeps,
  ErrorShape,
  SpawnCommandDeps,
  SpawnDriver,
} from "../orchestration/task/deps.js";
import { gateScript } from "../orchestration/task/gate_hook.js";
import { settle as settleTask, unverifiedParents } from "../orchestration/task/graph.js";
import {
  registerPipeline,
  registerPipelineCli,
  type PipelineDeps,
} from "../orchestration/task/pipeline_io.js";
import { installPrompt, type PromptDeps } from "../orchestration/task/prompt.js";
import { disputes, parseVerdict, verdictAsk } from "../orchestration/task/report_contract.js";
import { checkReviewPair } from "../orchestration/task/review_pair.js";
import { spawn as spawnWorker } from "../orchestration/task/spawn.js";
import {
  existingPane,
  leadSpawnCli,
  spawnPlaced,
  workerSpawnCli,
} from "../orchestration/task/spawn_cmd.js";
import { clearStub, resumeCap, writeDeathStub } from "../orchestration/task/watchdog.js";
import { registerWorkerFlow, type WorkerDeps } from "../orchestration/task/worker_io.js";
import { INSTALL as installTranscripts } from "../monitoring/transcripts/index.js";
import { INSTALL as installUp } from "../orchestration/up/index.js";
import {
  CliError,
  coreCommands,
  EXIT_USAGE,
  Registry,
  VERSION,
  type CliEnv,
  type Install,
} from "./index.js";

const drivers = DriverRegistry.native();

function toSpawnDriver(driver: HarnessDriver): SpawnDriver {
  return {
    harness: driver.harness(),
    herdrKind: driver.herdrKind(),
    trustsFolderDialog: driver.trustsFolderDialog(),
    launchArgs: (model, effort) => driver.launchArgs(model, effort),
  };
}

function resolveDriver(harness: Harness): HarnessDriver | undefined {
  return drivers.resolve(harness) ?? undefined;
}

const checkConfigWrite: CheckConfigWrite = (db: DatabaseSync, caller: string): string | null => {
  const decision = checkOrchestration(db, caller, "config_write", "fenced");
  return decision.kind === "allowed" ? null : decision.refusal.reason;
};

const retagSession = (pane: string, cwd: string, workspace: string): Promise<unknown> =>
  sessionRetag(cliPanes(), pane, cwd, workspace);

const retagInitWorkspace = async (workspace: string): Promise<"skipped" | "tagged"> => {
  const pane = process.env.HERDR_PANE_ID;
  if (!pane) return "skipped";
  const res = await sessionRetag(cliPanes(), pane, workspace, workspace);
  return res?.kind === "tagged" ? "tagged" : "skipped";
};

export function createSpawnCommandDeps(): SpawnCommandDeps {
  return {
    resolve(harness: Harness): SpawnDriver | undefined {
      const driver = resolveDriver(harness);
      return driver ? toSpawnDriver(driver) : undefined;
    },
    codeLookupArgs(driver: SpawnDriver, root: string, home: string): readonly string[] | undefined {
      const resolved = drivers.get(driver.harness);
      if (!resolved) return undefined;
      const launch = prepareCodeLookup(root, home);
      if (!launch) return undefined;
      const args = lookupArgs(resolved, launch);
      return args.length > 0 ? args : undefined;
    },
    installHook(harnessName: string, worktree: string, workspace: string, confirmGuardAllow: string): void {
      const driver = drivers.get(harnessName);
      if (!driver) return;
      // The gate lives in the workspace, not the worktree: a worker may be spawned
      // on a repository that has no `scripts/hooks` directory at all.
      driver.installHook(worktree, gateScript(workspace), confirmGuardAllow);
    },
    checkReviewPair,
    farmId(runsDir: string): string | null {
      const parent = path.dirname(runsDir);
      return parent && parent !== runsDir ? farmOf(parent) : null;
    },
    arrangePane(herdr: HerdrClient, db: DatabaseSync, farm: string | null | undefined, pane: string, fresh: boolean,
      onMove?: (old: string, now: string) => void) {
      return gridArrange(
        new HerdrPanes(herdr),
        farm ?? undefined,
        { panes: [pane] },
        fresh ? [] : deferredStatuses(db),
        onMove,
      );
    },
  };
}

const spawnCommandDeps = createSpawnCommandDeps();

const cleanupRunDeps: CleanupRunDeps = {
  stopKeys(harness: Harness): readonly string[] | undefined {
    const driver = resolveDriver(harness);
    return driver ? driver.stopSequences().flat() : undefined;
  },
  openSpawned,
  closeRun(db: DatabaseSync, workflow: string, outcome: "cleaned_up", nowMs: number): void {
    closeRun(db, workflow, outcome, null, nowMs);
  },
};

const gridCleanupDeps = {
  HerdrPanes,
  scopeFromRunsDir,
  acquire: gridAcquire,
  reconcile: gridReconcile,
};

const promptDeps: PromptDeps = {
  resumeCap(error, exhausted, retryMax) {
    return resumeCap({ kind: error.kind, cause: error.reason }, exhausted, retryMax);
  },
  errorShape(harness: Harness): ErrorShape | undefined {
    const shape = resolveDriver(harness)?.errorShape();
    return shape === "claude" || shape === "pi" || shape === "agy" || shape === "opencode"
      ? shape
      : undefined;
  },
  clearStub,
  writeDeathStub,
};

const taskGraph = {
  unverifiedParents,
  settle: settleTask,
};

const reviewContract = {
  disputes,
  parseVerdict,
  verdictAsk,
};

function isFullDaemon(daemon: DaemonHost | undefined): daemon is Daemon {
  return daemon instanceof Daemon;
}

const installWorkerFlow: Install = (_registry, daemon) => {
  if (!isFullDaemon(daemon)) return;
  const deps: WorkerDeps = {
    herdr: daemon.herdr(),
    runsDir: daemon.runsDir(),
    graph: taskGraph,
    spawn(db, spec, now) {
      return spawnWorker(db, daemon.herdr(), spawnCommandDeps, spec, now);
    },
    acquirePane(repo, runsDir) {
      return gridAcquire(new HerdrPanes(daemon.herdr()), repo, scopeFromRunsDir(runsDir), runsDir);
    },
    openRun(db, run) {
      openRun(db, run);
    },
    closeRun,
    captureClosed(journal, dbPath, id) {
      return captureClosed(journal, daemon.herdr(), drivers, dbPath, id);
    },
  };
  registerWorkerFlow(daemon, deps);
};

const installPipeline: Install = (registry, daemon) => {
  registerPipelineCli(registry);
  installMerge(registry, daemon);
  if (!isFullDaemon(daemon)) return;
  const deps: PipelineDeps = {
    herdr: daemon.herdr(),
    runsDir: daemon.runsDir(),
    graph: taskGraph,
    review: reviewContract,
    watch(workflow, filePath) {
      daemon.watchReport(workflow, filePath);
    },
    async existingPane(name) {
      return (await existingPane(daemon.herdr(), name)) ?? null;
    },
    spawnPlaced(db, anchor, worker) {
      return spawnPlaced(
        {
          db,
          herdr: daemon.herdr(),
          deps: spawnCommandDeps,
          runsDir: daemon.runsDir(),
          anchor,
          nowMs: Date.now(),
        },
        {
          ...worker,
          recordBase: worker.recordBase ?? undefined,
        },
      );
    },
    resolveRef: resolveGitRef,
    protectedInteg,
    merge: runMerge,
  };
  registerPipeline(daemon, deps);
};

/**
 * Every engine module's install hook (22 entries).
 */
export const MODULES: readonly Install[] = [
  installWorkerFlow,
  installTaskCreate,
  installBus,
  installConfig(checkConfigWrite),
  installAuthority,
  installPipeline,
  installPrompt(
    promptDeps,
    workerSpawnCli(spawnCommandDeps),
    (daemon) => registerCleanup(daemon, gridCleanupDeps, cleanupRunDeps),
  ),
  installGrid(leadSpawnCli(spawnCommandDeps)),
  installStatus,
  installPlaybook,
  installMemory(retagSession),
  installTranscripts,
  installIdentity,
  installInit(retagInitWorkspace),
  installAuditor,
  installRun,
  installSkills,
  installKb,
  installBacklog,
  installSource,
  installSupervisor,
  installUp,
];

/**
 * Builds the full CLI registry and daemon with all core commands and all 22 MODULES installed.
 */
export function assemble(env: CliEnv, herdr: HerdrClient = new CliHerdr()): {
  registry: Registry;
  daemon: Daemon;
} {
  const registry = new Registry();
  for (const cmd of coreCommands()) {
    registry.register(cmd);
  }
  registry.register({
    name: "daemon",
    help: "daemon [install [--dry-run] | start | stop | status]: run or manage the workspace daemon",
    run: async (runEnv, args) => {
      const res = await daemonCmd(runEnv.runsDir, args, () => assemble(runEnv, herdr).daemon);
      if (res.exitCode !== 0) {
        throw new CliError(
          res.exitCode === 2 ? EXIT_USAGE : res.exitCode,
          res.stderr.trim() || `daemon exited ${res.exitCode}`,
        );
      }
      return res.stdout.trimEnd();
    },
  });

  const daemon = Daemon.new(env.runsDir, { herdr });
  for (const install of MODULES) {
    install(registry, daemon);
  }
  installMcp(registry, daemon);
  return { registry, daemon };
}

/** Full CLI entry point for the `quaqua` binary. */
export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  if (argv[0] === "--version" || argv[0] === "-V") {
    console.log(`quaqua ${VERSION}`);
    return 0;
  }
  const env: CliEnv = { runsDir: defaultRunsDir() };
  try {
    const { registry } = assemble(env);
    return await registry.dispatch(env, argv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`quaqua: ${msg}`);
    return 1;
  }
}
