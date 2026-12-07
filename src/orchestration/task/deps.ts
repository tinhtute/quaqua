import type { Harness } from "../../governance/config/index.js";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import type { HerdrClient } from "../herdr/index.js";

export type ErrorShape = "claude" | "pi" | "agy" | "opencode";

export interface SpawnDriver {
  harness: string;
  herdrKind: string;
  trustsFolderDialog: boolean;
  launchArgs(model: string, effort: string | null): readonly string[];
}

export interface SpawnDeps {
  resolve(harness: Harness): SpawnDriver | undefined;
  codeLookupArgs(driver: SpawnDriver, root: string, home: string): readonly string[] | undefined;
}

export interface SpawnCommandDeps extends SpawnDeps {
  /** `workspace` is the runs dir's parent, which owns the gate script the hook runs. */
  installHook(harness: string, worktree: string, workspace: string, confirmGuardAllow: string): void | Promise<void>;
  checkReviewPair(db: DatabaseSync, builder: string, reviewer: string): void;
  farmId(runsDir: string): string | null | undefined;
  /**
   * Places one pane and reports its progress. `onMove` is called for every move that lands, before
   * the next step can throw, so the caller can follow a pane that is renumbered by a move.
   */
  arrangePane(herdr: HerdrClient, db: DatabaseSync, farm: string | null | undefined, pane: string, fresh: boolean,
    onMove?: (old: string, now: string) => void):
    Promise<{ moved: readonly (readonly [string, string])[]; unplaced: readonly string[] }>;
}

export interface CleanupRunDeps {
  stopKeys(harness: Harness): readonly string[] | undefined;
  openSpawned(db: DatabaseSync, herdr: HerdrClient, name: string, nowMs: number): Promise<string | null | undefined>;
  closeRun(db: DatabaseSync, workflow: string, outcome: "cleaned_up", nowMs: number): void | Promise<void>;
}

export interface GridPane {
  id: string;
  role?: string | null;
  owner?: string | null;
  farm?: string | null;
}

export interface GridPaneOps {
  panes(): Promise<readonly GridPane[]>;
  closePane(id: string): Promise<void>;
}

export interface GridScope {
  owner?: string | null;
  farm?: string | null;
}

export interface GridCleanupDeps<Ops extends GridPaneOps, Scope extends GridScope> {
  HerdrPanes: new (herdr: HerdrClient) => Ops;
  scopeFromRunsDir(runsDir: string): Scope;
  acquire(ops: Ops, repo: string, scope: Scope, lockDir: string): Promise<string>;
  reconcile(ops: Ops, db: DatabaseSync, scope: Scope): Promise<{ kind: "close"; id: string }[]>;
}
