import type { DatabaseSync } from "../../core/db/sqlite.js";
import { BAD_REQUEST, RpcError, type JsonValue, type RpcRequest } from "../../core/rpc/index.js";
import { dirname } from "node:path";
import { realpathSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { COS_ROLE, cosLaunch, type CosLaunch } from "../../governance/config/index.js";
import { NATIVE_HARNESSES } from "../../governance/config/parse.js";
import { Registry, type HarnessDriver } from "../../orchestration/driver/index.js";
import { acceptTrustDialog, QUICK_LIMIT_MS, Reply, TRUST_DIALOG_BUDGET_MS, WAIT_SLACK_MS, type HerdrClient } from "../../orchestration/herdr/index.js";
import { openAgentOn, parentPid, paneAgentSession } from "./peer.js";
import {
  isHarness,
  procFacts,
  rowBinding,
  writeRowBinding,
  unsupportedPlatform,
  type Child,
  type CosBinding,
  type ProcFacts,
} from "./bind.js";

export const COS_START = "cos.start";
export const COS_ADOPT = "cos.adopt";

const START_TIMEOUT_MS = 60_000;
/**
 * The readiness window a recorded session gets on its first attempt. herdr waits the
 * whole window and answers `timeout` when the harness rejects an id, so the full one
 * is 60 s of waiting for a refusal it cannot tell from a slow start; a session it
 * takes is ready in under a second. Half the window is herdr's own default for
 * `agent start --timeout` and leaves room for a large session that replays slowly.
 */
export const RESUME_TIMEOUT_MS = START_TIMEOUT_MS / 2;
/** How long one readiness poll waits for the child the launch added. */
export const FIND_DEADLINE_MS = 10_000;
const FIND_POLL_MS = 50;
/**
 * Longest a `cos.start` can hold the caller that asked for it, counting every wait the
 * daemon can burn on one path: the recorded-session attempt and the fresh retry at
 * their own readiness windows, the backstop herdr gets past each window, one readiness
 * poll per attempt, and — since either attempt can draw the harness's first-run trust
 * dialog — one dialog per attempt. A failed attempt spends either that dialog or one
 * failure read, never both, and the dialog is the larger of the two. The pane reads
 * around the attempts (the pane list, the process info before the launch, the check
 * after a failed one, the session read for the binding) are herdr calls too, each
 * bounded by the client's quick limit. A healthy start answers at once, so this bound
 * costs nothing until something is wrong; then it is the point, because the caller
 * must still be listening when the retry binds the CoS.
 */
export const COS_START_DEADLINE_MS =
  RESUME_TIMEOUT_MS + START_TIMEOUT_MS +
  2 * (WAIT_SLACK_MS + FIND_DEADLINE_MS + TRUST_DIALOG_BUDGET_MS) +
  4 * QUICK_LIMIT_MS;
/** How far the ancestry walk goes looking for a harness process name. */
const MAX_ANCESTRY = 64;

/** What the daemon needs to start or adopt the CoS. */
export interface CosVerbDeps {
  runsDir: string;
  db: DatabaseSync;
  herdr: HerdrClient;
  /** The kernel view; a test seam only, as for the resolver. */
  proc?: ProcFacts;
  sleep?: (ms: number) => Promise<unknown>;
  findMs?: number;
}

export interface Started {
  kind: "started" | "resumed" | "live" | "adopted" | "none";
  pane: string | null;
  pid: number | null;
}

/** `req` plus the one field the daemon sets from the socket peer: the caller's pid. */
export interface CosRequest extends RpcRequest {
  caller_pid?: number | null;
}

/** A failed launch, carrying herdr's own code when it answered at all. */
class LaunchRefusal extends Error {
  constructor(message: string, readonly herdrCode: string | null) {
    super(message);
    this.name = "LaunchRefusal";
  }
}

function refuse(verb: string, message: string): RpcError {
  return new RpcError("refused", `${verb}: ${message}`);
}

function bad(message: string): RpcError {
  return new RpcError(BAD_REQUEST, message);
}

function arg(args: JsonValue | undefined, key: string): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const v = (args as Record<string, unknown>)[key];
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function object(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function proc(deps: CosVerbDeps): ProcFacts {
  return deps.proc ?? procFacts();
}

/** The farm: the workspace root `runsDir` sits under, as the kernel reports it. */
function workspaceRoot(deps: CosVerbDeps): string {
  const root = dirname(deps.runsDir);
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

/** Every harness name the kernel could record for an agent: the caller rule reads this. */
function harnessNames(db: DatabaseSync): Set<string> {
  const names = new Set<string>(NATIVE_HARNESSES);
  try {
    for (const row of db.prepare("SELECT name, spec FROM harness").all() as Array<{ name: string; spec: string | null }>) {
      names.add(row.name);
      try {
        const spec = row.spec === null ? null : object(JSON.parse(row.spec));
        if (typeof spec?.herdr_kind === "string") names.add(spec.herdr_kind);
      } catch {
        // a harness row the engine cannot parse still names itself
      }
    }
  } catch {
    // no harness table: the native names are all this engine launches
  }
  return names;
}

/**
 * The caller rule (design note §1): a caller may start or adopt the CoS only when
 * no ancestor of its process is a harness and no engine row places an agent in its
 * pane. A process can rename its own `comm` but never an ancestor's, so this names
 * an agent herdr has not named (a hand-launched claude with no herdr name). A
 * caller in a plain shell pane, or in no pane, is allowed: it can at most trigger
 * a start or an adopt that the kernel scan then decides, and gains no identity.
 * A pane whose only open row is the CoS's own `cos` row counts as a plain shell:
 * that row names the CoS, whose identity the binding and the kernel scan decide,
 * so a cold start can be run from the leftover shell of the pane it records.
 */
function refuseCaller(verb: string, deps: CosVerbDeps, req: CosRequest): void {
  const harness = harnessNames(deps.db);
  const seen = new Set<number>();
  let pid = typeof req.caller_pid === "number" && req.caller_pid > 0 ? req.caller_pid : null;
  while (pid !== null && !seen.has(pid) && seen.size < MAX_ANCESTRY) {
    seen.add(pid);
    const comm = proc(deps).comm(pid);
    if (comm !== null && harness.has(comm.trim().split("/").pop() ?? "")) {
      throw refuse(
        verb,
        `it starts or adopts the CoS, so it runs from outside every harness: pid ${pid} is '${comm.trim()}' in ` +
          `this caller's ancestry. Run \`quaqua up\` from a plain shell`,
      );
    }
    pid = proc(deps).parent(pid) ?? parentPid(pid);
  }
  const pane = req.caller_pane;
  if (pane == null) return;
  const holder = openAgentOn(deps.db, pane);
  if (holder !== null) {
    throw refuse(verb, `pane ${pane} holds the open agent '${holder.name}': run \`quaqua up\` from a plain shell`);
  }
}

/** The pane's shell pid and foreground process group, from `pane process-info`. */
async function paneProcess(herdr: HerdrClient, pane: string): Promise<{ shell: number; fg: number | null }> {
  let reply: Reply;
  try {
    reply = await herdr.paneProcessInfo(pane);
  } catch (err) {
    throw new Error(`herdr pane process-info ${pane}: ${message(err)}`);
  }
  if (!reply.ok) throw new Error(`pane '${pane}' reports no process info: ${reply.body.trim()}`);
  const info = object(object(object(JSON.parse(reply.body)).result).process_info);
  const shell = info.shell_pid;
  if (typeof shell !== "number" || shell <= 0) throw new Error(`pane ${pane} reports no shell pid`);
  return { shell, fg: typeof info.foreground_process_group_id === "number" ? info.foreground_process_group_id : null };
}

/** The session herdr reports for the pane, as the `up` resume hint; `""` when none. */
async function paneSessionOf(herdr: HerdrClient, pane: string): Promise<string> {
  try {
    const reply = await herdr.paneGet(pane);
    if (!reply.ok) return "";
    return paneAgentSession(object(JSON.parse(reply.body))) ?? "";
  } catch {
    return "";
  }
}

/** One process the kernel scan allows to be the CoS. */
interface Candidate {
  pid: number;
  pane: string;
}

/**
 * The kernel scan (design note §1): a pid whose parent is a herdr pane's shell, whose
 * executable passes the harness test, whose working directory is the workspace root,
 * and whose pane holds no open non-cos engine row. Nothing herdr names a process or a
 * pane enters this: a pane id, a token, a label or a reported session proves nothing.
 */
async function scan(deps: CosVerbDeps, launch: CosLaunch): Promise<{ candidates: Candidate[]; panes: Map<string, number> }> {
  const root = workspaceRoot(deps);
  const facts = proc(deps);
  const panes = new Map<string, number>();
  const candidates: Candidate[] = [];
  let list: unknown[];
  try {
    const reply = await deps.herdr.paneList();
    if (!reply.ok) throw new Error(reply.body.trim());
    const parsed = object(object(JSON.parse(reply.body)).result).panes;
    list = Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    throw refuse(COS_ADOPT, `herdr pane list: ${message(err)}`);
  }
  for (const raw of list) {
    const pane = object(raw);
    if (typeof pane.pane_id !== "string") continue;
    let shell: number;
    try {
      shell = (await paneProcess(deps.herdr, pane.pane_id)).shell;
    } catch {
      continue;
    }
    panes.set(pane.pane_id, shell);
    if (openAgentOn(deps.db, pane.pane_id) !== null) continue;
    for (const child of facts.children(shell)) {
      if (!onHarness(deps, child, launch)) continue;
      if (facts.cwd(child.pid) !== root) continue;
      candidates.push({ pid: child.pid, pane: pane.pane_id });
    }
  }
  return { candidates, panes };
}

/** The executable test, by resolved path where that is provable (§2.4-2.5). */
function onHarness(deps: CosVerbDeps, child: Child, launch: CosLaunch): boolean {
  if ((child.exe.trim().split("/").pop() ?? "") !== launch.herdr_kind) return false;
  // `claude` proves by the file it runs; `pi` proves only its kernel name.
  return isHarness(child.pid, launch.herdr_kind, proc(deps), { byExecutable: launch.herdr_kind === "claude" });
}

function launchOf(db: DatabaseSync): CosLaunch {
  try {
    return cosLaunch(db);
  } catch (err) {
    throw refuse(COS_ADOPT, `the CoS launch is not configured: ${message(err)}`);
  }
}

/** The harness the replay names: the row's own record, else the configured harness. */
function bindingOf(deps: CosVerbDeps, pane: string, pid: number, launch: CosLaunch, session: string): CosBinding {
  const facts = proc(deps);
  const bootId = facts.bootId();
  const startTicks = facts.startTicks(pid);
  if (bootId === null || startTicks === null) throw new Error(`pid ${pid} vanished before it could be bound`);
  return { paneId: pane, pid, startTicks, bootId, harness: launch.herdr_kind, session };
}

/** Binds in one transaction: the row lands whole, or the previous binding stands. */
function bindRow(deps: CosVerbDeps, verb: string, binding: CosBinding): void {
  deps.db.exec("BEGIN");
  try {
    writeRowBinding(deps.db, binding);
    deps.db.exec("COMMIT");
  } catch (err) {
    try {
      deps.db.exec("ROLLBACK");
    } catch {
      // the transaction was already closed
    }
    throw refuse(verb, `the binding could not be written: ${message(err)}`);
  }
}

/**
 * `cos.adopt {}`: binds the single harness the kernel scan allows — no pane is
 * named by the caller, so nothing anyone names chooses the CoS. Zero candidates is
 * `none` (up starts one); two or more is refused with every pid and pane named.
 */
export async function adoptCos(deps: CosVerbDeps, req: CosRequest): Promise<JsonValue> {
  if (!proc(deps).supported) throw refuse(COS_ADOPT, unsupportedPlatform());
  refuseCaller(COS_ADOPT, deps, req);
  const launch = launchOf(deps.db);
  const { candidates } = await scan(deps, launch);
  if (candidates.length === 0) return { kind: "none", pane: null, pid: null } satisfies Started;
  if (candidates.length > 1) {
    throw refuse(
      COS_ADOPT,
      `${candidates.length} harnesses could be the CoS (${candidates
        .map((c) => `pid ${c.pid} in pane ${c.pane}`)
        .join(", ")}); quit all but one, then run \`quaqua up\``,
    );
  }
  const only = candidates[0]!;
  // The run the daemon already bound is this very process: say live, write nothing.
  const held = rowBinding(deps.db);
  if (held !== null && held.pid === only.pid) return { kind: "live", pane: only.pane, pid: only.pid } satisfies Started;
  const session = await paneSessionOf(deps.herdr, only.pane);
  bindRow(deps, COS_ADOPT, bindingOf(deps, only.pane, only.pid, launch, session));
  return { kind: "adopted", pane: only.pane, pid: only.pid } satisfies Started;
}

/**
 * `cos.start {pane, resume?}`: launches the harness in the pane the caller names and
 * binds only a child that was not there before the request (design note §2). Naming
 * a pane grants nothing: a process that already existed is never bound.
 */
export async function startCos(deps: CosVerbDeps, req: CosRequest): Promise<JsonValue> {
  if (!proc(deps).supported) throw refuse(COS_START, unsupportedPlatform());
  const pane = arg(req.args as JsonValue, "pane");
  if (pane === null) throw bad(`${COS_START} needs {pane}`);
  const resume = arg(req.args as JsonValue, "resume");
  refuseCaller(COS_START, deps, req);
  const launch = launchOf(deps.db);
  const { candidates } = await scan(deps, launch);
  if (candidates.length > 0) {
    throw refuse(
      COS_START,
      `a harness is already running (${candidates.map((c) => `pid ${c.pid} in pane ${c.pane}`).join(", ")}); ` +
        `run \`quaqua up\`, which adopts it`,
    );
  }
  // The CoS's own open row names this pane on a cold start: only another agent's
  // row refuses. A row named 'cos' with another role is that other agent's.
  const holder = openAgentOn(deps.db, pane);
  if (holder !== null) throw refuse(COS_START, `pane ${pane} holds the open agent '${holder.name}'`);
  const root = workspaceRoot(deps);
  let shell: number;
  let fg: number | null;
  try {
    ({ shell, fg } = await paneProcess(deps.herdr, pane));
  } catch (err) {
    throw refuse(COS_START, message(err));
  }
  if (fg !== null && fg !== shell) {
    throw refuse(COS_START, `pane ${pane} is busy (foreground process group ${fg}, shell ${shell}): quit what runs there first`);
  }
  if (proc(deps).cwd(shell) !== root) {
    throw refuse(COS_START, `pane ${pane}'s shell runs in ${proc(deps).cwd(shell) ?? "no directory"}, not the workspace root; \`cd ${root}\` in pane ${pane}`);
  }
  const driver = Registry.native().get(launch.harness);
  const resumeArgs = resume === null ? null : driver?.resumeArgs(resume) ?? null;
  // Which attempt is the one that bound: the kind it reports is how the caller knows
  // a recorded id was left behind, so it follows the attempt, not the request.
  let resumed = resumeArgs !== null;
  let fresh: number;
  try {
    fresh = await launchIn(deps, launch, driver, pane, shell, [...launch.agentArgs(), ...(resumeArgs ?? [])],
      resumeArgs === null ? START_TIMEOUT_MS : RESUME_TIMEOUT_MS);
  } catch (err) {
    // A recorded session id the harness will not take is told apart by structure,
    // never by the words in a message: resume args went into the launch, and the
    // attempt left the pane back at its own shell with nothing of it running.
    // Every refusal that never reached the launch (a busy pane, a shell in another
    // directory, a harness already running, another agent's row) threw above this
    // line, and an attempt that left a harness in the pane leaves a pane a second
    // start must not use. So this one starts fresh in the same pane; the rest keep
    // their message, and the kind says which session this CoS actually runs.
    if (resumeArgs === null || !(await paneAtPrompt(deps, pane, shell))) {
      throw refuse(COS_START, `${message(err)}${stillComingUp(err, pane)}`);
    }
    try {
      fresh = await launchIn(deps, launch, driver, pane, shell, launch.agentArgs(), START_TIMEOUT_MS);
    } catch (retry) {
      throw refuse(COS_START, message(retry));
    }
    resumed = false;
  }
  const session = await paneSessionOf(deps.herdr, pane);
  bindRow(deps, COS_START, bindingOf(deps, pane, fresh, launch, session));
  return { kind: resumed ? "resumed" : "started", pane, pid: fresh } satisfies Started;
}

/**
 * One launch attempt: herdr starts the harness in the pane and waits up to `windowMs`
 * for it to be ready, and only a child this attempt added is returned. Failures are
 * plain errors; the caller names the verb.
 */
async function launchIn(
  deps: CosVerbDeps,
  launch: CosLaunch,
  driver: HarnessDriver | null,
  pane: string,
  shell: number,
  argv: readonly string[],
  windowMs: number,
): Promise<number> {
  const before = new Set(proc(deps).children(shell).map((child) => child.pid));
  const born = proc(deps).nowTicks();
  if (born === null) throw new Error(unsupportedPlatform());
  let reply: Reply;
  try {
    reply = await deps.herdr.agentStart(COS_ROLE, launch.herdr_kind, pane, windowMs, argv);
  } catch (err) {
    throw new Error(`herdr agent start in pane ${pane}: ${message(err)}`);
  }
  if (!reply.ok && reply.errorCode() === "agent_not_ready" && driver?.trustsFolderDialog()) {
    // The harness drew its first-run trust dialog; answer it in the pane, by id.
    await acceptTrustDialog(deps.herdr, pane);
  } else if (!reply.ok) {
    throw new LaunchRefusal(await clashOrFailure(deps, pane, reply), reply.errorCode());
  }
  try {
    return await newHarness(deps, shell, before, born, launch);
  } catch (err) {
    throw new Error(
      `${message(err)}. The daemon launched a '${launch.herdr_kind}' in pane ${pane}; it is bound to nothing — ` +
        `the next \`quaqua up\` adopts it there, or quit it in the pane first`,
    );
  }
}

/**
 * What a `timeout` from herdr leaves behind: it gives up waiting at its window but does
 * not stop the harness, so one that is merely slow may still be starting in the pane.
 * Nothing was bound and nothing was killed, and the next `quaqua up` adopts it there.
 */
function stillComingUp(err: unknown, pane: string): string {
  if (!(err instanceof LaunchRefusal) || err.herdrCode !== "timeout") return "";
  return `; the harness may still be coming up in pane ${pane}: run \`quaqua up\` again and it is adopted there`;
}

/** Whether the pane is back at its own shell: nothing of a failed attempt holds it. */
async function paneAtPrompt(deps: CosVerbDeps, pane: string, shell: number): Promise<boolean> {
  try {
    const now = await paneProcess(deps.herdr, pane);
    return now.shell === shell && (now.fg === null || now.fg === shell);
  } catch {
    return false;
  }
}

/** The refusal a failed launch gets: a squatted herdr name names its holder. */
async function clashOrFailure(deps: CosVerbDeps, pane: string, reply: Reply): Promise<string> {
  if (reply.errorCode() === "agent_name_clash") {
    let holder = "";
    try {
      const list = await deps.herdr.agentList();
      const agents = object(object(JSON.parse(list.body)).result).agents;
      for (const raw of Array.isArray(agents) ? agents : []) {
        const agent = object(raw);
        if (agent.name === COS_ROLE) holder = typeof agent.pane_id === "string" ? agent.pane_id : "another pane";
      }
    } catch {
      // an unreadable list names no holder, but nothing was launched
    }
    return `pane ${holder || "another pane"} holds the herdr name '${COS_ROLE}'; quit it there, then run \`quaqua up\`. Nothing was launched in pane ${pane}`;
  }
  let tail = "";
  try {
    const read = await deps.herdr.paneRead(pane, 12);
    if (read.ok) tail = read.body.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean).slice(-4).join(" | ");
  } catch {
    // no pane words to add
  }
  return `herdr agent start --kind in pane ${pane} failed: ${reply.body.trim()}${tail ? `: ${tail}` : ""}`;
}

/**
 * The one child the launch added: absent from the pre-launch snapshot, born after the
 * request, and passing the harness test (design note §2.3). Two or more is refused.
 */
async function newHarness(
  deps: CosVerbDeps,
  shell: number,
  before: Set<number>,
  born: number,
  launch: CosLaunch,
): Promise<number> {
  const sleep = deps.sleep ?? ((ms: number) => setTimeout(ms));
  const deadline = Date.now() + (deps.findMs ?? FIND_DEADLINE_MS);
  let seen: Child[] = [];
  for (;;) {
    seen = proc(deps)
      .children(shell)
      .filter((child) => !before.has(child.pid))
      .filter((child) => (proc(deps).startTicks(child.pid) ?? -1) >= born - 1)
      .filter((child) => onHarness(deps, child, launch));
    if (seen.length === 1) return seen[0]!.pid;
    if (seen.length > 1) {
      throw new Error(`the launch left ${seen.length} new '${launch.herdr_kind}' processes under shell ${shell} (${seen.map((c) => c.pid).join(", ")})`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`no new '${launch.herdr_kind}' process appeared under shell ${shell}`);
    }
    await sleep(FIND_POLL_MS);
  }
}
