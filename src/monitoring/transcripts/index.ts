import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { CliError, type CliEnv, type Install } from "../../cli/index.js";
import { readEntries, readSessionEntries, type Entry, type SessionMessagesReader } from "./parse.js";

export { entryFrom, entryFromSessionMessage, readEntries, readSessionEntries } from "./parse.js";

export const DEFAULT_LAST = 10;
const HELP = "transcripts tail --session <id|path> [--last N] [--projects DIR]";
export const INSTALL: Install = (registry) => registry.register({
  name: "transcripts", help: HELP, run: transcriptsCmd,
});

function usage(): CliError { return new CliError(2, `usage: quaqua ${HELP}`); }

export function transcriptsCmd(_env: CliEnv, args: readonly string[]): Promise<string> {
  if (args[0] !== "tail") throw usage();
  let session: string | undefined;
  let projects: string | undefined;
  let last = DEFAULT_LAST;
  for (let i = 1; i < args.length; i += 2) {
    const value = args[i + 1];
    if (value === undefined) throw usage();
    switch (args[i]) {
      case "--session": session = value; break;
      case "--projects": projects = value; break;
      case "--last":
        if (!/^\+?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw usage();
        last = Number(value);
        break;
      default: throw usage();
    }
  }
  if (session === undefined) throw usage();
  return tail(session, last, projects);
}

export function projectsRoot(overrideDir?: string | null): string {
  return overrideDir ?? join(process.env.HOME ?? "", ".claude", "projects");
}

export function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

export function resolveSession(arg: string, root: string): string | null {
  const direct = isFile(arg);
  if (arg.includes("/") || arg.endsWith(".jsonl") || direct) return direct ? arg : null;
  let dirs: string[];
  try { dirs = readdirSync(root); } catch { return null; }
  for (const dir of dirs) {
    const path = join(root, dir, `${arg}.jsonl`);
    if (isFile(path)) return path;
  }
  return null;
}

function formatPrompts(entries: readonly Entry[], last: number): string {
  const prompts = entries.filter((entry) => entry.role === "user" && !entry.sidechain);
  return prompts.slice(Math.max(0, prompts.length - last))
    .map((entry) => entry.text.trim().replace(/\s+/gu, " ")).join("\n");
}

export async function tail(
  session: string,
  last: number,
  projects?: string | null,
  sdkReader?: SessionMessagesReader,
): Promise<string> {
  const isDirectPath = session.includes("/") || session.endsWith(".jsonl") || isFile(session);
  if (!isDirectPath && !projects) {
    try {
      const entries = await readSessionEntries(session, { reader: sdkReader });
      if (entries.length > 0) return formatPrompts(entries, last);
    } catch {
      // Fall back to direct JSONL lookup under ~/.claude/projects.
    }
  }
  const path = resolveSession(session, projectsRoot(projects));
  if (!path) throw new CliError(1, `transcripts tail: unknown session ${session}`);
  const scan = await readEntries(path).catch((error: Error) => {
    throw new CliError(1, `transcripts tail: reading ${path}: ${error.message}`);
  });
  return formatPrompts(scan.entries, last);
}
