import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import { setTimeout } from "node:timers/promises";
import { CliError, EXIT_REFUSED, EXIT_UNREACHABLE, rpcCall, type CliEnv } from "../../cli/index.js";
import { DAEMON_START_SEC, daemonStartSec } from "../../governance/config/index.js";
import { COS_ADOPT, COS_START, COS_START_DEADLINE_MS } from "../../governance/identity/verbs.js";
import type { CallOptions, JsonValue } from "../../core/rpc/index.js";
import { ProcessServiceRunner, Service, installWith, resolveHerdrEnv,
  type HerdrEnv, type ServiceNames, type ServiceRunner } from "../../daemon/service.js";
import { REPORT_POLL_MS } from "../../daemon/watch.js";
import { DB_FILE, openDb } from "../../core/db/index.js";

export const INSTALL_CMD = "quaqua daemon install";
export type Ping = { kind: "answers" | "unreachable" } | { kind: "refused" | "unclear"; why: string };
export type Answer = "yes" | "no" | "no_tty";
export type Ready = "answers" | "refused" | "started" | "unsupported";
export interface Wait { deadlineMs: number; pollMs: number }
type Effect<T> = T | Promise<T>;

/** What `cos.start` and `cos.adopt` answer. */
export interface CosStarted {
  kind: "started" | "resumed" | "live" | "adopted" | "none";
  pane: string | null;
  pid: number | null;
}

export interface DaemonHost {
  service(): ServiceNames;
  /** Ask the daemon to start the CoS in `pane`; `resume` is a hint, never proof. */
  cosStart(pane: string, resume: string | null): Effect<CosStarted>;
  /** Ask the daemon to bind the one harness its kernel scan allows; no pane is named. */
  cosAdopt(): Effect<CosStarted>;
  ping(): Effect<Ping>;
  unitInstalled(): Effect<boolean>;
  startUnit(): Effect<void>;
  installUnit(): Effect<void>;
  askInstall(): Effect<Answer>;
  wait(): Wait;
  line(text: string): void;
  sleep(ms: number): Effect<void>;
  now(): number;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One daemon call, as `rpcCall` makes it; a test seam only. */
export type RpcCall = (
  env: CliEnv,
  verb: string,
  args: JsonValue,
  options: CallOptions,
) => Promise<JsonValue>;

/**
 * The deadline a verb's answer is waited for. A CoS start runs a harness launch and the
 * fresh retry after it inside one call, so it gets the bound those attempts need; every
 * other verb keeps `call`'s own deadline, which is right for work that finishes inside
 * it.
 */
export function clientDeadline(verb: string): CallOptions {
  return verb === COS_START ? { timeoutMs: COS_START_DEADLINE_MS } : {};
}

function reportAnswered(host: DaemonHost, ping: Ping, first: boolean): void {
  if (ping.kind === "refused") {
    host.line(`quaqua up: the daemon is up but refused this caller: ${ping.why}`);
  } else if (ping.kind === "unclear") {
    host.line(`quaqua up: the daemon answered but the ping did not finish (${ping.why})${first ? "; not starting a second one" : ""}`);
  }
}

export async function ensureAnswers(host: DaemonHost): Promise<Ready> {
  const first = await host.ping();
  if (first.kind !== "unreachable") {
    reportAnswered(host, first, true);
    return first.kind === "answers" ? "answers" : "refused";
  }
  let names: ServiceNames;
  try { names = host.service(); } catch (error) {
    host.line(`quaqua up: cannot start the daemon here (${message(error)}); start it yourself, then run up again`);
    return "unsupported";
  }
  if (!(await host.unitInstalled())) {
    if (await host.askInstall() !== "yes") {
      throw new CliError(EXIT_UNREACHABLE,
        `the daemon is not running and ${names.unit} is not installed; install it with \`${INSTALL_CMD}\``);
    }
    try { await host.installUnit(); } catch (error) {
      throw new CliError(EXIT_UNREACHABLE, `\`${INSTALL_CMD}\` failed: ${message(error)}`);
    }
  }
  try { await host.startUnit(); } catch (error) {
    throw new CliError(EXIT_UNREACHABLE, `starting ${names.unit} failed: ${message(error)}`);
  }
  const { deadlineMs, pollMs } = host.wait();
  const seconds = Math.trunc(deadlineMs / 1000);
  host.line(`quaqua up: started ${names.unit}; waiting up to ${seconds}s for it to answer (notify.daemon_start_sec)`);
  const begin = host.now();
  for (;;) {
    const ping = await host.ping();
    if (ping.kind !== "unreachable") {
      reportAnswered(host, ping, false);
      return "started";
    }
    const left = deadlineMs - Math.max(0, host.now() - begin);
    if (left <= 0) {
      throw new CliError(EXIT_UNREACHABLE, `${names.unit} did not answer within ${seconds}s of the start; see \`${names.status}\``);
    }
    await host.sleep(Math.min(pollMs, left));
  }
}

export function waitBudget(conn: DatabaseSync): Wait {
  return { deadlineMs: daemonStartSec(conn) * 1000, pollMs: REPORT_POLL_MS };
}

export function budgetIn(runsDir: string): Wait {
  let conn: DatabaseSync | undefined;
  try {
    conn = openDb(join(runsDir, DB_FILE));
    return waitBudget(conn);
  } catch {
    return { deadlineMs: DAEMON_START_SEC * 1000, pollMs: REPORT_POLL_MS };
  } finally { conn?.close(); }
}

export class ServiceHost implements DaemonHost {
  private readonly svc: Service | Error;
  constructor(
    readonly runsDir: string,
    svc?: Service | Error,
    private readonly runner: ServiceRunner = new ProcessServiceRunner(),
    private readonly herdr?: HerdrEnv,
    private readonly rpc: RpcCall = rpcCall,
  ) {
    try { this.svc = svc ?? Service.forProcess(runsDir); }
    catch (error) { this.svc = error instanceof Error ? error : new Error(String(error)); }
  }

