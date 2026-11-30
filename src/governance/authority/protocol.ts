import type { DatabaseSync } from "../../core/db/sqlite.js";
import { parse as parseToml } from "smol-toml";
import { allowed, AuthError, authQuery, refuse, type Decision, type Role } from "./policy.js";
import { git } from "./tier.js";

export const FILE = "WORKSPACE_PROTOCOL.md";
export const DEFAULT_CAP = 4;
export const CEILING = 8;

export interface Protocol { workerCap: number; notes: string | null; source: string }

const defaults = (): Protocol => ({ workerCap: DEFAULT_CAP, notes: null, source: "" });

export function parse(md: string): Protocol {
  const lines = md.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const start = lines.findIndex((line) => line.trimEnd() === "```toml");
  if (start < 0) return defaults();
  const end = lines.findIndex((line, index) => index > start && line.trimEnd() === "```");
  const source = lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
  const protocol = { ...defaults(), source };
  let table;
  try { table = parseToml(source, { integersAsBigInt: true }); }
  catch (err) { throw new AuthError(`${FILE}: ${String(err)}`, { cause: err }); }
  for (const [key, value] of Object.entries(table)) {
    if (key === "worker_cap") {
      if (typeof value !== "bigint" || value < 1n) throw new AuthError(`${FILE}: worker_cap must be an integer >= 1`);
      protocol.workerCap = value >= BigInt(CEILING) ? CEILING : Number(value);
    } else if (key === "notes") {
      if (typeof value !== "string") throw new AuthError(`${FILE}: notes must be a string`);
      protocol.notes = value;
    } else {
      throw new AuthError(`${FILE}: key '${key}' is not a protocol key (a protocol cannot change an engine rule)`);
    }
  }
  return protocol;
}

export function read(repo: string): Protocol {
  const origin = git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  const branch = [origin?.startsWith("origin/") ? origin.slice(7) : undefined,
    git(repo, ["config", "init.defaultBranch"]), "main", "master"].find((b) =>
    b && git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`]) !== undefined);
  if (!branch) return defaults();
  const ref = `refs/heads/${branch}`;
  const spec = `${ref}:${FILE}`;
  if (git(repo, ["cat-file", "-e", spec]) === undefined && !git(repo, ["ls-tree", "--name-only", ref, "--", FILE])) {
    return defaults();
  }
  const md = git(repo, ["show", spec]);
  if (md === undefined) throw new AuthError(`${FILE}: cannot read ${spec}`);
  return parse(md);
}

export function leadPromptSection(role: Role, p: Protocol): string | undefined {
  if (role !== "lead") return undefined;
  return `Project protocol (${FILE}): worker cap ${p.workerCap} (engine ceiling ${CEILING}).`
    + (p.notes === null ? "" : `\n${p.notes}`);
}

export function checkWorkerCap(db: DatabaseSync, caller: string, project: number, p: Protocol): Decision {
  const row = authQuery(() => db.prepare(
    "SELECT COUNT(*) AS active FROM agent WHERE project_id = ? AND role = 'peer' AND ended_ms IS NULL",
  ).get(project));
  const active = Number(row?.active);
  return active >= p.workerCap
    ? refuse(db, caller, "spawn", "peer", `worker cap ${p.workerCap} reached (${active} active)`)
    : allowed;
}
