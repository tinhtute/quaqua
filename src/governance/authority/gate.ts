import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { CliError, rpcCallAs, type CliEnv, type Command } from "../../cli/index.js";
import { Action, Tier, branchDeleteClass, decide, effectiveContextTier, grantFull } from "./tier.js";
import { canonicalMerge, commandIndex, expandHome, interpreter, MERGE_ASK, PANE, scanCommand, type Hit } from "./gate-scan.js";
import { readOnlyCommand } from "./gate-read.js";
import { scanShell, tokenize } from "./tokenizer.js";

export const BLOCK_EXIT = 2;
export type Verdict = { kind: "allow" } | { kind: "ask" | "block"; reason: string };
export type Caller = "cos" | "other" | "unknown";
export interface GateEnv extends CliEnv {
  lookupCaller?: () => Caller | Promise<Caller>;
  driftWarning?: (workspace: string, sessionId: string) => string | undefined;
}

const allow: Verdict = { kind: "allow" };
const block = (reason: string): Verdict => ({ kind: "block", reason });
const ask = (reason: string): Verdict => ({ kind: "ask", reason });
const instruction = (): Hit => ({ action: Action.InstructionFile, reason: "approval list: the CoS's live instruction files" });
const memory = (): Hit => ({ action: "memory", reason: "the CoS's memory files" });
const record = (): Hit => ({ action: Action.DbWrite, reason: "approval list: the CoS binding belongs to the daemon" });
const noCaller = "blocked: the quaqua daemon did not identify the caller (daemon down or unmapped peer); start the daemon, or report to the CoS";

const outward = [
  /^mcp__plugin_tinyfish_tinyfish__(run_deep_research(_async)?|run_web_automation(_async)?|create_dataset|populate_dataset|top_up_wallet)$/,
  /^mcp__claude_ai_Claude_Data__share_(connector|live_queries)$/,
  /^mcp__claude_ai_(Asana|Atlassian|Box|Canva|Gmail|Google_Calendar|Google_Docs|Google_Drive|Google_Sheets|Google_Slides|Higgsfield|HubSpot|Intercom|Linear|Notion|Slack|monday_com)__.*(send|post|reply|publish|share|invite|comment|message|upload|generate)/,
];
const memoryFiles = ["USER.md", "memory/rules.md"];
const instructionFiles = ["AGENTS.md", "identity.md"];
const writableTools = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

function resolved(path: string): string {
  let head = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try { return join(realpathSync(head), ...tail); }
    catch {
      const parent = dirname(head);
      if (head === parent) return resolve(path);
      tail.unshift(basename(head));
      head = parent;
    }
  }
}

type Live = "memory" | "instruction";
function liveKind(root: string, path: string): Live | undefined {
  const file = resolved(path);
  if (memoryFiles.some((name) => join(root, name) === file)) return "memory";
  if (instructionFiles.some((name) => join(root, name) === file)) return "instruction";
  return undefined;
}

function editHit(root: string | undefined, file: string, cwd: string, loose: boolean): Hit | undefined {
  const path = expandHome(file);
  // The binding names the CoS by pid, so writing it is a daemon-file write.
  if (/^\.?cos\.(?:binding|identity)\.json(?:\.tmp)?$/.test(basename(path))) return record();
  const live = root === undefined ? undefined : liveKind(root, resolve(cwd, path));
  if (live === "memory") return memory();
  if (live === "instruction" || ((loose || root === undefined) && instructionFiles.includes(basename(path)))) return instruction();
  return undefined;
}

function commandDirs(commands: string[][], cwd: string): string[] {
  const dirs = [cwd];
  for (const seg of commands) {
    if (seg[0] === "cd" || seg[0] === "pushd") {
      const path = seg.slice(1).find((w) => !w.startsWith("-"));
      if (path) dirs.push(resolve(cwd, path));
    }
    let current = cwd;
    for (const [i, w] of seg.entries()) {
      const path = ["-C", "-D", "--chdir"].includes(w) ? seg[i + 1] : w.startsWith("--chdir=") ? w.slice(8) : undefined;
      if (path && !/[$\x60]/.test(path)) {
        current = resolve(current, expandHome(path));
        dirs.push(current);
      }
    }
  }
  return dirs;
}

