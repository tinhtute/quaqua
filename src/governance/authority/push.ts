import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import { CliError, rpcCall, type Command } from "../../cli/index.js";
import type { DaemonHost, VerbHandler } from "../../core/contracts/index.js";
import { outputWithin } from "../../core/proc.js";
import { BAD_REQUEST, RpcError } from "../../core/rpc/index.js";
import { checkOrchestration, refuse, resolve, type Decision, type Fence } from "./policy.js";

export const VERB = "push";
const timeout = 20_000;
const sameBranch = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function gitEnv(isolate: boolean): NodeJS.ProcessEnv {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (isolate) {
    for (const key of Object.keys(env)) {
      if (key.startsWith("GIT_CONFIG") || ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE"].includes(key)) {
        delete (env as NodeJS.ProcessEnv)[key];
      }
    }
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
  }
  return env;
}

async function git(cwd: string, args: readonly string[], isolate = true): Promise<{ code: number | null; text: string } | undefined> {
  try {
    const result = await outputWithin("git", args, timeout, { cwd, env: gitEnv(isolate) });
    return { code: result.code, text: result.stdout.toString("utf8") };
  } catch { return undefined; }
}

async function ok(cwd: string, args: readonly string[]): Promise<string | undefined> {
  const out = await git(cwd, args);
  return out?.code === 0 ? out.text : undefined;
}

function upload(cwd: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env: gitEnv(true), stdio: "ignore" });
    const fail = () => reject(new RpcError("push_failed", "git push failed"));
    child.once("error", fail);
    child.once("close", (code) => { if (code === 0) resolve(); else fail(); });
  });
}

