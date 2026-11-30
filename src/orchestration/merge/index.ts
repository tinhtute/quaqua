import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve as resolvePath } from "node:path";
import { checkOrchestration, refuse, type Refusal } from "../../governance/authority/policy.js";
import { protectedBranch } from "../../governance/authority/push.js";
import { CliError, EXIT_USAGE, rpcCall, type CliEnv, type Install } from "../../cli/index.js";
import { setting } from "../../governance/config/store.js";
import type { DaemonCtx, DaemonHost } from "../../core/contracts/index.js";
import { internalError } from "../../daemon/types.js";
import { BAD_REQUEST, RpcError, type JsonValue, type RpcRequest } from "../../core/rpc/index.js";

export interface Entry {
  branch: string;
  sha?: string | null;
}

export interface Request {
  repo: string;
  integ: string;
  entries: readonly Entry[];
  /** Runs in a fresh worktree; include any dependency setup the check needs. */
  check?: string | null;
}

export type Merged = { branch: string; head: string; merged_now: boolean };

type MergeCode = "merge_failed" | "check_failed" | "base_broken" | "merge_conflict" | "sha_moved";

export class MergeError extends Error {
  constructor(readonly code: MergeCode, message: string) {
    super(message);
    this.name = "MergeError";
  }
}

const operational = (message: string) => new MergeError("merge_failed", message);
const errorText = (err: unknown) => err instanceof Error ? err.message : String(err);

export function isFullSha(sha: string): boolean {
  return /^[\da-f]{40}$/i.test(sha);
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

function repositoryEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" } as NodeJS.ProcessEnv;
  for (const key of [
    "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_NAMESPACE",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX",
  ]) delete env[key];
  return env;
}

type GitConfig = readonly (readonly [string, string])[];

function git(dir: string, args: readonly string[], config: GitConfig = []): Promise<GitResult> {
  const env = {
    ...repositoryEnv(), GIT_AUTHOR_NAME: "qq", GIT_AUTHOR_EMAIL: "qq@local",
    GIT_COMMITTER_NAME: "qq", GIT_COMMITTER_EMAIL: "qq@local",
  } as NodeJS.ProcessEnv;
  if (config.length > 0) {
    const offset = Number(env.GIT_CONFIG_COUNT ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw operational("invalid Git config count");
    for (const [i, [key, value]] of config.entries()) {
      env[`GIT_CONFIG_KEY_${offset + i}`] = key;
      env[`GIT_CONFIG_VALUE_${offset + i}`] = value;
    }
    env.GIT_CONFIG_COUNT = String(offset + config.length);
  }
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", dir, ...args], { env, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && typeof err.code !== "number") reject(err);
      else resolve({ code: typeof err?.code === "number" ? err.code : 0, stdout, stderr });
    });
  });
}