function namedLive(root: string, dirs: string[], word: string): Live | undefined {
  if (!/(?:USER|rules|AGENTS|identity)\.md$/.test(word)) return undefined;
  const value = /^[A-Za-z0-9_-]+=(.*)$/s.exec(word)?.[1];
  let result: Live | undefined;
  for (const part of value === undefined ? [word] : [word, value]) {
    const path = expandHome(part.replace(/^(?:\$PWD|\$\{PWD\})\//, ""));
    for (const dir of isAbsolute(path) ? [""] : dirs) {
      const live = liveKind(root, resolve(dir, path));
      if (live === "memory") return live;
      result ??= live;
    }
  }
  return result;
}

function bashLive(root: string, cmd: string, cwd: string, depth = 0): Hit | undefined {
  const { commands, redirects } = scanShell(cmd);
  const dirs = commandDirs(commands, cwd);
  let isInstruction = false;
  for (const path of redirects) {
    const live = namedLive(root, dirs, path);
    if (live === "memory") return memory();
    isInstruction ||= live === "instruction";
  }
  for (const words of commands) {
    const i = commandIndex(words);
    if (i < 0) continue;
    const base = basename(words[i]!);
    const args = words.slice(i + 1);
    if (readOnlyCommand(base, args)) continue;
    const last = args.findLastIndex((w) => !w.startsWith("-"));
    const embedded = interpreter(base) || /^(awk|gawk|mawk)$/.test(base);
    for (const [j, w] of args.entries()) {
      let live = namedLive(root, dirs, w);
      if (!live && /^-[^-]/.test(w)) {
        for (let k = 2; k < w.length; k++) {
          const l = namedLive(root, dirs, w.slice(k));
          if (l === "memory") return memory();
          live ??= l;
        }
      }
      if (embedded && live !== "memory") for (const part of w.split(/[\s'"(),;{}\[\]]/)) {
        const l = namedLive(root, dirs, part);
        if (l === "memory") return memory();
        live ??= l;
      }
      if (live === "memory") return memory();
      const dest = j === last || args[j - 1] === "-t" || w.startsWith("--target-directory=");
      if (live === "instruction" && (!/^(cp|rsync|install|ln|scp)$/.test(base) || dest)) isInstruction = true;
      if (depth < 3 && /\s/.test(w)) {
        const inner = bashLive(root, w, cwd, depth + 1);
        if (inner?.action === "memory") return inner;
        isInstruction ||= inner !== undefined;
      }
    }
  }
  return isInstruction ? instruction() : undefined;
}

function object(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

function analyze(hookJson: string, env?: GateEnv): { verdict: Verdict } | { hits: Hit[]; cwd: string } {
  let v: Record<string, unknown>;
  try { v = object(JSON.parse(hookJson)); } catch { return { verdict: block(PANE) }; }
  const input = object(v.tool_input);
  const cwd = typeof v.cwd === "string" ? v.cwd : process.cwd();
  const tool = typeof v.tool_name === "string" ? v.tool_name : undefined;
  const root = env === undefined ? undefined : resolved(dirname(env.runsDir));
  if (tool && outward.some((pattern) => pattern.test(tool))) {
    return { hits: [{ action: Action.Floor, reason: "approval list: an MCP tool that sends, publishes or spends" }], cwd };
  }
  const cmd = input.command;
  if (typeof cmd === "string") {
    if (!cmd.trim()) return { verdict: block(PANE) };
    if (canonicalMerge(cmd)) return { hits: [{ action: Action.MergeRequest, reason: MERGE_ASK }], cwd };
    const result = scanCommand(cmd);
    if (result.block) return { verdict: block(result.block) };
    const live = root === undefined ? undefined : bashLive(root, cmd, cwd);
    if (live) result.listed.push(live);
    for (const { path, loose } of result.paths) {
      const hit = editHit(root, path, cwd, loose);
      if (hit) result.listed.push(hit);
    }
    return { hits: result.listed, cwd };
  }
  if (tool && writableTools.has(tool)) {
    const path = Object.hasOwn(input, "file_path") ? input.file_path : input.notebook_path;
    if (typeof path !== "string" || !path) return { verdict: block(PANE) };
    const hit = env ? editHit(root, path, cwd, false) : instruction();
    return { hits: hit ? [hit] : [], cwd };
  }
  return { verdict: tool === "Bash" || tool === undefined ? block(PANE) : allow };
}

function judge(hits: Hit[], caller: Caller, cwd: string, runsDir?: string): Verdict {
  if (!hits.length) return allow;
  if (caller === "unknown") return block(noCaller);
  const touchesMemory = hits.some((h) => h.action === "memory");
  if (touchesMemory) return block(caller === "cos"
    ? "blocked: USER.md and memory/rules.md are written only through the cos-memory tools (memory_add, memory_replace, memory_remove), never directly"
    : "blocked: USER.md and memory/rules.md are written only by the CoS, through the daemon's memory.write verb (the cos-memory tools); report what to remember to the CoS");
  if (caller !== "cos") return block("blocked: this needs the CoS's approval; report to the CoS, who asks anh iu");
  let reason: string | undefined;
  for (const hit of hits) {
    if (hit.action === "memory") continue;
    if (hit.action === Action.MergeRequest) { reason = hit.reason; continue; }
    const raw = typeof hit.target === "string" ? expandHome(hit.target) : undefined;
    const known = hit.target !== null && (raw === undefined || (Boolean(raw) && !/[$\x60*?~]/.test(raw)));
    const dir = raw && known ? (isAbsolute(raw) ? raw : `${cwd}/${raw}`) : cwd;
    const action = hit.branch !== undefined && known ? branchDeleteClass(dir, hit.branch, hit.remote) : hit.action;
    if (action === Action.BranchDeleteUnmerged && known && runsDir && grantFull(runsDir, dir)) continue;
    const tier = known && runsDir ? effectiveContextTier(runsDir, dir, true) : Tier.High;
    const verdict = decide(true, action, tier, tier);
    if (verdict === "deny") return block("blocked: pushing to main and force-pushing are anh iu's call");
    if (verdict === "ask") reason = hit.reason;
  }
  return reason === undefined ? allow : ask(reason);
}

async function callerLookup(env: GateEnv): Promise<Caller> {
  try {
    if (env.lookupCaller) return await env.lookupCaller();
    const answer = object(await rpcCallAs(env, null, "caller.lookup"));
    if (answer.cos === true) return "cos";
    if (answer.cos === false && typeof answer.caller === "string") return "other";
  } catch { /* An unreadable daemon response cannot identify the caller. */ }
  return "unknown";
}

export function evaluate(hookJson: string): Verdict {
  const result = analyze(hookJson);
  return "verdict" in result ? result.verdict : judge(result.hits, "unknown", result.cwd);
}

export async function evaluateIn(env: GateEnv, hookJson: string): Promise<Verdict> {
  const result = analyze(hookJson, env);
  if ("verdict" in result) return result.verdict;
  return result.hits.length ? judge(result.hits, await callerLookup(env), result.cwd, env.runsDir) : allow;
}

export function evaluateReader(read: () => string): Verdict {
  try { return evaluate(read()); } catch { return block(PANE); }
}

export function check(command: string): Verdict {
  const result = scanCommand(command);
  if (result.block) return block(result.block);
  return judge(result.listed, "unknown", process.cwd());
}

export function askJson(reason: string): string {
  return JSON.stringify({ hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason,
  } });
}

function reportDrift(env: GateEnv, raw: string): void {
  if (!env.driftWarning) return;
  try {
    const v = object(JSON.parse(raw));
    const cmd = object(v.tool_input).command;
    if (typeof v.session_id !== "string" || typeof cmd !== "string" || !tokenize(cmd).some((segment) => {
      const i = segment.findIndex((word) => word === "quaqua" || word.endsWith("/quaqua"));
      return i >= 0 && ["worker", "lead"].includes(segment[i + 1] ?? "");
    })) return;
    const message = env.driftWarning(dirname(env.runsDir), v.session_id);
    if (message) console.error(`quaqua: ${message}`);
  } catch { /* Drift warnings never affect the gate verdict. */ }
}

export const command: Command = {
  name: "gate",
  help: "PreToolUse hook: block pane spawn/move and git push",
  async run(env: GateEnv, args) {
    let raw: string;
    if (args.length === 2 && args[0] === "--json") raw = args[1]!;
    else if (!args.length) {
      try { raw = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(0)); }
      catch { throw new CliError(BLOCK_EXIT, PANE); }
    } else throw new CliError(2, "usage: quaqua gate [--json <hook-json>]");
    const verdict = await evaluateIn(env, raw);
    if (verdict.kind === "block") throw new CliError(BLOCK_EXIT, verdict.reason);
    if (verdict.kind === "ask") return askJson(verdict.reason);
    reportDrift(env, raw);
    return "";
  },
};
