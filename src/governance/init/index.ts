import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { CliError, type CliEnv, type Install } from "../../cli/index.js";
import { workspaceAsset } from "./assets.js";
import { appendPath, errorMessage, isFile, md5Hex, readIfPresent, setMode, writeFile } from "./files.js";
import { runGitHooks, wireGitHooks } from "./hooks.js";
import { SEEDS } from "./seeds.js";
import { TABLE } from "./table.js";

export { md5Hex, runGitHooks, workspaceAsset };

const PRIVATE_DIRS = ["memory", "projects", "raw", "runs", "reports"];
const SETTINGS = ".claude/settings.json";
const LOCK = ".quaqua/template.lock";

interface LockEntry {
  md5: string;
  mode: number;
  accepted?: string;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readLock(root: string): Map<string, LockEntry> {
  const path = appendPath(root, LOCK);
  if (!isFile(path)) return new Map();
  const bytes = readIfPresent(path);
  if (bytes === null) throw new Error("init: cannot read " + path);
  try {
    const v: unknown = JSON.parse(bytes.toString("utf8"));
    if (!object(v) || typeof v.engine !== "string" || !object(v.files)) throw new Error("invalid lock");
    const entries = new Map<string, LockEntry>();
    for (const [k, row] of Object.entries(v.files)) {
      if (!object(row) || typeof row.md5 !== "string" || typeof row.mode !== "number" ||
        !Number.isInteger(row.mode) || row.mode < 0 || row.mode > 0xffffffff ||
        (row.accepted != null && typeof row.accepted !== "string")) throw new Error("invalid entry " + k);
      entries.set(k, { md5: row.md5, mode: row.mode, ...(row.accepted == null ? {} : { accepted: row.accepted }) });
    }
    return entries;
  } catch (err) {
    throw new Error("init: corrupt " + path + ": " + errorMessage(err) + " (delete it to re-baseline)");
  }
}

function saveLock(root: string, files: Map<string, LockEntry>): void {
  const ordered = Object.fromEntries([...files.keys()].sort().map(key => [key, files.get(key)!]));
  writeFile(appendPath(root, LOCK), JSON.stringify({ engine: "quaqua", files: ordered }, null, 2) + "\n", 0o644);
}

function lines(s: string): string[] {
  if (!s) return [];
  const out = s.split(/\r?\n/);
  if (out.at(-1) === "") out.pop();
  return out;
}

function differingLines(old: Buffer, next: Buffer): number {
  const a = lines(old.toString("utf8")), b = lines(next.toString("utf8"));
  let diff = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) diff++;
  return diff;
}

const MEMORY_HOOKS = [
  ["PreToolUse", "Write|Edit|MultiEdit", "memory hook pre"],
  ["PostToolBatch", undefined, "memory hook batch"],
] as const;

function ensureHook(doc: Record<string, unknown>, [event, matcher, needle]: typeof MEMORY_HOOKS[number]): boolean {
  if (!Object.hasOwn(doc, "hooks")) doc.hooks = {};
  if (!object(doc.hooks)) return false;
  if (!Object.hasOwn(doc.hooks, event)) doc.hooks[event] = [];
  const groups = doc.hooks[event];
  if (!Array.isArray(groups)) return false;
  if (groups.some(group => object(group) && Array.isArray(group.hooks) &&
    group.hooks.some(h => object(h) && typeof h.command === "string" && h.command.includes(needle)))) return false;
  const handler = { type: "command", command: "quaqua " + needle + " # qq-managed" };
  const group = groups.find(g => object(g) && (matcher === undefined ? !Object.hasOwn(g, "matcher") : g.matcher === matcher));
  if (object(group) && Array.isArray(group.hooks)) group.hooks.push(handler);
  else groups.push({ ...(matcher === undefined ? {} : { matcher }), hooks: [handler] });
  return true;
}

function mergeMemoryHooks(root: string, dry: boolean, lock: Map<string, LockEntry>): string | undefined {
  const path = appendPath(root, SETTINGS);
  let body: Buffer;
  try {
    body = readFileSync(path);
  } catch {
    return;
  }
  let doc: unknown;
  try { doc = JSON.parse(body.toString("utf8")); } catch { /* report below */ }
  if (!object(doc)) throw new Error(SETTINGS + " is not a JSON object — memory hooks not merged");
  const changed = MEMORY_HOOKS.map(h => ensureHook(doc, h)).some(Boolean);
  if (!changed) return;
  if (dry) return "would merge memory hooks into " + SETTINGS;
  const out = JSON.stringify(doc, null, 2) + "\n";
  writeFile(path, out, 0o644);
  const entry = lock.get(SETTINGS);
  const old = md5Hex(body);
  if (entry?.md5 === old) entry.md5 = md5Hex(out);
  if (entry?.accepted === old) entry.accepted = md5Hex(out);
  return "merged memory hooks into " + SETTINGS;
}

export async function run(root: string, update: boolean, dry: boolean): Promise<[string, number]> {
  return runWith(root, update, dry, []);
}

