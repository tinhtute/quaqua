import { randomUUID } from "node:crypto";
import { linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MARKER = "Stub: quaqua watchdog";

export type ProviderError = { kind: "retryable" | "fatal"; cause: string };

export function resumeCap(error: ProviderError, harnessExhausted: boolean, retryMax: number): number {
  if (error.kind === "retryable") return harnessExhausted ? 1 : retryMax;
  return error.cause === "api-error" ? 1 : 0;
}

export function writeDeathStub(runs: string, name: string, exit: number, tail: string): void {
  if (exit !== 7 && exit !== 8) return;
  const cause = exit === 7
    ? "provider error (resumes spent or not allowed)"
    : "the agent is gone without an end record";
  const body = `Outcome: BLOCKED
## Changes
none recorded: the worker died before it wrote a report.
## Verify
not run.
## Risks
Watchdog exit ${exit} for ${name}: ${cause}. The worktree may hold unreported work.

${tail}
## Lessons
none

${MARKER}
`;
  const dest = join(runs, `${name}.md`);
  const tmp = join(runs, `.${name}.stub.${process.pid}.${randomUUID()}`);
  try {
    writeFileSync(tmp, body, { flag: "wx" });
  } catch {
    return;
  }
  try { linkSync(tmp, dest); } catch { /* best effort */ }
  try { unlinkSync(tmp); } catch { /* best effort */ }
}

export function clearStub(runs: string, name: string): void {
  const path = join(runs, `${name}.md`);
  try {
    if (readFileSync(path, "utf8").split(/\r?\n/).includes(MARKER)) unlinkSync(path);
  } catch { /* best effort */ }
}
