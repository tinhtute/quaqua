import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HarnessDriver, type Hook, type Usage } from "./base.js";
import { count, excludeFromGit, json, object, readOptional, writeAtomic } from "./shared.js";

const HOOK_REL = ".qq/pi-gate.ts";

function hookSource(gate: string, allow: string): string {
  const env = allow === "" ? ""
    : `if (process.env.PI_CONFIRM_GUARD_ALLOW === undefined) process.env.PI_CONFIRM_GUARD_ALLOW = ${JSON.stringify(allow)};\n`;
  return `// Written by quaqua (driver pi). Do not edit.
import { spawnSync } from "node:child_process";
${env}const GATE = ${JSON.stringify(gate)};
export default function (pi: any) {
	pi.on("tool_call", async (event: any) => {
		if (event.toolName !== "bash") return undefined;
		const command = String(event.input?.command ?? "");
		const payload = JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: process.cwd() });
		const r = spawnSync(GATE, ["gate"], { input: payload, encoding: "utf8" });
		if (!r.error && r.status === 0) return undefined;
		return { block: true, reason: String(r.stderr || "Blocked by quaqua gate.").trim() };
	});
}
`;
}

export class Pi extends HarnessDriver {
  harness(): string { return "pi"; }
  herdrKind(): string { return "pi"; }
  override errorShape(): "pi" { return "pi"; }
  launchArgs(model: string, effort?: string | null): string[] {
    return ["--model", model, ...(effort == null ? [] : ["--thinking", effort]), "-e", HOOK_REL];
  }
  override launchNeedsHook(): boolean { return true; }
  override resumeArgs(session: string): string[] { return ["--session", session]; }
  override stopSequences(): string[][] { return [["esc"], ["ctrl+c"], ["esc", "esc"], ["ctrl+c", "ctrl+c"]]; }
  override installHook(worktree: string, gate: string, confirmGuardAllow = ""): Hook {
    const path = join(worktree, HOOK_REL);
    const want = hookSource(gate, confirmGuardAllow);
    excludeFromGit(worktree, HOOK_REL);
    if (readOptional(path) !== want) writeAtomic(path, want);
    return { path };
  }
  override usage(sessionFile: string): Usage | null {
    const out: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
    let seen = false;
    for (const line of readFileSync(sessionFile, "utf8").split("\n")) {
      const message = object(object(json(line))?.message);
      if (message?.role !== "assistant" || !Object.hasOwn(message, "usage")) continue;
      seen = true;
      const usage = object(message.usage);
      out.input += count(usage?.input);
      out.output += count(usage?.output);
      out.cacheRead += count(usage?.cacheRead);
      out.cacheWrite += count(usage?.cacheWrite);
      const total = object(usage?.cost)?.total;
      out.costUsd = out.costUsd !== null && typeof total === "number" ? out.costUsd + total : null;
    }
    return seen ? out : null;
  }
}
