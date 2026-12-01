import type { DatabaseSync } from "../../core/db/sqlite.js";
import { BAD_REQUEST, RpcError, type JsonValue, type RpcRequest } from "../../core/rpc/index.js";
import { setTimeout } from "node:timers/promises";
import { COS_ROLE, cosLaunch, type CosLaunch } from "../../governance/config/index.js";
import { Registry } from "../../orchestration/driver/index.js";
import { acceptTrustDialog, Reply, type HerdrClient } from "../../orchestration/herdr/index.js";
import { agentRowsOn, openAgentOn, paneAgentSession, type CosBinding } from "./peer.js";
import { verifyBinding, type Child, type CosBindings, type PaneFacts, type ProcFacts } from "./bind.js";

export const COS_START = "cos.start";
export const COS_ADOPT = "cos.adopt";

/** How long a freshly started harness has to answer, and to appear under the shell. */
const START_TIMEOUT_MS = 60_000;
const FIND_DEADLINE_MS = 5_000;
const FIND_POLL_MS = 50;

/** What the daemon needs to start or adopt the CoS. */
export interface CosVerbDeps {
  runsDir: string;
  db: DatabaseSync;
  herdr: HerdrClient;
  bindings: CosBindings;
  /** The kernel view; a test passes its own so start ticks and the boot id are injectable. */
  proc?: ProcFacts;
  /** The herdr workspace id pinned as the farm's, when no binding has pinned one yet. */
  workspaceId?: string;
  sleep?: (ms: number) => Promise<unknown>;
  /** How long to wait for the harness to appear under the pane shell; tests set 0. */
  findMs?: number;
}

