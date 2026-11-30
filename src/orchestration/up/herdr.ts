import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import { setTimeout } from "node:timers/promises";
import { CliError, EXIT_UNREACHABLE } from "../../cli/index.js";
import { setting, type CosLaunch } from "../../governance/config/index.js";
import { resolveHerdrEnv, type HerdrEnv } from "../../daemon/service.js";
import { DB_FILE, openDb, workspaceRoot } from "../../core/db/index.js";
import { Registry } from "../driver/index.js";
import { json, object } from "../driver/shared.js";
import { gateScript } from "../task/gate_hook.js";
import { Reply } from "../herdr/index.js";
import { farmOf, loadCosIdentity, type CosIdentity } from "../../governance/identity/index.js";
import { outputWithin } from "../../core/proc.js";
import type { JsonValue } from "../../core/rpc/index.js";
import { budgetIn } from "./daemon.js";
import { launchFrom } from "./index.js";

export interface Workspace { id: string }
export interface Agent { name: string | null; pane: string; status: string; session: string | null }
export interface CosPane { pane: string; live: boolean }
export interface PaneLists { panes: string; tabs: string; agents: string }

function result(body: unknown): Record<string, unknown> | undefined {
  return object(object(body)?.result);
}

function field(value: unknown): string | null { return typeof value === "string" ? value : null; }
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export function agentInPaneJson(body: string, pane: string): Agent | null {
  const agent = list(result(json(body))?.agents).map(object).find((agent) => agent?.pane_id === pane);
  if (!agent) return null;
  return { name: field(agent.name), pane, status: field(agent.agent_status) ?? "",
    session: field(object(agent.agent_session)?.value ?? agent.agent_session) };
}

export function cosPane(lists: PaneLists, workspace: string, recorded?: CosIdentity | null): CosPane {
  const panes = list(result(json(lists.panes))?.panes).flatMap((value) => {
    const pane = object(value);
    if (pane?.workspace_id !== workspace || typeof pane.pane_id !== "string" ||
        typeof pane.tab_id !== "string") return [];
    return [{ id: pane.pane_id, tab: pane.tab_id, role: object(pane.tokens)?.grid_role }];
  });
  if (!panes.length) {
    throw new Error(`workspace ${workspace} has no pane to put the CoS in (herdr pane list named none)`);
  }
  const order = list(result(json(lists.tabs))?.tabs).flatMap((value) => {
    const id = object(value)?.tab_id;
    return typeof id === "string" && id.split(":")[0] === workspace ? [id] : [];
  });
  const position = (tab: string) => {
    const index = order.indexOf(tab);
    return index < 0 ? order.length : index;
  };
  const cands = panes.filter((p) => p.role !== "worker").sort((a, b) => position(a.tab) - position(b.tab));
  if (!cands.length) {
    throw new Error(`every pane of workspace ${workspace} hosts a worker (grid_role=worker); close one or give the CoS its own tab`);
  }
  const live = (pane: string) => agentInPaneJson(lists.agents, pane);
  const tagged = cands.find((p) => p.role === "cos");
  if (tagged) return { pane: tagged.id, live: live(tagged.id) !== null };
  if (recorded && cands.some((p) => p.id === recorded.paneId) &&
      live(recorded.paneId)?.session === recorded.agentSession) {
    return { pane: recorded.paneId, live: true };
  }
  const pane = cands[0]!.id;
  return { pane, live: live(pane) !== null };
}

/**
 * `limits.pi_confirm_guard_allow`, the key `spawn_cmd` reads as
 * `CONFIRM_GUARD_KEY`. Restated instead of imported: that module pulls the CLI
 * in, and the CLI pulls this one.
 */
export const CONFIRM_GUARD_KEY = "limits.pi_confirm_guard_allow";

type Effect<T> = T | Promise<T>;
export interface UpHost {
  name(): string;
  insideHerdr(): boolean;
  sessionRunning(): Effect<boolean>;
  startSession(): Effect<void>;
  launch(): Effect<CosLaunch>;
  workspaceRoot(): string;
  recorded(): Effect<CosIdentity | null>;
  workspace(label: string): Effect<Workspace | null>;
  createWorkspace(label: string, cwd: string): Effect<Workspace>;
  cosPane(workspace: string, recorded: CosIdentity | null): Effect<CosPane>;
  agentInPane(pane: string): Effect<Agent | null>;
  /** Install the hook the launch names into the workspace root; null when the harness boots without one. */
  prepare(harness: string): Effect<string | null>;
  startAgent(name: string, kind: string, pane: string, args: readonly string[], dialog: boolean): Effect<void>;
  focus(pane: string): Effect<void>;
  attach(): Effect<void>;
  line(text: string): void;
}

const START_TIMEOUT_MS = 60_000;
export const SERVER_LOG = "herdr-server.log";

