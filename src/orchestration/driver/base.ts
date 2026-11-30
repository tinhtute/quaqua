import { fenceFor, type Fence } from "../../governance/authority/policy.js";
import type { Driver } from "../../governance/config/index.js";

export type ErrorShape = "claude" | "pi" | "agy" | "opencode";
export function parseErrorShape(name: string | null): ErrorShape | null {
  return name === "claude" || name === "pi" || name === "agy" || name === "opencode" ? name : null;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number | null;
}

export interface Hook { path: string }

export abstract class HarnessDriver {
  abstract harness(): string;
  abstract herdrKind(): string;
  abstract launchArgs(model: string, effort?: string | null): string[];
  resumeArgs(_session: string): string[] | null { return null; }
  driver(): Driver { return "native"; }
  fence(): Fence { return fenceFor(this.driver()); }
  stopKeys(): string[] {
    return this.stopSequences().find((seq) => seq.every((key) => !key.includes("ctrl+c"))) ?? [];
  }
  errorShape(): ErrorShape | null { return null; }
  trustsFolderDialog(): boolean { return false; }
  stopSequences(): string[][] { return []; }
  installHook(_worktree: string, _gate: string, _confirmGuardAllow?: string): Hook | null { return null; }
  /** True when `launchArgs` names the installed hook file, so a missing hook stops the harness at boot. */
  launchNeedsHook(): boolean { return false; }
  usage(_sessionFile: string): Usage | null { return null; }
}