export async function resolve(dir: string, rev: string): Promise<string | undefined> {
  const out = await git(dir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`])
    .catch(() => undefined);
  const sha = out?.stdout.trim();
  return out?.code === 0 && sha && isFullSha(sha) ? sha : undefined;
}

export async function protectedInteg(repo: string, integ: string): Promise<boolean> {
  if (["main", "master"].includes(integ.toLowerCase())) return true;
  const config = await git(repo, ["config", "init.defaultBranch"]).catch(() => undefined);
  if (config?.code === 0 && config.stdout.trim().toLowerCase() === integ.toLowerCase()) return true;
  const out = await git(repo, ["remote"]).catch(() => undefined);
  const remotes = out?.code === 0 ? out.stdout.trim().split("\n").filter(Boolean) : [];
  for (const remote of remotes.length ? remotes : ["origin"]) {
    if (await protectedBranch(repo, remote, integ)) return true;
  }
  return false;
}

async function findWorktree(repo: string, integRef: string): Promise<string | undefined> {
  const list = await git(repo, ["worktree", "list", "--porcelain", "-z"]);
  if (list.code !== 0) throw operational(`cannot list worktrees: ${list.stderr.trim()}`);
  let dir: string | undefined;
  for (const item of list.stdout.split("\0")) {
    if (!item) dir = undefined;
    else if (item.startsWith("worktree ")) dir = item.slice("worktree ".length);
    else if (item === `branch ${integRef}`) return dir;
  }
  return undefined;
}

export const INTEG_CHECK_CMD = "cargo check --workspace --locked";
export const BUN_INTEG_CHECK_CMD = "bun install --frozen-lockfile && bun run test";
export const BUN_SUBDIR_INTEG_CHECK_CMD = "cd ts && bun install --frozen-lockfile && bun run test";
export const TS_INTEG_CHECK_CMD = "npm ci && npm test";
export const TS_SUBDIR_INTEG_CHECK_CMD = "cd ts && npm ci && npm test";

export async function resolveCheck(explicit: string | null | undefined, integ: string, target: string): Promise<string | undefined> {
  if (explicit != null) return explicit.trim() ? explicit : undefined;
  if (!integ.endsWith("-integ")) return undefined;
  const cargo = await stat(join(target, "Cargo.toml")).catch(() => undefined);
  if (cargo?.isFile()) return INTEG_CHECK_CMD;
  const tsBunLock =
    (await stat(join(target, "ts", "bun.lock")).catch(() => undefined)) ??
    (await stat(join(target, "ts", "bun.lockb")).catch(() => undefined));
  if (tsBunLock?.isFile()) return BUN_SUBDIR_INTEG_CHECK_CMD;
  const rootBunLock =
    (await stat(join(target, "bun.lock")).catch(() => undefined)) ??
    (await stat(join(target, "bun.lockb")).catch(() => undefined));
  if (rootBunLock?.isFile()) return BUN_INTEG_CHECK_CMD;
  const tsLock = await stat(join(target, "ts", "package-lock.json")).catch(() => undefined);
  if (tsLock?.isFile()) return TS_SUBDIR_INTEG_CHECK_CMD;
  const rootLock = await stat(join(target, "package-lock.json")).catch(() => undefined);
  if (rootLock?.isFile()) return TS_INTEG_CHECK_CMD;
  return undefined;
}

async function clean(dir: string, trackedOnly = false): Promise<boolean> {
  const out = await git(dir, trackedOnly ? ["status", "--porcelain", "--untracked-files=no"] : ["status", "--porcelain"]);
  if (out.code !== 0) throw operational(`cannot read worktree status: ${out.stderr.trim()}`);
  return out.stdout === "";
}

async function runCheck(dir: string, command: string | undefined): Promise<boolean> {
  if (command === undefined) return true;
  const passed = await new Promise<boolean>((resolve) => {
    const child = spawn("sh", ["-c", command], { cwd: dir, env: repositoryEnv(), stdio: ["ignore", "inherit", "inherit"] });
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  return passed && await clean(dir, true).catch(() => false);
}

async function ensureBranch(dir: string, ref: string): Promise<void> {
  const actual = await git(dir, ["symbolic-ref", "--quiet", "HEAD"]);
  if (actual.code !== 0 || actual.stdout.trim() !== ref) throw operational("integration worktree changed branches");
}

async function inWorktree<T>(
  repo: string, start: string, mode: "attached" | "detached" | "candidate",
  work: (dir: string, branch?: string) => Promise<T>,
): Promise<T> {
  const temp = await mkdtemp(join(tmpdir(), "qq-merge-"));
  const branch = mode === "candidate" ? basename(temp) : undefined;
  const args = branch ? ["-b", branch] : mode === "detached" ? ["--detach"] : [];
  let added = false;
  try {
    const result = await git(repo, ["worktree", "add", ...args, "--", temp, start]);
    if (result.code !== 0) throw operational(`cannot open a worktree on '${start}': ${result.stderr.trim()}`);
    added = true;
    return await work(temp, branch);
  } finally {
    if (added) {
      await git(repo, ["worktree", "remove", "--force", "--", temp]).catch(() => {});
      if (branch) await git(repo, ["branch", "-D", "--", branch]).catch(() => {});
    }
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}

async function mergeTip(dir: string, branch: string, tip: string, config: GitConfig = []): Promise<string> {
  const result = await git(dir, ["merge", "--no-edit", tip], config);
  if (result.code !== 0) {
    if (await resolve(dir, "MERGE_HEAD")) {
      const aborted = await git(dir, ["merge", "--abort"]);
      if (aborted.code !== 0) throw operational(`git merge --abort failed: ${aborted.stderr.trim()}`);
      throw new MergeError("merge_conflict", `merge conflict merging '${branch}'`);
    }
    throw operational(`cannot merge '${branch}': ${result.stderr.trim()}`);
  }
  const head = await resolve(dir, "HEAD");
  if (!head) throw operational("cannot read merge HEAD");
  return head;
}

async function checkAt(dir: string, command: string, head: string): Promise<boolean> {
  return await runCheck(dir, command) && (await resolve(dir, "HEAD")) === head;
}

async function mergeConfig(dir: string): Promise<[string, string][]> {
  const out = await git(dir, ["config", "--null", "--get-regexp", "^(merge|gpg)\\.|^(commit\\.gpgsign|user\\.signingkey)$"]);
  if (out.code !== 0 && out.code !== 1) throw operational("cannot read integration merge policy");
  const config = out.stdout.split("\0").filter(Boolean).map((entry): [string, string] => {
    const separator = entry.indexOf("\n");
    return separator === -1 ? [entry, "true"] : [entry.slice(0, separator), entry.slice(separator + 1)];
  });
  const ssh = config.findLast(([key]) => key === "gpg.format")?.[1] === "ssh";
  return config.map(([key, value]) => {
    const sshKeyFile = ssh && key === "user.signingkey" && !/^(?:key::|ssh-)/.test(value);
    const sshFile = sshKeyFile || key === "gpg.ssh.allowedsignersfile" || key === "gpg.ssh.revocationfile";
    const relative = value && !isAbsolute(value) && !value.startsWith("~") && !value.startsWith("%(prefix)/");
    return [key, sshFile && relative ? resolvePath(dir, value) : value];
  });
}

async function checkedMerge(
  dir: string, ref: string, before: string, branch: string, tip: string, command: string,
): Promise<string> {
  const optionsKey = `branch.${ref.slice("refs/heads/".length)}.mergeOptions`;
  const options = await git(dir, ["config", "--get", optionsKey]);
  if (options.code !== 0 && options.code !== 1) throw operational(`cannot read ${optionsKey}`);
  const mode = options.code === 0 ? "candidate" : "detached";
  const targetConfig = await mergeConfig(dir);
  const head = await inWorktree(dir, before, mode, async (candidate, scratch) => {
    const config: GitConfig = scratch
      ? [...targetConfig, [`branch.${scratch}.mergeOptions`, options.stdout.replace(/\n$/, "")]]
      : targetConfig;
    const merged = await mergeTip(candidate, branch, tip, config);
    if ((await git(candidate, ["merge-base", "--is-ancestor", tip, merged])).code !== 0) {
      throw operational(`merge did not commit reviewed branch '${branch}'`);
    }
    return await checkAt(candidate, command, merged) ? merged : undefined;
  });
  if (!head) {
    const basePassed = await inWorktree(dir, before, "detached", (base) => checkAt(base, command, before));
    throw basePassed
      ? new MergeError("check_failed", `check failed with '${branch}' merged; merge discarded`)
      : new MergeError("base_broken", `check fails on the integration base without '${branch}'; queue held`);
  }
  await ensureBranch(dir, ref);
  if ((await resolve(dir, "HEAD")) !== before || !await clean(dir)) {
    throw operational("integration worktree changed during merge check");
  }
  // mergeTip already applied the signature policy to the reviewed tip, not the generated merge commit.
  const result = await git(dir, [
    "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-verify-signatures", head,
  ], [[optionsKey, ""]]);
  if (result.code !== 0) throw operational(`cannot publish checked merge for '${branch}': ${result.stderr.trim()}`);
  return head;
}

async function applyPlan(
  dir: string, req: Request, integRef: string, plan: readonly { branch: string; tip: string }[],
): Promise<Merged[]> {
  await ensureBranch(dir, integRef);
  if (!await clean(dir)) throw operational(`worktree ${dir} is dirty`);
  const command = await resolveCheck(req.check, req.integ, dir);
  const merged: Merged[] = [];
  for (const { branch, tip } of plan) {
    await ensureBranch(dir, integRef);
    const before = await resolve(dir, "HEAD");
    if (!before) throw operational("cannot read integration HEAD");
    const contains = await git(dir, ["merge-base", "--is-ancestor", tip, before]);
    if (contains.code === 0) {
      merged.push({ branch, head: before, merged_now: false });
      continue;
    }
    if (contains.code !== 1) throw operational(`cannot check ancestry: ${contains.stderr.trim()}`);
    const head = command === undefined
      ? await mergeTip(dir, branch, tip)
      : await checkedMerge(dir, integRef, before, branch, tip, command);
    merged.push({ branch, head, merged_now: true });
  }
  return merged;
}

async function runQueue(req: Request): Promise<Merged[]> {
  if (await protectedInteg(req.repo, req.integ)) {
    throw operational(`integration branch '${req.integ}' is the repo's main or default branch`);
  }
  const integRef = `refs/heads/${req.integ}`;
  const legal = await git(req.repo, ["check-ref-format", "--branch", req.integ]);
  if (legal.code !== 0 || legal.stdout.trim() !== req.integ || !await resolve(req.repo, integRef)) {
    throw operational(`integration branch '${req.integ}' does not exist in ${req.repo}`);
  }
  const plan: { branch: string; tip: string }[] = [];
  for (const { branch, sha } of req.entries) {
    const ref = `refs/heads/${branch}`;
    const valid = await git(req.repo, ["check-ref-format", ref]);
    const tip = valid.code === 0 ? await resolve(req.repo, ref) : undefined;
    if (!tip) throw operational(`branch '${branch}' does not exist`);
    if (sha != null) {
      if (!isFullSha(sha)) throw operational(`'${sha}' is not a full 40-hex sha`);
      if (sha.toLowerCase() !== tip.toLowerCase()) {
        throw new MergeError("sha_moved", `'${branch}' moved after review (reviewed ${sha}, tip ${tip})`);
      }
    }
    plan.push({ branch, tip });
  }
  const existing = await findWorktree(req.repo, integRef);
  if (existing !== undefined) return applyPlan(existing, req, integRef, plan);

  return inWorktree(req.repo, req.integ, "attached", (dir) => applyPlan(dir, req, integRef, plan));
}