export async function runWith(root: string, update: boolean, dry: boolean, accept: readonly string[]): Promise<[string, number]> {
  const log: string[] = [];
  const lock = readLock(root);
  let conflicts = 0;
  for (const rel of accept) {
    const mode = TABLE.get(rel);
    if (mode === undefined) throw new Error("init: --accept " + rel + ": not a managed template file");
    const bytes = readIfPresent(appendPath(root, rel));
    if (bytes === null) throw new Error("init: --accept " + rel + ": no local file to accept");
    const have = md5Hex(bytes), want = md5Hex(workspaceAsset(rel));
    lock.set(rel, { md5: want, mode, ...(have === want ? {} : { accepted: have }) });
    log.push((dry ? "would accept " : "accept ") + rel);
    const pending = appendPath(root, ".quaqua/pending/" + rel);
    if (!dry && isFile(pending)) rmSync(pending);
  }
  if (!update) {
    for (const d of PRIVATE_DIRS) {
      const dest = appendPath(root, d);
      if (statSync(dest, { throwIfNoEntry: false })?.isDirectory()) continue;
      if (!dry) mkdirSync(dest, { recursive: true });
      log.push((dry ? "would create " : "created ") + d + "/");
    }
  }
  for (const [rel, mode] of TABLE) {
    const dst = appendPath(root, rel);
    const bytes = workspaceAsset(rel), want = md5Hex(bytes);
    const local = readIfPresent(dst), have = local === null ? null : md5Hex(local);
    const entry = lock.get(rel);
    const resolved = update && entry?.md5 === want && have !== null && entry.accepted === have;
    if (have === null || (have !== want && update && have === entry?.md5)) {
      const verb = have === null ? (update ? "write" : "create") : "overwrite";
      log.push(verb + " " + rel);
      if (!dry) {
        writeFile(dst, bytes, mode);
        lock.set(rel, { md5: want, mode });
      }
    } else if (have === want) {
      if (!dry) {
        setMode(dst, mode);
        lock.set(rel, { md5: want, mode });
      }
    } else if (!resolved && update) {
      conflicts++;
      const pending = ".quaqua/pending/" + rel;
      log.push("conflict " + rel + " -> " + pending + " (" + differingLines(local!, bytes) + " lines differ; diff " + rel + " " + pending + ")");
      if (!dry) writeFile(appendPath(root, pending), bytes, mode);
    }
  }
  for (const [rel, body] of SEEDS) {
    const dest = appendPath(root, rel);
    if (existsSync(dest)) continue;
    log.push((dry ? "would write" : "write") + " seed " + rel);
    if (!dry) writeFile(dest, body, 0o644);
  }
  if (!update && !dry) {
    try {
      const line = await wireGitHooks(root);
      if (line) log.push(line);
    } catch (err) {
      log.push("git hooks not installed: " + errorMessage(err));
    }
  }
  if (update) {
    try {
      const line = mergeMemoryHooks(root, dry, lock);
      if (line) log.push(line);
    } catch (err) {
      log.push(errorMessage(err));
    }
    const removed = [...lock.keys()].filter(rel => !TABLE.has(rel)).sort();
    if (removed.length) {
      const names = removed.slice(0, 5).join(", ") + (removed.length > 5 ? ", +" + (removed.length - 5) + " more" : "");
      log.push(removed.length + " file" + (removed.length === 1 ? "" : "s") + " removed upstream, kept: " + names);
    }
  }
  if (dry) log.push("dry run: nothing written");
  else {
    saveLock(root, lock);
    if (conflicts) log.push(conflicts + " conflicts — see .quaqua/pending/");
    else if (!log.length) log.push("workspace up to date");
  }
  return [log.join("\n"), conflicts];
}

const USAGE = "usage: quaqua init [DIR] [--update [--accept PATH]...] [--dry-run] | quaqua init --git-hooks <repo>";

export type RetagWorkspace = (target: string) => Promise<"tagged" | "skipped"> | "tagged" | "skipped";

export async function initCmd(env: CliEnv, args: readonly string[], retag?: RetagWorkspace): Promise<string> {
  let dir: string | undefined;
  let update = false, dry = false, gitHooks = false;
  const accept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    switch (a) {
      case "--accept": {
        const rel = args[++i];
        if (rel === undefined) throw new CliError(2, USAGE);
        accept.push(rel);
        break;
      }
      case "--update": update = true; break;
      case "--dry-run": dry = true; break;
      case "--git-hooks": gitHooks = true; break;
      default:
        if (a.startsWith("--")) throw new CliError(2, USAGE);
        dir = a;
    }
  }
  if ((gitHooks && dir === undefined) || (!gitHooks && accept.length > 0 && !update)) throw new CliError(2, USAGE);
  if (gitHooks) {
    try { return await runGitHooks(dir!); } catch (err) { throw new CliError(1, errorMessage(err)); }
  }
  const target = dir ?? dirname(env.runsDir);
  if (dir === undefined && (!env.runsDir || target === env.runsDir)) throw new CliError(2, "init: no target directory");
  let result: [string, number];
  try {
    result = await runWith(target, update, dry, accept);
  } catch (err) {
    throw new CliError(1, errorMessage(err));
  }
  let [report, conflicts] = result;
  if (!update && !dry && retag) {
    try {
      if (await retag(target) === "tagged") report += "\ntagged the CoS pane";
    } catch (err) {
      report += "\ncos pane not tagged: " + errorMessage(err);
    }
  }
  if (conflicts) throw new CliError(3, report);
  return report;
}

export function installInit(retag?: RetagWorkspace): Install {
  return registry => registry.register({
    name: "init",
    help: "init [DIR] [--update [--accept PATH]...] [--dry-run]  write the workspace template (exit 3 on conflict)",
    run: (env, args) => initCmd(env, args, retag),
  });
}

export const INSTALL: Install = installInit();
