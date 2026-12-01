import type { DatabaseSync } from "../../core/db/sqlite.js";
import { BAD_REQUEST, RpcError, type JsonValue, type RpcRequest } from "../../core/rpc/index.js";
import { basename, dirname } from "node:path";
import { setTimeout } from "node:timers/promises";
import { COS_ROLE, cosLaunch, type CosLaunch } from "../../governance/config/index.js";
import { Registry } from "../../orchestration/driver/index.js";
import { acceptTrustDialog, type HerdrClient, type Reply } from "../../orchestration/herdr/index.js";
import { paneAgentSession, type CosBinding } from "./peer.js";
import { unsupportedPlatform, type Child, type CosBindings, type ProcFacts } from "./bind.js";

export const COS_START = "cos.start";
export const COS_ADOPT = "cos.adopt";

/** How long a freshly started harness has to appear as the pane shell's child. */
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
  /** The farm label a pane must belong to; defaults to the workspace of `runsDir`. */
  farm?: string;
  sleep?: (ms: number) => Promise<unknown>;
}

export interface Started {
  kind: "started" | "resumed" | "live" | "adopted";
  pane: string;
  pid: number | null;
}

function refuse(message: string): RpcError {
  return new RpcError("refused", message);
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

function parse(reply: Reply, what: string): Record<string, unknown> {
  if (!reply.ok) throw refuse(`herdr ${what}: ${reply.body.trim()}`);
  try {
    return object(JSON.parse(reply.body));
  } catch {
    throw refuse(`herdr ${what}: reply is not JSON`);
  }
}

/** The farm label a pane must be in: the workspace root `runsDir` sits under. */
function farmOfRunsDir(runsDir: string): string {
  const base = basename(dirname(runsDir)).toLowerCase();
  return base.replace(/[^a-z0-9_-]/g, "-");
}

/**
 * `up` runs outside every agent pane, so the gate names it the Principal and sets
 * no `caller_pane`. A caller that resolves to a pane is an agent: it may never
 * start or adopt the CoS, which is what keeps a worker from binding itself.
 */
function outsideEveryPane(verb: string, req: RpcRequest): void {
  if (req.caller_pane == null) return;
  const who = req.caller ?? "an agent";
  throw refuse(
    `'${verb}' starts or adopts the CoS, so it runs from outside every agent pane: ${who} speaks ` +
      `for pane ${req.caller_pane}. Run \`quaqua up\` from a plain shell`,
  );
}

/** The open non-CoS agent the engine placed in `pane`, or `null`. */
function openAgentOn(db: DatabaseSync, pane: string): string | null {
  const row = db
    .prepare(
      "SELECT name FROM agent WHERE pane_id = ? AND ended_ms IS NULL AND role <> 'cos' ORDER BY id DESC LIMIT 1",
    )
    .get(pane) as { name: string } | undefined;
  return typeof row?.name === "string" ? row.name : null;
}

/** Keeps the database's one open `cos` row pointing at the pane the daemon bound. */
function pointCosRow(db: DatabaseSync, pane: string): void {
  const moved = db
    .prepare("UPDATE agent SET pane_id = ? WHERE role = 'cos' AND ended_ms IS NULL")
    .run(pane);
  if (Number(moved.changes) > 0) return;
  db.prepare("INSERT INTO agent (name, role, started_ms, pane_id) VALUES ('cos', 'cos', ?, ?)").run(
    Date.now(),
    pane,
  );
}

/** The pane's own details, checked against the farm and the engine's rows. */
async function farmPane(deps: CosVerbDeps, pane: string): Promise<void> {
  let reply: Reply;
  try {
    reply = await deps.herdr.paneGet(pane);
  } catch (err) {
    throw refuse(`herdr pane get ${pane}: ${message(err)}`);
  }
  if (!reply.ok) throw bad(`pane '${pane}' is not a herdr pane: ${reply.body.trim()}`);
  const detail = object(object(object(JSON.parse(reply.body)).result).pane);
  const workspace = typeof detail.workspace_id === "string" ? detail.workspace_id : "";
  const labels = new Map<string, string>();
  try {
    for (const raw of object(object(JSON.parse((await deps.herdr.workspaceList()).body)).result).workspaces as unknown[] ?? []) {
      const ws = object(raw);
      if (typeof ws.workspace_id === "string" && typeof ws.label === "string") labels.set(ws.workspace_id, ws.label);
    }
  } catch {
    // A workspace list that cannot be read proves nothing about the pane.
  }
  const label = labels.get(workspace) ?? "";
  const farm = deps.farm ?? farmOfRunsDir(deps.runsDir);
  if (label.length === 0) {
    throw refuse(`pane ${pane} is in a workspace the daemon cannot name, so it cannot prove it is the farm's`);
  }
  if (label !== farm) {
    throw refuse(`pane ${pane} is in workspace '${label}', not the farm's workspace '${farm}'`);
  }
  const holder = openAgentOn(deps.db, pane);
  if (holder !== null) {
    throw refuse(`pane ${pane} holds the open agent '${holder}'; only a pane outside every agent row may host the CoS`);
  }
}

/** The pane's shell pid, from `pane process-info`. */
async function shellPid(herdr: HerdrClient, pane: string): Promise<number> {
  let reply: Reply;
  try {
    reply = await herdr.paneProcessInfo(pane);
  } catch (err) {
    throw refuse(`herdr pane process-info ${pane}: ${message(err)}`);
  }
  if (!reply.ok) throw refuse(`herdr pane process-info ${pane}: ${reply.body.trim()}`);
  const info = object(object(object(JSON.parse(reply.body)).result).process_info);
  const shell = info.shell_pid;
  if (typeof shell !== "number" || shell <= 0) {
    throw refuse(`pane ${pane} reports no shell pid, so the harness process under it cannot be found`);
  }
  return shell;
}

/**
 * The harness pid: the single direct child of the pane's shell whose executable is
 * the one `up` launched. Two of them is ambiguous, none means the harness died.
 */
async function harnessPid(deps: CosVerbDeps, pane: string, executable: string): Promise<number> {
  const proc = deps.proc ?? deps.bindings.proc;
  const shell = await shellPid(deps.herdr, pane);
  const sleep = deps.sleep ?? ((ms: number) => setTimeout(ms));
  const deadline = Date.now() + FIND_DEADLINE_MS;
  let seen: Child[] = [];
  for (;;) {
    seen = proc.children(shell).filter((child) => sameExec(child, executable));
    if (seen.length === 1) return seen[0]!.pid;
    if (seen.length > 1) {
      throw refuse(
        `pane ${pane} shell ${shell} started ${seen.length} '${executable}' processes (${seen
          .map((c) => c.pid)
          .join(", ")}); the CoS cannot be which one`,
      );
    }
    if (Date.now() >= deadline) {
      throw refuse(
        `pane ${pane} shell ${shell} has no '${executable}' child: the harness did not start, ` +
          `or it is not the shell's own child`,
      );
    }
    await sleep(FIND_POLL_MS);
  }
}

function sameExec(child: Child, executable: string): boolean {
  const name = child.exe.trim().split("/").pop() ?? "";
  return name === executable;
}

/** The harness's own last words in a pane, the explanation `agent start` never gives. */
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

function bindingFor(
  deps: CosVerbDeps,
  pane: string,
  pid: number,
  launch: CosLaunch,
  agentSession: string,
  by: string,
): CosBinding {
  const proc = deps.proc ?? deps.bindings.proc;
  if (!proc.supported) throw refuse(unsupportedPlatform());
  const bootId = proc.bootId();
  const startTicks = proc.startTicks(pid);
  if (bootId === null || startTicks === null) {
    throw refuse(`pid ${pid} vanished before it could be bound: ${unsupportedPlatform()}`);
  }
  return { paneId: pane, pid, startTicks, bootId, harness: launch.harness, agentSession, boundMs: Date.now(), by };
}

function launchOf(db: DatabaseSync): CosLaunch {
  try {
    return cosLaunch(db);
  } catch (err) {
    throw refuse(`the CoS launch is not configured: ${message(err)}`);
  }
}

/** The binding the daemon holds when a verb is asked to bind, or a refusal that it may not. */
function bound(deps: CosVerbDeps): Started | null {
  const held = deps.bindings.alive();
  if (!held.live || held.binding === null) return null;
  return { kind: "live", pane: held.binding.paneId, pid: held.binding.pid };
}

/**
 * `cos.start {pane, resume?}`: `up` calls it instead of starting the agent itself.
 * The daemon starts the harness in the pane, finds the pid the pane shell started,
 * writes the binding and points the one open `cos` row at the pane.
 */
export async function startCos(deps: CosVerbDeps, req: RpcRequest): Promise<JsonValue> {
  const pane = arg(req.args as JsonValue, "pane");
  if (pane === null) throw bad(`${COS_START} needs {pane}`);
  const resume = arg(req.args as JsonValue, "resume");
  // A live binding is never replaced: the running CoS keeps its pane and its pid,
  // so even `up` run from the CoS pane changes nothing.
  const held = bound(deps);
  if (held !== null) return { ...held };
  outsideEveryPane(COS_START, req);
  await farmPane(deps, pane);
  const launch = launchOf(deps.db);
  const driver = Registry.native().get(launch.harness);
  const resumeArgs = resume === null ? null : driver?.resumeArgs(resume) ?? null;
  const argv = [...launch.agentArgs(), ...(resumeArgs ?? [])];
  let reply: Reply;
  try {
    reply = await deps.herdr.agentStart(COS_ROLE, launch.herdr_kind, pane, START_TIMEOUT_MS, argv);
  } catch (err) {
    throw refuse(`herdr agent start cos --pane ${pane}: ${message(err)}`);
  }
  if (!reply.ok && reply.errorCode() === "agent_not_ready" && driver?.trustsFolderDialog()) {
    // The harness is up but drew its first-run trust dialog; the daemon, which
    // started it, is the one allowed to answer it in that pane.
    await acceptTrustDialog(deps.herdr, COS_ROLE, pane);
    reply = await deps.herdr.agentGet(COS_ROLE).catch(() => reply);
  }
  if (!reply.ok) {
    const tail = await paneTail(deps.herdr, pane);
    throw refuse(
      `herdr agent start cos --kind ${launch.herdr_kind} --pane ${pane}: ${reply.body.trim()}${
        tail ? `: ${tail}` : ""
      }`,
    );
  }
  const pid = await harnessPid(deps, pane, launch.herdr_kind);
  const agentSession = await paneSessionOf(deps.herdr, pane);
  deps.bindings.set(bindingFor(deps, pane, pid, launch, agentSession, COS_START));
  pointCosRow(deps.db, pane);
  return { kind: resumeArgs === null ? "started" : "resumed", pane, pid } satisfies Started;
}

/**
 * `cos.adopt {pane}`: the pane already hosts a live harness and no live binding
 * exists (after a herdr restart, a hand relaunch, a reboot or an install over an
 * old-format record). The daemon writes the binding; until it does, the harness
 * is the read-only Principal.
 */
export async function adoptCos(deps: CosVerbDeps, req: RpcRequest): Promise<JsonValue> {
  const pane = arg(req.args as JsonValue, "pane");
  if (pane === null) throw bad(`${COS_ADOPT} needs {pane}`);
  const held = bound(deps);
  if (held !== null) return { ...held };
  outsideEveryPane(COS_ADOPT, req);
  await farmPane(deps, pane);
  const launch = launchOf(deps.db);
  const pid = await harnessPid(deps, pane, launch.herdr_kind);
  const agentSession = await paneSessionOf(deps.herdr, pane);
  deps.bindings.set(bindingFor(deps, pane, pid, launch, agentSession, COS_ADOPT));
  pointCosRow(deps.db, pane);
  return { kind: "adopted", pane, pid } satisfies Started;
}
