import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "smol-toml";
import { CliError, type Install } from "../../cli/index.js";
import { workspaceRoot } from "../../core/db/path.js";
import { outputWithin } from "../../core/proc.js";
import { writeAtomic } from "../../workspace/skills/index.js";
import { ack, apply, findingId, isReportOnly, storePath } from "./ack.js";
import { dateHour, dateMinute, nowSec } from "./clock.js";
import { headlessCommand, runHeadlessClaude, type HeadlessQueryFn } from "./headless.js";
import { runDeterministicPrechecks } from "./precheck.js";
import { PROMPT_TEMPLATE } from "./prompt.js";

export { runDeterministicPrechecks, runDeterministicPrechecksAt } from "./precheck.js";
export { PROMPT_TEMPLATE };

export const USAGE = "usage: quaqua auditor ack <id> [--repo <path>] | quaqua auditor run [--dry-run] [--out <path>] [--model <model>] [--kind <kind>] [--repo <path>]";
export interface AuditorRunOptions {
  dryRun?: boolean;
  out?: string;
  model?: string;
  kind?: string;
  repo?: string;
  runsDir?: string;
  exec?: string;
  queryFn?: HeadlessQueryFn;
}

const usage = (msg: string) => new CliError(2, `${msg}\n${USAGE}`);
const why = (err: unknown) => err instanceof Error ? err.message : String(err);
const resolveRoot = (repo?: string) => repo ?? (process.env.AUDITOR_REPO || workspaceRoot());
const readOrEmpty = (file: string) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };

export function parseArgs(args: readonly string[]): AuditorRunOptions | null {
  if (args[0] === "--help" || args[0] === "-h") return null;
  if (args[0] !== "run") throw usage(args[0] === undefined ? "missing command" : `unknown auditor command '${args[0]}'`);
  const o: AuditorRunOptions = {};
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq < 0 ? arg : arg.slice(0, eq);
    if (name === "--help" || name === "-h") return null;
    if (name === "--dry-run") { o.dryRun = true; continue; }
    if (name !== "--out" && name !== "--model" && name !== "--kind" && name !== "--repo") throw usage(`unknown auditor option '${arg}'`);
    const value = eq < 0 ? args[++i] : arg.slice(eq + 1);
    if (value === undefined) throw usage(`${name} requires a value`);
    o[name.slice(2) as "out" | "model" | "kind" | "repo"] = value;
  }
  return o;
}

export function ackFinding(root: string, id: string): string {
  const file = storePath(root);
  const updated = ack(readOrEmpty(file), id);
  if (updated === null) throw new CliError(1, `no recorded finding with id '${id}'`);
  writeReport(file, updated);
  return `acked ${id}`;
}

function ackCmd(args: readonly string[]): string {
  let id: string | undefined;
  let repo: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--repo=")) repo = arg.slice(7);
    else if (arg === "--repo") {
      repo = args[++i];
      if (repo === undefined) throw usage("--repo requires a value");
    } else if (arg.startsWith("--") || id !== undefined) throw usage(`unexpected ack argument '${arg}'`);
    else id = arg;
  }
  if (id === undefined) throw usage("ack takes exactly one finding id");
  return ackFinding(resolveRoot(repo), id);
}