export async function plainBranch(repo: string, branch: string): Promise<boolean> {
  return Boolean(branch && !/^[-+^:]/.test(branch) && !/[:+^*?\[\\]/.test(branch)
    && (await ok(repo, ["check-ref-format", "--branch", branch]))?.trim() === branch);
}

export async function configuredRemote(repo: string, remote: string): Promise<boolean> {
  return (await ok(repo, ["remote"]))?.trimEnd().split("\n").includes(remote) ?? false;
}

export async function protectedBranch(repo: string, remote: string, branch: string): Promise<boolean> {
  if (["main", "master"].some((name) => sameBranch(name, branch))) return true;
  const local = (await ok(repo, ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`]))?.trim();
  const config = (await ok(repo, ["config", "init.defaultBranch"]))?.trim();
  return Boolean((local?.startsWith(`${remote}/`) && sameBranch(local.slice(remote.length + 1), branch))
    || (config && sameBranch(config, branch)));
}

type RemoteDefault = { kind: "branches"; branches: string[] } | { kind: "empty" | "unknown" };

function configPairs(raw: string): Array<[string, string]> {
  return raw.split("\0").flatMap((entry) => {
    const i = entry.indexOf("\n");
    return i < 0 ? [] : [[entry.slice(0, i), entry.slice(i + 1)]];
  });
}

export async function resolveRemote(repo: string, remote: string): Promise<{ urls: string[]; defaultBranch: RemoteDefault }> {
  const unknown = { urls: [], defaultBranch: { kind: "unknown" } } as const;
  const fail = (): { urls: string[]; defaultBranch: RemoteDefault } => ({ ...unknown, urls: [] });
  const raw = await ok(repo, ["remote", "get-url", "--push", "--all", "--", remote]);
  const urls = raw?.replace(/\n$/, "").split("\n");
  if (!urls?.length || urls.some((url) => !url)) return fail();
  const rules = await git(repo, ["config", "--null", "--get-regexp", "^url\\..*\\.(insteadof|pushinsteadof)$"]);
  if (rules?.code !== 0 && rules?.code !== 1) return fail();
  const prefixes = configPairs(rules.text).map(([, value]) => value);
  const branches = new Set<string>();
  let empty = 0;
  for (const url of urls) {
    if (prefixes.some((prefix) => url.startsWith(prefix))
      || (await ok(repo, ["ls-remote", "--get-url", "--", url]))?.replace(/\n+$/, "") !== url) return fail();
    const listing = await ok(repo, ["ls-remote", "--symref", "--", url]);
    if (listing === undefined) return fail();
    if (!listing.trim()) { empty++; continue; }
    const ref = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(listing)?.[1];
    if (!ref) return fail();
    branches.add(ref);
  }
  if (!branches.size) return { urls, defaultBranch: { kind: "empty" } };
  if (empty) return fail();
  return { urls, defaultBranch: { kind: "branches", branches: [...branches].sort() } };
}

async function pushChecked(repo: string, urls: readonly string[], branch: string): Promise<void> {
  const ref = `refs/heads/${branch}`;
  const tip = (await ok(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]))?.trim();
  if (!tip) throw new RpcError("push_failed", `branch ${branch} does not exist`);
  const objects = (await ok(repo, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]))?.trim();
  if (!objects || /[\r\n]/.test(objects)) throw new RpcError("push_failed", "cannot find the repo's object store");
  const scratch = mkdtempSync(join(tmpdir(), "qq-push-"));
  const run = async (cwd: string, args: readonly string[], reason: string) => {
    if (await ok(cwd, args) === undefined) throw new RpcError("push_failed", reason);
  };
  try {
    await run(scratch, ["init", "-q", "--bare", "--template="], "cannot initialize scratch repo");
    writeFileSync(join(scratch, "objects", "info", "alternates"), `${objects}\n`);
    await run(scratch, ["update-ref", ref, tip], "cannot pin branch tip");
    const global = await git(scratch, ["config", "--global", "--null", "--get-regexp", "^credential\\.(.*\\.)?helper$"], false);
    const helpers = global?.code === 0 ? configPairs(global.text) : [];
    const args = helpers.length ? ["-c", "credential.helper=", ...helpers.flatMap(([k, v]) => ["-c", `${k}=${v}`])] : [];
    for (const url of urls) {
      await upload(repo, ["--git-dir", scratch, ...args, "push", "--", url, `${ref}:${ref}`]);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function fenceOf(db: DatabaseSync, caller: string): Fence {
  try {
    const actor = resolve(db, caller);
    if (!actor) return "unfenced";
    const agent = db.prepare("SELECT harness, kind FROM agent WHERE id = ?").get(actor.id);
    let harness = agent?.harness;
    if (typeof harness !== "string") {
      if (typeof agent?.kind !== "string") return "unfenced";
      harness = db.prepare("SELECT harness FROM kind WHERE name = ?").get(agent.kind)?.harness;
      if (typeof harness !== "string") return "unfenced";
      let profile: unknown = process.env.QUAQUA_PROFILE?.trim() || undefined;
      if (profile === undefined) {
        const stored = db.prepare("SELECT value_json FROM setting WHERE key = 'profile'").get()?.value_json;
        if (typeof stored === "string") profile = JSON.parse(stored);
      }
      if (typeof profile === "string") {
        if (!db.prepare("SELECT 1 FROM profile WHERE name = ?").get(profile)) return "unfenced";
        const override = db.prepare("SELECT harness FROM profile_kind WHERE profile = ? AND kind = ?")
          .get(profile, agent.kind)?.harness;
        if (typeof override === "string") harness = override;
      }
    }
    const row = db.prepare("SELECT driver, args_template, herdr_agent_kind FROM harness WHERE name = ?").get(harness);
    if (row?.driver !== "native") return "unfenced";
    if (typeof row.args_template === "string" && typeof row.herdr_agent_kind === "string") {
      const spec = JSON.parse(row.args_template);
      const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
      if (!strings(spec?.args) || (spec.efforts !== undefined && !strings(spec.efforts))
        || (spec.stop_keys !== undefined && !strings(spec.stop_keys))
        || (spec.error_shape != null && typeof spec.error_shape !== "string")) return "unfenced";
    }
    return "fenced";
  } catch { return "unfenced"; }
}

function check(decision: Decision): void {
  if (decision.kind === "refused") {
    const { caller, target, reason } = decision.refusal;
    throw new RpcError("refused", `${caller} -> ${target}: ${reason}`);
  }
}

const handlePush: VerbHandler = async ({ db }, req) => {
  const arg = (key: string): string => {
    const raw = req.args;
    const value = raw && !Array.isArray(raw) && typeof raw === "object" ? raw[key] : null;
    if (typeof value !== "string" || !value) throw new RpcError(BAD_REQUEST, `missing argument '${key}'`);
    return value;
  };
  const [repo, remote, branch] = [arg("repo"), arg("remote"), arg("branch")];
  const caller = req.caller;
  if (!caller || !req.caller_pane) throw new RpcError("refused", "push needs an identified caller");
  try {
    check(checkOrchestration(db, caller, "push", fenceOf(db, caller)));
    const deny = (target: string, reason: string) => check(refuse(db, caller, "push", target, reason));
    const project = resolve(db, caller)?.projectId;
    const path = db.prepare("SELECT repo_path FROM project WHERE id = ?").get(project ?? null)?.repo_path;
    let own = false;
    try { own = typeof path === "string" && realpathSync(path) === realpathSync(repo); }
    catch { /* Unreadable paths do not establish ownership. */ }
    if (!own) deny(repo, "repo is not the caller's project repo");
    if (!await plainBranch(repo, branch)) deny(branch, "branch must be a plain branch name");
    if (!await configuredRemote(repo, remote)) deny(remote, "remote is not configured in the repo");
    const { urls, defaultBranch } = await resolveRemote(repo, remote);
    if (await protectedBranch(repo, remote, branch) || defaultBranch.kind !== "branches"
      || defaultBranch.branches.some((name) => sameBranch(name, branch))) {
      deny(branch, "branch is the repo's main or default branch");
    }
    await pushChecked(repo, urls, branch);
    return { pushed: true, remote, branch };
  } catch (err) {
    if (err instanceof RpcError) throw err;
    throw new RpcError("internal", err instanceof Error ? err.message : String(err));
  }
};

export function register(daemon: DaemonHost): void {
  daemon.registerVerb(VERB, handlePush);
}

export const command: Command = {
  name: VERB,
  help: "push <repo> <remote> <branch>: git push through the daemon (fenced Lead only)",
  async run(env, args) {
    const [repo, remote, branch] = args;
    if (args.length !== 3 || repo === undefined || remote === undefined || branch === undefined) {
      throw new CliError(2, "usage: quaqua push <repo> <remote> <branch>");
    }
    return JSON.stringify(await rpcCall(env, VERB, { repo, remote, branch }), null, 2);
  },
};
