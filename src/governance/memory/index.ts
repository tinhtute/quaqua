import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { CliError, type CliEnv, type Install } from "../../cli/index.js";
import { batchDecision, preDecision, screenLine } from "./caps.js";
import { compactHint, recordSession } from "./drift.js";
import { isEligibleWorkspace } from "./fence.js";
import { inboxCmd } from "./inbox.js";
import { renderStanding, STANDING_HEADER } from "./standing.js";
import { parse, readText, str } from "./text.js";

export * from "./caps.js";
export * from "./drift.js";
export { inboxAs, inboxCmd } from "./inbox.js";
export { renderStanding, STANDING_BUDGET, STANDING_HEADER } from "./standing.js";
export * as journal from "./journal.js";
export * as threat from "./threat.js";

export type SessionRetag = (pane: string, cwd: string, workspace: string) => Promise<unknown>;

export function installMemory(retag?: SessionRetag): Install {
  return (registry) => {
    registry.register({
      name: "memory",
      help: "memory hook pre|batch|session-start | memory scan (JSON verdict on stdin)",
      run: (env, args) => memoryCmdWith(env, args, stdinText, retag),
    });
    registry.register({
      name: "inbox",
      help: "inbox [--for NAME] [--peek] [--all] [--format plain|hook-ups|hook-stop]",
      run: inboxCmd,
    });
  };
}

export const INSTALL: Install = installMemory();

/** The verdict `quaqua memory scan` prints for one line: bounded text, or a refusal. */
export type ScreenVerdict = { ok: true; text: string } | { ok: false; reason: string };

/**
 * Screens one line for a memory file that is not itself capped
 * (`memory/corrections.md`): a secret is refused by name, a long line is cut to
 * `LINE_CAP`. The same rule the caps hook applies, so the two never disagree.
 */
export function screenMemoryLine(text: string): ScreenVerdict {
  try {
    return { ok: true, text: screenLine(text) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function stdinText(): string {
  if (process.stdin.isTTY) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(0));
  } catch {
    return "";
  }
}

export function memoryCmd(env: CliEnv, args: readonly string[]): Promise<string> {
  return memoryCmdWith(env, args, stdinText);
}

export async function memoryCmdWith(
  env: CliEnv,
  args: readonly string[],
  input: () => string,
  retag?: SessionRetag,
): Promise<string> {
  const mode = args[1];
  if (args.length === 1 && args[0] === "scan") {
    const verdict = screenMemoryLine(input());
    if (!verdict.ok) throw new CliError(1, `refused: ${verdict.reason}`);
    return JSON.stringify(verdict);
  }
  if (args.length !== 2 || args[0] !== "hook" ||
      (mode !== "pre" && mode !== "batch" && mode !== "session-start")) {
    throw new CliError(2, "usage: quaqua memory hook pre|batch|session-start | quaqua memory scan");
  }
  const text = input();
  if (mode === "session-start") {
    const pane = process.env.HERDR_PANE?.trim() || process.env.HERDR_PANE_ID?.trim();
    return await sessionStart(dirname(env.runsDir), text, pane, retag) ?? "";
  }
  const decision = mode === "pre" ? preDecision(text) : batchDecision(text);
  return decision === undefined ? "" : JSON.stringify(decision);
}

export async function sessionStart(
  workspace: string,
  input: string,
  pane?: string,
  retag?: SessionRetag,
): Promise<string | undefined> {
  const doc = parse(input);
  const sid = str(doc, "session_id") ?? "";
  const source = str(doc, "source") ?? "";
  const givenCwd = str(doc, "cwd");
  const cwd = givenCwd?.trim() ? givenCwd : process.cwd();
  const eligible = isEligibleWorkspace(cwd, workspace);
  const transcript = str(doc, "transcript_path");
  const hasBlock = source === "resume" && transcript !== undefined &&
    readText(transcript)?.includes(STANDING_HEADER);
  const block = source && !hasBlock && eligible ? renderStanding(workspace) : "";
  const hint = recordSession(workspace, sid, source);
  const additionalContext = [block, hint && (block ? compactHint(workspace, true) : hint)].filter(Boolean).join("\n");
  const which = pane?.trim();
  if (eligible && which && retag) {
    try {
      await retag(which, cwd, workspace);
    } catch (error) {
      console.error("quaqua: CoS pane re-tag failed: " + (error instanceof Error ? error.message : String(error)));
    }
  }
  if (additionalContext) {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } });
  }
}