function resolveTarget(root: string, opts: AuditorRunOptions) {
  const file = path.join(root, "team.toml");
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (err) { throw new Error(`cannot read ${file}: ${why(err)}`); }
  let doc: Record<string, unknown>;
  try { doc = parse(text); } catch (err) { throw new Error(`${file} is not valid TOML: ${why(err)}`); }
  const record = (v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
  const kind = opts.kind ?? record(doc.purposes).review;
  if (typeof kind !== "string") throw new Error(`${file} has no purposes.review`);
  const raw = record(doc.kinds)[kind];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file} has no kinds.${kind}`);
  const { harness, model: defaultModel, effort } = record(raw);
  if (typeof harness !== "string") throw new Error(`kinds.${kind} has no harness`);
  const model = opts.model ?? (process.env.AUDITOR_MODEL || defaultModel);
  if (typeof model !== "string") throw new Error(`kinds.${kind} has no model`);
  return { harness, model, effort: typeof effort === "string" ? effort : undefined };
}

function writeReport(file: string, text: string | Uint8Array): void {
  try { writeAtomic(file, text); } catch (err) { throw new CliError(1, `cannot write ${file}: ${why(err)}`); }
}

function tagged(flag: string): string {
  return isReportOnly(flag) ? `${flag} [ack id: ${findingId(flag)}]` : flag;
}

function dryReport(flags: readonly string[]): string {
  const pick = (filter: (f: string) => boolean): string => flags.filter(filter).join("\n") || "- none";
  return [
    "## Drift\n- none",
    `## Stale docs\n${pick(f => ["doc-rot risk", "expired rule", "malformed expiry"].some(s => f.includes(s)))}`,
    `## Unhandled\n${pick(f => f.includes("unpromoted") || f.includes("recurring failure"))}`,
    `## Pipeline\n${pick(f => f.startsWith("- runs/pipeline-") || (f.startsWith("- runs/") && f.includes("'## Challenge'")) ||
      (f.startsWith("- mail #") && !f.includes("live worker")))}`,
    `## Workers\n${pick(f => ["herdr", "live worker", "lost momentum"].some(s => f.includes(s)))}`,
    `Verdict: ${flags.length ? `${flags.length} findings` : "clean"}\n`,
  ].join("\n\n");
}

export async function runAuditor(opts: AuditorRunOptions): Promise<string> {
  const root = resolveRoot(opts.repo);
  const out = opts.out ?? (process.env.AUDITOR_OUT || path.join(root, "reports", `audit-${dateHour()}.md`));
  const store = storePath(root);
  const [flags, updated] = apply(runDeterministicPrechecks(root, opts.runsDir), readOrEmpty(store), nowSec());
  try { writeAtomic(store, updated); } catch { /* a failed write only means a repeated finding */ }
  const visible = flags.map(tagged);
  if (opts.dryRun) {
    writeReport(out, dryReport(visible));
    return out;
  }
  const fail = (what: string, code = 1) => {
    try { writeAtomic(out, `# Auditor ${dateMinute()} — FAILED\n\n${what}; see scheduler stderr logs (journal).\n`); }
    catch { /* preserve the original failure */ }
    return new CliError(code, what);
  };
  let target: ReturnType<typeof resolveTarget>;
  try { target = resolveTarget(root, opts); } catch (err) { throw fail(why(err)); }
  if (target.harness !== "claude" && target.harness !== "pi") throw fail(`no driver for harness '${target.harness}'`);
  const prompt = PROMPT_TEMPLATE.replace("__PRECHECK__", () => visible.join("\n") || "- none");
  if (target.harness === "claude" && opts.exec === undefined) {
    try {
      const report = await runHeadlessClaude({
        prompt,
        model: target.model,
        effort: target.effort,
        cwd: root,
        queryFn: opts.queryFn,
      });
      writeReport(out, report);
      return out;
    } catch (err) {
      throw fail(why(err));
    }
  }
  const model = target.model.startsWith("claude-") ? target.model : `claude-${target.model.replaceAll(".", "-")}`;
  const launch = ["--model", model, ...(target.effort !== undefined ? ["--effort", target.effort] : [])];
  const headless = headlessCommand(target.harness, launch, prompt);
  if (!headless) throw fail(`no headless form for harness '${target.harness}'`);
  const program = opts.exec ?? headless.program;
  let output: Awaited<ReturnType<typeof outputWithin>>;
  try { output = await outputWithin(program, headless.args, 600_000, { cwd: root }); }
  catch (err) { throw fail(`cannot run \`${program}\`: ${why(err)}`); }
  const code = output.code ?? 1;
  if (code !== 0 || !output.stdout.toString("utf8").trim()) {
    process.stderr.write(output.stderr);
    throw fail(code !== 0 ? `\`${headless.program}\` exited ${code}` : `\`${headless.program}\` printed no report`, code || 1);
  }
  writeReport(out, output.stdout);
  return out;
}

export const install: Install = registry => registry.register({
  name: "auditor", help: "auditor run: read-only drift audit to reports/audit-<date>-<HH>.md",
  run: async (_env, args) => {
    if (args[0] === "ack") return ackCmd(args.slice(1));
    const opts = parseArgs(args);
    return opts === null ? USAGE : runAuditor(opts);
  },
});