type Invoke = (args: readonly string[]) => Promise<Reply>;
async function acceptTrustDialog(invoke: Invoke, name: string, pane: string): Promise<void> {
  const call = (args: string[]) => invoke(args).catch(() => null);
  const read = (lines: string) => call(["pane", "read", pane, "--source", "recent-unwrapped", "--lines", lines]);
  let drawn = "";
  for (let index = 0; index <= 10; index++) {
    const reply = await read("40");
    if (reply?.ok && reply.body.trim()) { drawn = reply.body; break; }
    if (index < 10) await setTimeout(100);
  }
  if (!drawn.includes("trust") || !(await call(["agent", "send-keys", name, "down", "enter"]))?.ok) return;
  for (let index = 0; index < 60; index++) {
    const reply = await read("12");
    if (reply?.ok && reply.body.trim() && !reply.body.includes("trust") &&
        (await call(["agent", "wait", name, "--until", "idle", "--timeout", "1000"]))?.ok) return;
    if (index < 59) await setTimeout(500);
  }
}

export class CliUp implements UpHost {
  bin = process.env.HERDR_BIN_PATH || "herdr";
  private root = workspaceRoot();
  private resolved: HerdrEnv | null = null;

  constructor(readonly runsDir: string) {}

  setRoot(root: string): void { this.root = root; this.resolved = null; }

  name(): string { return farmOf(this.root); }
  workspaceRoot(): string { return this.root; }
  insideHerdr(): boolean { return Boolean(process.env.HERDR_ENV?.trim()); }
  recorded(): CosIdentity | null { return loadCosIdentity(this.runsDir); }
  budget(): number { return budgetIn(this.runsDir).deadlineMs; }

  private async herdrIn(session: string, args: readonly string[], limitMs = 5_000): Promise<Reply> {
    const env = this.resolved ? { ...process.env, HERDR_SESSION: this.resolved.session,
      HERDR_SOCKET_PATH: this.resolved.socket } : undefined;
    const out = await outputWithin(this.bin, ["--session", session, ...args], limitMs, { env });
    const stdout = out.stdout.toString("utf8");
    return new Reply(out.code === 0, stdout.trim() ? stdout : out.stderr.toString("utf8"));
  }

  private herdr(args: readonly string[], limitMs?: number): Promise<Reply> {
    return this.herdrIn(this.name(), args, limitMs);
  }

  private async statusIn(session: string): Promise<JsonValue | null> {
    const reply = await this.herdrIn(session, ["status", "server", "--json"]).catch(() => null);
    return (json(reply?.body ?? "") as JsonValue | undefined) ?? null;
  }

  private async answer(args: string[]): Promise<JsonValue | null> {
    const reply = await this.herdr(args).catch(() => null);
    return reply?.ok ? (json(reply.body) as JsonValue | undefined) ?? null : null;
  }

  private async resolveEnv(): Promise<HerdrEnv | null> {
    if (this.resolved) return this.resolved;
    const pair = await resolveHerdrEnv(this.name(), {
      server: (session) => this.statusIn(session ?? this.name()),
      sessions: () => this.answer(["session", "list", "--json"]),
    }).catch(() => null);
    if (pair) {
      process.env.HERDR_SESSION = pair.session;
      process.env.HERDR_SOCKET_PATH = pair.socket;
      this.resolved = pair;
    }
    return pair;
  }

  async sessionRunning(): Promise<boolean> {
    return Boolean(await this.resolveEnv()) && object(await this.statusIn(this.name()))?.running === true;
  }

  async startSession(): Promise<void> {
    const path = join(this.runsDir, SERVER_LOG);
    let log: number | undefined;
    try {
      mkdirSync(this.runsDir, { recursive: true });
      log = openSync(path, "a");
    } catch { /* no unread pipe when the log is unavailable */ }
    const command = `\`${this.bin} --session ${this.name()} server\``;
    try {
      const child = spawn(this.bin, ["--session", this.name(), "server"], {
        detached: true, stdio: ["ignore", log ?? "ignore", log ?? "ignore"],
      });
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      child.unref();
      const { deadlineMs, pollMs } = budgetIn(this.runsDir);
      const deadline = performance.now() + deadlineMs;
      for (;;) {
        this.resolved = null;
        if (await this.sessionRunning()) return;
        if (child.exitCode !== null || child.signalCode !== null) {
          if (await this.sessionRunning()) return;
          let tail = "";
          try { tail = readFileSync(path, "utf8").trimEnd().split(/\r?\n/).slice(-3).join(" | "); }
          catch { /* log may be unavailable */ }
          throw new Error(`${command} exited ${child.signalCode ?? child.exitCode}: ${tail}`);
        }
        const left = deadline - performance.now();
        if (left <= 0) {
          throw new Error(`the herdr session '${this.name()}' did not answer within ${Math.trunc(deadlineMs / 1000)}s (see ${path})`);
        }
        await setTimeout(Math.min(left, pollMs));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code) throw new Error(`${command} did not start: ${message(error)}`);
      throw error;
    } finally {
      if (log !== undefined) closeSync(log);
    }
  }

  launch(): CosLaunch {
    const path = join(this.runsDir, DB_FILE);
    let conn: DatabaseSync;
    try { conn = openDb(path); }
    catch (error) { throw new CliError(EXIT_UNREACHABLE, `${path}: ${message(error)}`); }
    try { return launchFrom(conn); } finally { conn.close(); }
  }