export interface Started {
  kind: "started" | "resumed" | "live" | "adopted";
  pane: string;
  pid: number | null;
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

/** Keeps the database's one open `cos` row pointing at the pane the daemon bound. */
function pointCosRow(db: DatabaseSync, pane: string): void {
  const moved = db.prepare("UPDATE agent SET pane_id = ? WHERE role = 'cos' AND ended_ms IS NULL").run(pane);
  if (Number(moved.changes) > 0) return;
  db.prepare("INSERT INTO agent (name, role, started_ms, pane_id) VALUES ('cos', 'cos', ?, ?)").run(Date.now(), pane);
}

/** The pane the open `cos` row points at, or null. */
function cosRowPane(db: DatabaseSync): string | null {
  const row = db
    .prepare("SELECT pane_id FROM agent WHERE role = 'cos' AND ended_ms IS NULL ORDER BY id DESC LIMIT 1")
    .get() as { pane_id: string } | undefined;
  return typeof row?.pane_id === "string" && row.pane_id.length > 0 ? row.pane_id : null;
}

/**
 * The pane the daemon itself recorded as the CoS pane: the last binding it wrote,
 * else the open `cos` row. A caller never chooses which running process becomes
 * the CoS, so this is the only pane `cos.adopt` will bind.
 */
function recordedPane(deps: CosVerbDeps): string | null {
  return deps.bindings.current()?.paneId ?? cosRowPane(deps.db);
}

/** The herdr-listed agent in `pane`, or null: herdr names are display, but they do name a live agent. */
async function listedAgent(herdr: HerdrClient, pane: string): Promise<string | null> {
  try {
    const reply = await herdr.agentList();
    if (!reply.ok) return null;
    const agents = object(object(JSON.parse(reply.body)).result).agents;
    for (const raw of Array.isArray(agents) ? agents : []) {
      const agent = object(raw);
      if (agent.pane_id === pane && typeof agent.name === "string" && agent.name.length > 0) return agent.name;
    }
  } catch {
    return null;
  }
  return null;
}

/** The agent a pane hosts, from the engine's rows or herdr's list; null for a plain shell pane. */
async function agentOnPane(deps: CosVerbDeps, pane: string): Promise<string | null> {
  return agentRowsOn(deps.db, pane)[0]?.name ?? (await listedAgent(deps.herdr, pane));
}

/**
 * A caller that resolves to a pane hosting an agent may never start or adopt the
 * CoS. A caller in a plain shell pane with no agent, and a caller in no pane at
 * all, are allowed: they can at most make the daemon start or adopt the CoS pane
 * it already recorded, so they gain no identity from it. That is the remaining
 * limit of this design — with kernel facts alone a same-uid process that detaches
 * from every pane (`setsid`, `nohup … &`) cannot be told from a human shell.
 */
async function refuseCallerInAgentPane(verb: string, deps: CosVerbDeps, req: RpcRequest): Promise<void> {
  const pane = req.caller_pane;
  if (pane == null) return;
  const holder = await agentOnPane(deps, pane);
  if (holder === null) return;
  throw refuse(
    verb,
    `it starts or adopts the CoS, so it runs from outside every agent pane: '${holder}' speaks for pane ${pane}. ` +
      `Run \`quaqua up\` from a plain shell`,
  );
}

/** The pane facts herdr reports for `pane`, or null when the pane is gone. */
async function paneFactsOf(herdr: HerdrClient, pane: string): Promise<PaneFacts | null> {
  let workspaceId: string | null = null;
  try {
    const reply = await herdr.paneGet(pane);
    if (!reply.ok) return null;
    const detail = object(object(object(JSON.parse(reply.body)).result).pane);
    workspaceId = typeof detail.workspace_id === "string" ? detail.workspace_id : null;
  } catch {
    return null;
  }
  const shell = await shellPid(herdr, pane).catch(() => null);
  return { paneId: pane, workspaceId, shell };
}

/** The pane's shell pid, from `pane process-info`. */
async function shellPid(herdr: HerdrClient, pane: string): Promise<number> {
  let reply: Reply;
  try {
    reply = await herdr.paneProcessInfo(pane);
  } catch (err) {
    throw new Error(`herdr pane process-info ${pane}: ${message(err)}`);
  }
  if (!reply.ok) throw new Error(`herdr pane process-info ${pane}: ${reply.body.trim()}`);
  const info = object(object(object(JSON.parse(reply.body)).result).process_info);
  const shell = info.shell_pid;
  if (typeof shell !== "number" || shell <= 0) {
    throw new Error(`pane ${pane} reports no shell pid, so the harness process under it cannot be found`);
  }
  return shell;
}

/** The workspace id this farm is pinned to: the binding's, else the caller-supplied pin. */
function pinnedWorkspaceId(deps: CosVerbDeps): string | null {
  return deps.bindings.current()?.workspaceId ?? deps.workspaceId ?? null;
}

/**
 * The pane to bind, checked against the pinned farm workspace and the engine's
 * rows. A label never decides this: `herdr workspace rename` moves a label, and
 * the workspace id the daemon pinned at the first bind is what is compared.
 */
async function farmPane(verb: string, deps: CosVerbDeps, pane: string): Promise<PaneFacts> {
  const facts = await paneFactsOf(deps.herdr, pane);
  if (facts === null) throw refuse(verb, `pane '${pane}' is not a herdr pane`);
  const pinned = pinnedWorkspaceId(deps);
  if (facts.workspaceId === null) throw refuse(verb, `pane ${pane} is in no workspace the daemon can name`);
  if (pinned !== null && facts.workspaceId !== pinned) {
    throw refuse(verb, `pane ${pane} is in workspace ${facts.workspaceId}, not the farm's pinned ${pinned}`);
  }
  const holder = openAgentOn(deps.db, pane);
  if (holder !== null) throw refuse(verb, `pane ${pane} holds the open agent '${holder.name}'`);
  return facts;
}

/**
 * The harness pid: the single direct child of the pane's shell whose executable is
 * the one `up` launched. Two of them is ambiguous, none means the harness died.
 */
async function harnessPid(deps: CosVerbDeps, pane: string, executable: string): Promise<number> {
  const proc = deps.proc ?? deps.bindings.proc;
  const shell = await shellPid(deps.herdr, pane);
  const sleep = deps.sleep ?? ((ms: number) => setTimeout(ms));
  const deadline = Date.now() + (deps.findMs ?? FIND_DEADLINE_MS);
  let seen: Child[] = [];
  for (;;) {
    seen = proc.children(shell).filter((child) => child.exe.trim().split("/").pop() === executable);
    if (seen.length === 1) return seen[0]!.pid;
    if (seen.length > 1) {
      throw new Error(
        `pane ${pane} shell ${shell} started ${seen.length} '${executable}' processes (${seen
          .map((c) => c.pid)
          .join(", ")}); the CoS cannot be which one`,
      );
    }
    if (Date.now() >= deadline) {
      throw new Error(`pane ${pane} shell ${shell} has no '${executable}' child: the harness is not running under it`);
    }
    await sleep(FIND_POLL_MS);
  }
}

/** The harness's own last words in a pane, the explanation `herdr agent start` never gives. */
async function paneTail(herdr: HerdrClient, pane: string, lines = 12): Promise<string> {
  try {
    const reply = await herdr.paneRead(pane, lines);
    if (!reply.ok) return "";
    return reply.body.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).slice(-4).join(" | ");
  } catch {
    return "";
  }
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

/** The binding `verifyBinding` must accept, built from the facts the daemon just read. */
function bindingFor(
  deps: CosVerbDeps,
  facts: PaneFacts,
  pid: number,
  launch: CosLaunch,
  agentSession: string,
  by: string,
): CosBinding {
  const proc = deps.proc ?? deps.bindings.proc;
  const bootId = proc.bootId();
  const startTicks = proc.startTicks(pid);
  if (bootId === null || startTicks === null) {
    throw new Error(`pid ${pid} vanished before it could be bound`);
  }
  if (facts.workspaceId === null) throw new Error(`pane ${facts.paneId} is in no workspace the daemon can name`);
  const binding: CosBinding = {
    paneId: facts.paneId,
    pid,
    startTicks,
    bootId,
    harness: launch.harness,
    workspaceId: facts.workspaceId,
    agentSession,
    boundMs: Date.now(),
    by,
  };
  // The verb and the reload run the same check, so a binding this refuses can
  // never be one the daemon later honours.
  const checked = verifyBinding(binding, facts, proc);
  if (!checked.live) throw new Error(`the binding just made does not verify: ${checked.why}`);
  return binding;
}

function launchOf(db: DatabaseSync): CosLaunch {
  try {
    return cosLaunch(db);
  } catch (err) {
    throw refuse(COS_START, `the CoS launch is not configured: ${message(err)}`);
  }
}

/** The live binding, answered as a no-op before anything else happens. */
async function liveBinding(deps: CosVerbDeps): Promise<Started | null> {
  const held = deps.bindings.current();
  if (held === null) return null;
  const facts = await paneFactsOf(deps.herdr, held.paneId);
  const checked = deps.bindings.verify(facts);
  if (!checked.live || checked.binding === null) return null;
  return { kind: "live", pane: checked.binding.paneId, pid: checked.binding.pid };
}

/** Writes the binding and the `cos` row together: both land, or neither does. */
function bindTogether(deps: CosVerbDeps, binding: CosBinding): void {
  const previous = deps.bindings.current();
  deps.db.exec("BEGIN");
  try {
    pointCosRow(deps.db, binding.paneId);
    deps.bindings.set(binding);
    deps.db.exec("COMMIT");
  } catch (err) {
    try {
      deps.db.exec("ROLLBACK");
    } catch {
      // the transaction was already gone
    }
    try {
      if (previous === null) deps.bindings.clear();
    } catch {
      // a read-only runs dir cannot be rolled back; the row is the only casualty
    }
    throw err;
  }
}

/**
 * `cos.start {pane, resume?}`: `up` calls it instead of starting the agent itself.
 * The daemon starts the harness in the pane, finds the pid the pane shell started,
 * writes the binding and points the one open `cos` row at the pane — or stops
 * short and names exactly what it left behind.
 */
export async function startCos(deps: CosVerbDeps, req: RpcRequest): Promise<JsonValue> {
  const pane = arg(req.args as JsonValue, "pane");
  if (pane === null) throw bad(`${COS_START} needs {pane}`);
  const resume = arg(req.args as JsonValue, "resume");
  // A live binding is never replaced: the running CoS keeps its pane and its pid,
  // so even `up` run from the CoS pane changes nothing.
  const held = await liveBinding(deps);
  if (held !== null) return { ...held };
  await refuseCallerInAgentPane(COS_START, deps, req);
  const recorded = recordedPane(deps);
  if (recorded !== null && recorded !== pane && (await paneFactsOf(deps.herdr, recorded)) !== null) {
    throw refuse(
      COS_START,
      `the CoS pane the daemon recorded is ${recorded}, so a harness in ${pane} is not the CoS. ` +
        `Quit that harness and run \`quaqua up\``,
    );
  }
  const facts = await farmPane(COS_START, deps, pane);
  const launch = launchOf(deps.db);
  const driver = Registry.native().get(launch.harness);
  const resumeArgs = resume === null ? null : driver?.resumeArgs(resume) ?? null;
  const argv = [...launch.agentArgs(), ...(resumeArgs ?? [])];
  let reply: Reply;
  try {
    reply = await deps.herdr.agentStart(COS_ROLE, launch.herdr_kind, pane, START_TIMEOUT_MS, argv);
  } catch (err) {
    throw refuse(COS_START, `herdr agent start in pane ${pane}: ${message(err)}`);
  }
  if (!reply.ok && reply.errorCode() === "agent_name_clash") {
    // Any pane can hold the herdr name 'cos'. The pane is what the binding names,
    // so type the launch into the pane's own shell instead: no name, no clash.
    reply = await deps.herdr
      .paneRun(pane, [launch.herdr_kind, ...argv].map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" "))
      .catch((err: unknown) => Reply.err(`pane_run_failed: ${message(err)}`));
  }
  if (!reply.ok && reply.errorCode() === "agent_not_ready" && driver?.trustsFolderDialog()) {
    // The harness drew its first-run trust dialog. The daemon started it, so the
    // daemon answers it — in the pane by id, never by the herdr agent name.
    await acceptTrustDialog(deps.herdr, pane);
    reply = Reply.ok("{}");
  }
  if (!reply.ok && reply.errorCode() === "agent_name_clash") {
    throw refuse(
      COS_START,
      `pane ${pane} could not start the CoS: another pane holds the herdr name '${COS_ROLE}' and \`pane run\` failed too`,
    );
  }
  if (!reply.ok) {
    const tail = await paneTail(deps.herdr, pane);
    throw refuse(
      COS_START,
      `herdr agent start --kind ${launch.herdr_kind} in pane ${pane}: ${reply.body.trim()}${tail ? `: ${tail}` : ""}`,
    );
  }
  let pid: number;
  try {
    pid = await harnessPid(deps, pane, launch.herdr_kind);
  } catch (err) {
    // The harness is running with no binding and no row: say exactly which process
    // and which pane, so nothing is left as a mystery for the next `up`.
    const shell = await shellPid(deps.herdr, pane).catch(() => null);
    const leftovers = shell === null ? [] : (deps.proc ?? deps.bindings.proc).children(shell);
    const tail = await paneTail(deps.herdr, pane);
    throw refuse(
      COS_START,
      `${message(err)}. The daemon started a '${launch.herdr_kind}' harness in pane ${pane}` +
        (leftovers.length === 0
          ? "; it has already exited"
          : `; pid ${leftovers.map((c) => c.pid).join(", ")} is still running there and is bound to nothing — quit it in pane ${pane} and run \`quaqua up\``) +
        (tail ? `: ${tail}` : ""),
    );
  }
  const agentSession = await paneSessionOf(deps.herdr, pane);
  bindTogether(deps, bindingFor(deps, facts, pid, launch, agentSession, COS_START));
  return { kind: resumeArgs === null ? "started" : "resumed", pane, pid } satisfies Started;
}

