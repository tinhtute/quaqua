import path from "node:path";
import { CliError, type CliEnv, type Install } from "../../cli/index.js";
import { openDb } from "../../core/db/index.js";
import { DB_FILE } from "../../core/db/path.js";
import { PiSupervisorAgent } from "./agent.js";
import { ExecScorer, scoreRuns } from "./job.js";
import { loadOrDefault, rubricsPath } from "./rubric.js";

export * as agent from "./agent.js";
export * as job from "./job.js";
export * as rubric from "./rubric.js";
export * as sensors from "./sensors.js";

export const USAGE = "usage: quaqua supervisor score [--scorer <program>] [--rubrics <file>]";
export const SCORER_ENV = "QUAQUA_SUPERVISOR_SCORER";
const usageError = (msg: string) => new CliError(2, `${msg}\n${USAGE}`);

export async function supervisorCmd(env: CliEnv, args: readonly string[]): Promise<string> {
  const [cmd] = args;
  if (cmd === "--help" || cmd === "-h") return USAGE;
  if (!cmd) throw usageError("missing command");
  if (cmd !== "score") throw usageError(`unknown supervisor command '${cmd}'`);

  let scorer = process.env[SCORER_ENV];
  let rubrics: string | undefined;
  for (let i = 1; i < args.length; i += 2) {
    const flag = args[i];
    if (flag !== "--scorer" && flag !== "--rubrics") throw usageError(`unknown supervisor option '${flag}'`);
    const value = args[i + 1];
    if (value === undefined) throw usageError(`${flag} requires a value`);
    if (flag === "--scorer") scorer = value;
    else rubrics = value;
  }
  if (!scorer) throw usageError(`no scorer: pass --scorer <program> or set ${SCORER_ENV}`);
  let db: ReturnType<typeof openDb> | undefined;
  try {
    const set = loadOrDefault(rubrics ?? rubricsPath(env.runsDir));
    db = openDb(path.join(env.runsDir, DB_FILE));
    const report = await scoreRuns(db, set, new ExecScorer(scorer), new PiSupervisorAgent(), Date.now());
    return [`scored ${report.scored} low ${report.low} proposals [${report.proposals.join(", ")}]`,
      ...report.errors.map(e => `error: ${e}`)].join("\n");
  } catch (err) { throw new CliError(1, err instanceof Error ? err.message : String(err)); }
  finally { db?.close(); }
}

export const install: Install = (registry) => {
  registry.register({ name: "supervisor", help: "supervisor score: run the conversation scoring job once", run: supervisorCmd });
};