let lane: Promise<unknown> = Promise.resolve();

export function run(req: Request): Promise<Merged[]> {
  const queue = lane.then(() => runQueue(req)).catch((err: unknown) => {
    throw err instanceof MergeError ? err : operational(errorText(err));
  });
  lane = queue.catch(() => {});
  return queue;
}

function parseRequest(args: RpcRequest["args"]): Request {
  const bad = (message: string) => new RpcError(BAD_REQUEST, message);
  if (!args || typeof args !== "object" || Array.isArray(args)) throw bad("merge requires an argument object");
  if (Object.hasOwn(args, "check")) {
    throw bad("merge takes no 'check': the check is the daemon's merge.check setting");
  }
  if (typeof args.repo !== "string" || !args.repo || typeof args.integ !== "string" || !Array.isArray(args.entries)) {
    throw bad("merge requires repo, integ and entries");
  }
  const entries = args.entries.map((entry): Entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.branch !== "string" ||
      (entry.sha != null && typeof entry.sha !== "string")) {
      throw bad("merge entries need a branch and an optional sha");
    }
    return { branch: entry.branch, sha: entry.sha };
  });
  return { repo: args.repo, integ: args.integ, entries };
}

const refusal = (r: Refusal) => new RpcError("refused", `${r.caller} -> ${r.target}: ${r.reason}`);