/**
 * `cos.adopt {pane}`: the pane the daemon already recorded as the CoS pane hosts a
 * live harness and no binding verifies (after a herdr restart, a hand relaunch, a
 * reboot or an install over an old-format record). Any other pane is refused: a
 * caller never chooses which already-running process becomes the CoS.
 */
export async function adoptCos(deps: CosVerbDeps, req: RpcRequest): Promise<JsonValue> {
  const pane = arg(req.args as JsonValue, "pane");
  if (pane === null) throw bad(`${COS_ADOPT} needs {pane}`);
  const held = await liveBinding(deps);
  if (held !== null) return { ...held };
  await refuseCallerInAgentPane(COS_ADOPT, deps, req);
  const recorded = recordedPane(deps);
  if (recorded === null) {
    throw refuse(COS_ADOPT, `the daemon recorded no CoS pane yet, so there is nothing to adopt; run \`quaqua up\` to start one`);
  }
  if (recorded !== pane) {
    throw refuse(
      COS_ADOPT,
      `the CoS pane the daemon recorded is ${recorded}, so the harness in ${pane} is not the CoS. ` +
        `Quit it and run \`quaqua up\``,
    );
  }
  const facts = await farmPane(COS_ADOPT, deps, pane);
  const launch = launchOf(deps.db);
  let pid: number;
  try {
    pid = await harnessPid(deps, pane, launch.herdr_kind);
  } catch (err) {
    throw refuse(COS_ADOPT, `${message(err)}; run \`quaqua up\` to start the CoS there`);
  }
  const agentSession = await paneSessionOf(deps.herdr, pane);
  bindTogether(deps, bindingFor(deps, facts, pid, launch, agentSession, COS_ADOPT));
  return { kind: "adopted", pane, pid } satisfies Started;
}