  async workspace(label: string): Promise<Workspace | null> {
    const body = await this.answer(["workspace", "list"]);
    const ws = list(result(body)?.workspaces).map(object).find((row) => row?.label === label);
    return typeof ws?.workspace_id === "string" ? { id: ws.workspace_id } : null;
  }

  async createWorkspace(label: string, cwd: string): Promise<Workspace> {
    const reply = await this.herdr(["workspace", "create", "--cwd", cwd, "--label", label, "--no-focus"]);
    if (!reply.ok) throw new Error(`herdr workspace create refused: ${reply.body.trim()}`);
    const ws = await this.workspace(label);
    if (!ws) throw new Error(`herdr created no workspace labelled '${label}'`);
    return ws;
  }

  private async listing(args: string[]): Promise<string> {
    const reply = await this.herdr(args);
    if (!reply.ok) throw new Error(`herdr ${args.join(" ")}: ${reply.body.trim()}`);
    return reply.body;
  }

  async cosPane(workspace: string, recorded: CosIdentity | null): Promise<CosPane> {
    return cosPane({
      panes: await this.listing(["pane", "list"]),
      tabs: await this.listing(["tab", "list"]),
      agents: await this.listing(["agent", "list"]),
    }, workspace, recorded);
  }

  async agentInPane(pane: string): Promise<Agent | null> {
    const reply = await this.herdr(["agent", "list"]).catch(() => null);
    return reply?.ok ? agentInPaneJson(reply.body, pane) : null;
  }

  /**
   * The hook file the CoS launch names (`pi` boots with `-e .qq/pi-gate.ts`, so
   * it exits when the file is absent), installed the way a worker's is: the
   * workspace's own gate, the configured confirm-guard allowance. A harness
   * whose launch names no hook is left alone (`claude` would gain the gate).
   */
  prepare(harness: string): string | null {
    const driver = Registry.native().get(harness);
    if (!driver?.launchNeedsHook()) return null;
    const hook = driver.installHook(this.root, gateScript(dirname(this.runsDir)), this.confirmGuardAllow());
    return hook?.path ?? null;
  }

  private confirmGuardAllow(): string {
    const path = join(this.runsDir, DB_FILE);
    let conn: DatabaseSync;
    try { conn = openDb(path); }
    catch (error) { throw new CliError(EXIT_UNREACHABLE, `${path}: ${message(error)}`); }
    try {
      let allow: unknown;
      try { allow = setting(conn, CONFIRM_GUARD_KEY); } catch { allow = undefined; }
      return typeof allow === "string" ? allow : "all";
    } finally { conn.close(); }
  }
  async startAgent(name: string, kind: string, pane: string, args: readonly string[], dialog: boolean): Promise<void> {
    if (await this.agentInPane(pane)) return;
    const reply = await this.herdr(["agent", "start", name, "--kind", kind, "--pane", pane,
      "--timeout", String(START_TIMEOUT_MS), "--", ...args], START_TIMEOUT_MS + 5_000);
    if (reply.ok) return;
    if (reply.errorCode() === "agent_not_ready") {
      if (dialog) await acceptTrustDialog((args) => this.herdr(args), name, pane);
      if (await this.agentInPane(pane)) return;
    }
    // `agent start` says only that it timed out; the harness's own last words
    // (a missing extension, a bad flag) are what actually explains the failure.
    const tail = await this.paneTail(pane);
    throw new Error(tail ? `${reply.body.trim()}: ${tail}` : reply.body.trim());
  }

  private async paneTail(pane: string, lines = 12): Promise<string> {
    const reply = await this.herdr(["pane", "read", pane, "--source", "recent-unwrapped", "--lines", String(lines)])
      .catch(() => null);
    if (!reply?.ok) return "";
    return reply.body.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).slice(-4).join(" | ");
  }

  private async verb(args: string[]): Promise<void> {
    const reply = await this.herdr(args);
    if (!reply.ok) throw new Error(reply.body.trim());
  }

  async focus(pane: string): Promise<void> {
    let failure: unknown;
    try { await this.verb(["agent", "focus", pane]); return; }
    catch (error) { failure = error; }
    const detail = object(result(await this.answer(["pane", "get", pane]))?.pane);
    for (const [type, id] of [["tab", detail?.tab_id], ["workspace", detail?.workspace_id]]) {
      if (typeof type !== "string" || typeof id !== "string") continue;
      try { await this.verb([type, "focus", id]); return; }
      catch (error) { failure = error; }
    }
    throw failure;
  }

  async attach(): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      this.line(`quaqua up: not attaching the herdr TUI (stdin is not a terminal); it is running in session '${this.name()}'`);
      return;
    }
    const command = `\`${this.bin} session attach ${this.name()}\``;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.bin, ["session", "attach", this.name()], { stdio: "inherit" });
      child.once("error", (error) => reject(new Error(`${command}: ${message(error)}`)));
      child.once("exit", (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`${command} exited ${signal ?? code}`));
      });
    });
  }

  line(text: string): void { console.log(text); }
}