  private backend(): Service {
    if (this.svc instanceof Error) throw this.svc;
    return this.svc;
  }

  service(): ServiceNames { return this.backend().names(); }
  cosStart(pane: string, resume: string | null): Promise<CosStarted> {
    const body: Record<string, string> = { pane };
    if (resume !== null && resume.length > 0) body.resume = resume;
    return this.cos(COS_START, body);
  }
  cosAdopt(): Promise<CosStarted> {
    return this.cos(COS_ADOPT, {});
  }
  private async cos(verb: string, body: Record<string, string>): Promise<CosStarted> {
    const out = await this.rpc({ runsDir: this.runsDir }, verb, body, clientDeadline(verb));
    const v = out && typeof out === "object" && !Array.isArray(out) ? (out as Record<string, unknown>) : {};
    const kind = v.kind;
    return {
      kind:
        kind === "resumed" || kind === "live" || kind === "adopted" || kind === "none" || kind === "started"
          ? kind
          : "started",
      pane: typeof v.pane === "string" ? v.pane : (body.pane ?? null),
      pid: typeof v.pid === "number" ? v.pid : null,
    };
  }
  async ping(): Promise<Ping> {
    try {
      await this.rpc({ runsDir: this.runsDir }, "ping", null, {});
      return { kind: "answers" };
    } catch (error) {
      if (error instanceof CliError) {
        if (error.code === EXIT_UNREACHABLE) return { kind: "unreachable" };
        if (error.code === EXIT_REFUSED) return { kind: "refused", why: error.message };
      }
      return { kind: "unclear", why: message(error) };
    }
  }
  unitInstalled(): boolean { return this.svc instanceof Service && this.svc.installed(this.runner); }
  startUnit(): void { this.backend().start(this.runner); }
  async installUnit(): Promise<void> {
    const service = this.backend();
    const herdr = this.herdr ?? await resolveHerdrEnv();
    this.line(installWith(service, this.runsDir, ["install"], herdr).trimEnd());
  }
  async askInstall(): Promise<Answer> {
    if (!process.stdin.isTTY) return "no_tty";
    let unit = "the daemon";
    try { unit = this.service().unit; } catch { /* use fallback */ }
    this.line(`quaqua up: ${unit} is not installed; install it now? [y/N]`);
    const input = createInterface({ input: process.stdin });
    try {
      const { value: answer } = await input[Symbol.asyncIterator]().next();
      return /^(y|yes)$/i.test(answer?.trim() ?? "") ? "yes" : "no";
    } catch {
      return "no";
    } finally { input.close(); }
  }
  wait(): Wait { return budgetIn(this.runsDir); }
  line(text: string): void { console.log(text); }
  async sleep(ms: number): Promise<void> { await setTimeout(ms); }
  now(): number { return performance.now(); }
}