export async function mergeVerb(ctx: DaemonCtx, req: RpcRequest): Promise<JsonValue> {
  const spec = parseRequest(req.args);
  const caller = req.caller;
  if (caller == null) throw new RpcError("refused", "merge needs an identified caller");
  let check: JsonValue | undefined;
  try {
    const decision = checkOrchestration(ctx.db, caller, "merge", "fenced");
    if (decision.kind === "refused") throw refusal(decision.refusal);
    if (await protectedInteg(spec.repo, spec.integ)) {
      const denied = refuse(ctx.db, caller, "merge", spec.integ, "integ is the repo's main or default branch");
      if (denied.kind === "refused") throw refusal(denied.refusal);
    }
    check = setting(ctx.db, "merge.check");
  } catch (err) {
    throw err instanceof RpcError ? err : internalError(err);
  }
  try {
    return { merged: await run({ ...spec, check: typeof check === "string" ? check : undefined }) };
  } catch (err) {
    throw err instanceof MergeError ? new RpcError(err.code, err.message) : internalError(err);
  }
}

export function register(daemon: Pick<DaemonHost, "registerVerb">): void {
  daemon.registerVerb("merge", mergeVerb);
}

export const MERGE_HELP = "merge '<json>': merge branches into the integration branch, one at a time";

/**
 * `quaqua merge '<json>'`, the one command shape the Rust binary shipped: the
 * argument is the verb's own request (`repo`, `integ`, `entries`), forwarded
 * unchanged, so the CLI never re-states the verb's fields.
 */
export async function mergeCmd(env: CliEnv, args: readonly string[]): Promise<string> {
  const raw = args[0];
  if (raw === undefined) throw new CliError(EXIT_USAGE, "usage: merge '<json>'");
  let request: JsonValue;
  try {
    request = JSON.parse(raw) as JsonValue;
  } catch (err) {
    throw new CliError(EXIT_USAGE, `bad json: ${err instanceof Error ? err.message : String(err)}`);
  }
  return JSON.stringify(await rpcCall(env, "merge", request), null, 2);
}

export const INSTALL: Install = (registry, daemon) => {
  if (daemon) register(daemon);
  registry.register({ name: "merge", help: MERGE_HELP, run: mergeCmd });
};
