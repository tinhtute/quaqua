import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { openDb } from "../core/db/index.js";
import { DB_FILE } from "../core/db/path.js";
import { outputWithin } from "../core/proc.js";
import type { JsonValue } from "../core/rpc/index.js";
import type { FullDaemonCtx } from "./types.js";
import type { WatchHandle } from "./watch.js";

/** Unit file name under `systemd/user/`. */
export const UNIT_NAME = "quaqua-daemon.service";

export const NO_BACKEND = "daemon install supports systemd (Linux) and launchd (macOS) only";
export const LAUNCHD_LABEL = "com.quaqua.daemon";
export const LAUNCHD_DIR = "Library/LaunchAgents";
export const DAEMON_LOG = "daemon.log";
const LEGACY_SYSTEMD = "quaqua-auditor";
const LEGACY_LAUNCHD = "com.quaqua.auditor";

const HERDR_LIMIT_MS = 30_000;
export const WAKE_SLACK_MS = 10_000;
const TICK_MS = 5_000;

function quoteUnit(s: string): string {
  const body = s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return `"${body}"`;
}

export interface HerdrEnv {
  session: string;
  socket: string;
}

export interface HerdrFacts {
  server(session?: string | null): Promise<JsonValue | null> | JsonValue | null;
  sessions(): Promise<JsonValue | null> | JsonValue | null;
}

export class ProcessFacts implements HerdrFacts {
  readonly bin: string;

  constructor(bin?: string) {
    const envBin = process.env.HERDR_BIN_PATH;
    this.bin = bin ?? (envBin && envBin.length > 0 ? envBin : "herdr");
  }

  private async json(args: readonly string[]): Promise<JsonValue | null> {
    try {
      const out = await outputWithin(this.bin, args, HERDR_LIMIT_MS);
      if (out.code !== 0) return null;
      return JSON.parse(out.stdout.toString("utf8")) as JsonValue;
    } catch {
      return null;
    }
  }

  server(session?: string | null): Promise<JsonValue | null> {
    const args: string[] = [];
    if (session) {
      args.push("--session", session);
    }
    args.push("status", "server", "--json");
    return this.json(args);
  }

  sessions(): Promise<JsonValue | null> {
    return this.json(["session", "list", "--json"]);
  }
}

function clean(v: string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function field(v: JsonValue | null | undefined, key: string): string | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const raw = (v as Record<string, unknown>)[key];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function samePath(a: string, b: string): boolean {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

/** The name of the running session whose socket is `socket`, from `herdr session list --json`. */
export function sessionOfSocket(list: JsonValue, socket: string): string | null {
  if (!list || typeof list !== "object" || Array.isArray(list)) return null;
  const sessions = (list as Record<string, unknown>).sessions;
  if (!Array.isArray(sessions)) return null;
  for (const s of sessions) {
    if (!s || typeof s !== "object" || Array.isArray(s)) continue;
    const obj = s as Record<string, unknown>;
    if (obj.running === true && typeof obj.socket_path === "string" && samePath(obj.socket_path, socket)) {
      return field(s as JsonValue, "name");
    }
  }
  return null;
}

/** The socket of `session`, running or stopped. */
export function socketOfSession(list: JsonValue, session: string): string | null {
  if (!list || typeof list !== "object" || Array.isArray(list)) return null;
  const sessions = (list as Record<string, unknown>).sessions;
  if (!Array.isArray(sessions)) return null;
  for (const s of sessions) {
    if (!s || typeof s !== "object" || Array.isArray(s)) continue;
    if (field(s as JsonValue, "name") === session) {
      return field(s as JsonValue, "socket_path");
    }
  }
  return null;
}

function unresolvedMsg(hasSession: boolean, hasSocket: boolean, why: readonly string[]): string {
  const missing: string[] = [];
  if (!hasSession) missing.push("HERDR_SESSION");
  if (!hasSocket) missing.push("HERDR_SOCKET_PATH");
  const them = missing.length === 1 ? "it" : "them";
  const tail = why.length === 0 ? "" : ` (${why.join("; ")})`;
  return (
    `${missing.join(" and ")} not set and herdr did not report ${them}: run \`herdr session list\`, ` +
    `then \`HERDR_SESSION=<name> HERDR_SOCKET_PATH=<socket> quaqua daemon install\`${tail}`
  );
}

export async function resolveHerdrEnvWith(
  envSessionRaw: string | null | undefined,
  envSocketRaw: string | null | undefined,
  preferred: string | null | undefined,
  facts: HerdrFacts,
): Promise<HerdrEnv> {
  const envSession = clean(envSessionRaw);
  const envSocket = clean(envSocketRaw);
  if (!preferred && envSession && envSocket) {
    return { session: envSession, socket: envSocket };
  }

  const why: string[] = [];
  const named = preferred ?? envSession;
  const server = await facts.server(named);
  if (server === null) {
    why.push("`herdr status server --json` gave no answer");
    if (preferred) {
      throw new Error(
        `herdr gave no answer for session ${preferred} (\`herdr status server --json\` failed): nothing to install or start with`,
      );
    }
  }

  const herdrSession = field(server, "session");
  const herdrSocket = field(server, "socket");

  let session: string | null;
  let socket: string | null;
  if (preferred) {
    const matchingEnvSocket = envSession !== null && envSession === named ? envSocket : null;
    session = herdrSession ?? named;
    socket = herdrSocket ?? matchingEnvSocket;
  } else {
    session = envSession ?? herdrSession;
    socket = envSocket ?? herdrSocket;
  }

  if (session === null && socket !== null) {
    const list = await facts.sessions();
    if (list !== null) {
      session = sessionOfSocket(list, socket);
    }
  }
  if (socket === null && session !== null) {
    const list = await facts.sessions();
    if (list !== null) {
      socket = socketOfSession(list, session);
    }
  }

  if (session !== null && socket !== null) {
    return { session, socket };
  }
  throw new Error(unresolvedMsg(session !== null, socket !== null, why));
}

export function resolveHerdrEnv(
  preferred: string | null | undefined = null,
  facts: HerdrFacts = new ProcessFacts(),
): Promise<HerdrEnv> {
  return resolveHerdrEnvWith(
    process.env.HERDR_SESSION,
    process.env.HERDR_SOCKET_PATH,
    preferred,
    facts,
  );
}

export function renderUnit(
  exe: string,
  home: string,
  pathEnvVal: string,
  herdr: HerdrEnv,
  script?: string | null,
): string {
  const env = quoteUnit(`QUAQUA_HOME=${home}`);
  const pathEnv = quoteUnit(`PATH=${pathEnvVal}`);
  const sessionEnv = quoteUnit(`HERDR_SESSION=${herdr.session}`);
  const socketEnv = quoteUnit(`HERDR_SOCKET_PATH=${herdr.socket}`);
  const execCmd = script ? `${quoteUnit(exe)} ${quoteUnit(script)} daemon` : `${quoteUnit(exe)} daemon`;
  return (
    `[Unit]\nDescription=quaqua farm daemon\n\n` +
    `[Service]\nExecStart=${execCmd}\n` +
    `Environment=${env}\nEnvironment=${pathEnv}\nEnvironment=${sessionEnv}\nEnvironment=${socketEnv}\n` +
    `Restart=on-failure\nRestartSec=5\n\n` +
    `[Install]\nWantedBy=default.target\n`
  );
}

export function unitPath(home: string, xdgConfig?: string | null): string {
  const base = xdgConfig ?? path.join(home, ".config");
  return path.join(base, "systemd", "user", UNIT_NAME);
}

function legacyIn(dir: string, keep: (name: string) => boolean): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter(keep)
      .map((n) => path.join(dir, n))
      .sort();
  } catch {
    return [];
  }
}

export function legacyAuditorUnits(dir: string): string[] {
  return legacyIn(dir, (n) => n.startsWith(LEGACY_SYSTEMD) && (n.endsWith(".timer") || n.endsWith(".service")));
}

export function legacyAuditorPlists(dir: string): string[] {
  return legacyIn(dir, (n) => n.startsWith(LEGACY_LAUNCHD) && n.endsWith(".plist"));
}

export type Inhibit = "start" | "stop" | "keep";

export interface Liveness {
  alive(): boolean;
}

export function reap<T extends Liveness>(held: T | null): T | null {
  if (held && !held.alive()) {
    return null;
  }
  return held;
}

export function inhibitDecision(live: number | null, held: boolean): Inhibit {
  if (live === null) return "keep";
  if (live > 0 && !held) return "start";
  if (live === 0 && held) return "stop";
  return "keep";
}

export class WakeDetector {
  private lastWall: number;
  private lastMono: number;

  constructor(wallMs: number, monoMs: number) {
    this.lastWall = wallMs;
    this.lastMono = monoMs;
  }

  check(wallMs: number, monoMs: number): number | null {
    const wall = Math.max(0, wallMs - this.lastWall);
    const mono = Math.max(0, monoMs - this.lastMono);
    this.lastWall = wallMs;
    this.lastMono = monoMs;
    const slept = Math.max(0, wall - mono);
    return slept > WAKE_SLACK_MS ? slept : null;
  }
}

export function wakeBody(sleptMs: number, agents: readonly string[] | null): string | null {
  if (!agents || agents.length === 0) return null;
  return `machine resumed from sleep after ${Math.floor(sleptMs / 1000)}s; agents that were open and may have been cut: ${agents.join(", ")}`;
}

export type Platform = "systemd" | "launchd";

export function currentPlatform(): Platform | null {
  if (process.platform === "linux") return "systemd";
  if (process.platform === "darwin") return "launchd";
  return null;
}

export interface LaunchdConfig {
  label?: string | null;
  dir?: string | null;
}

export interface ServiceSpec {
  exe: string;
  script?: string | null;
  workspace: string;
  path: string;
  herdr: HerdrEnv;
  log: string;
}

export interface ServiceRan {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface ServiceRunner {
  run(program: string, args: readonly string[]): ServiceRan;
}

export class ProcessServiceRunner implements ServiceRunner {
  run(program: string, args: readonly string[]): ServiceRan {
    try {
      const stdout = execFileSync(program, [...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { code: 0, stdout, stderr: "" };
    } catch (err) {
      const e = err as { status?: number | null; stdout?: Buffer | string; stderr?: Buffer | string };
      if (e.status === undefined) {
        throw err;
      }
      return {
        code: e.status ?? null,
        stdout: typeof e.stdout === "string" ? e.stdout : (e.stdout?.toString("utf8") ?? ""),
        stderr: typeof e.stderr === "string" ? e.stderr : (e.stderr?.toString("utf8") ?? ""),
      };
    }
  }
}

export interface ServiceNames {
  unit: string;
  status: string;
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function renderPlist(label: string, spec: ServiceSpec): string {
  const scriptLine = spec.script
    ? `\n    <string>${xmlEscape(spec.script)}</string>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(spec.exe)}</string>${scriptLine}
    <string>daemon</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>QUAQUA_HOME</key>
    <string>${xmlEscape(spec.workspace)}</string>
    <key>PATH</key>
    <string>${xmlEscape(spec.path)}</string>
    <key>HERDR_SESSION</key>
    <string>${xmlEscape(spec.herdr.session)}</string>
    <key>HERDR_SOCKET_PATH</key>
    <string>${xmlEscape(spec.herdr.socket)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(spec.log)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(spec.log)}</string>
</dict>
</plist>
`;
}

function shown(program: string, args: readonly string[]): string {
  return `\`${program} ${args.join(" ")}\``;
}

function runOk(runner: ServiceRunner, program: string, args: readonly string[]): void {
  const cmd = shown(program, args);
  let ran: ServiceRan;
  try {
    ran = runner.run(program, args);
  } catch (err) {
    throw new Error(`${cmd} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (ran.code === 0) return;
  const why = ran.stderr.trim();
  if (why.length > 0) {
    throw new Error(`${cmd} failed: ${why}`);
  }
  if (ran.code !== null) {
    throw new Error(`${cmd} failed: exited ${ran.code}`);
  }
  throw new Error(`${cmd} failed: killed by a signal`);
}

function readLaunchdConfigIn(runsDir: string): LaunchdConfig {
  const dbPath = path.join(runsDir, DB_FILE);
  if (!fs.existsSync(dbPath)) return {};
  let db;
  try {
    db = openDb(dbPath);
    const getStr = (key: string): string | null => {
      const row = db!.prepare("SELECT value_json FROM setting WHERE key = ?").get(key) as
        | { value_json: string }
        | undefined;
      if (!row) return null;
      const parsed = JSON.parse(row.value_json) as unknown;
      return typeof parsed === "string" ? parsed : null;
    };
    return {
      label: getStr("daemon.launchd_label"),
      dir: getStr("daemon.launchd_dir"),
    };
  } catch {
    return {};
  } finally {
    db?.close();
  }
}

export class Service {
  readonly name: string;
  readonly platform: Platform;
  readonly file: string;
  readonly uid: number;

  constructor(name: string, platform: Platform, file: string, uid: number) {
    this.name = name;
    this.platform = platform;
    this.file = file;
    this.uid = uid;
  }

  static resolve(
    platform: Platform | null,
    home: string,
    xdgConfig: string | null | undefined,
    cfg: LaunchdConfig,
    uid: number,
  ): Service {
    if (!platform) {
      throw new Error(NO_BACKEND);
    }
    if (platform === "systemd") {
      return new Service(UNIT_NAME, "systemd", unitPath(home, xdgConfig), uid);
    }
    const rawLabel = cfg.label?.trim();
    const label =
      rawLabel && rawLabel.length > 0 && !rawLabel.includes("/") && !/\s/.test(rawLabel)
        ? rawLabel
        : LAUNCHD_LABEL;
    const rawDir = cfg.dir?.trim();
    let dir: string | null = null;
    if (rawDir) {
      if (rawDir.startsWith("~/")) {
        const rest = rawDir.slice(2);
        if (rest.length > 0) dir = path.join(home, rest);
      } else if (path.isAbsolute(rawDir)) {
        dir = rawDir;
      }
    }
    const finalDir = dir ?? path.join(home, LAUNCHD_DIR);
    return new Service(label, "launchd", path.join(finalDir, `${label}.plist`), uid);
  }

  static forProcess(runsDir: string): Service {
    const home = process.env.HOME;
    if (!home) {
      throw new Error("HOME is not set");
    }
    const xdgRaw = process.env.XDG_CONFIG_HOME;
    const xdg = xdgRaw && path.isAbsolute(xdgRaw) ? xdgRaw : null;
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    return Service.resolve(currentPlatform(), home, xdg, readLaunchdConfigIn(runsDir), uid);
  }

  render(spec: ServiceSpec): string {
    return this.platform === "systemd"
      ? renderUnit(spec.exe, spec.workspace, spec.path, spec.herdr, spec.script)
      : renderPlist(this.name, spec);
  }

  enableHint(): string {
    if (this.platform === "systemd") {
      return `enable it with: systemctl --user enable --now ${UNIT_NAME}\n`;
    }
    return `load it with: launchctl bootstrap gui/${this.uid} ${this.file}\n(if it is already loaded, run launchctl bootout gui/${this.uid}/${this.name} first)\n`;
  }

  private target(): string {
    return `gui/${this.uid}/${this.name}`;
  }

  names(): ServiceNames {
    if (this.platform === "systemd") {
      return {
        unit: UNIT_NAME,
        status: `systemctl --user status ${UNIT_NAME}`,
      };
    }
    return {
      unit: this.name,
      status: `launchctl print ${this.target()}`,
    };
  }

  installed(runner: ServiceRunner): boolean {
    if (this.platform === "launchd") {
      return fs.existsSync(this.file);
    }
    try {
      const out = runner.run("systemctl", [
        "--user",
        "show",
        "--property=LoadState",
        "--value",
        UNIT_NAME,
      ]);
      const state = out.stdout.trim();
      return out.code === 0 && state.length > 0 && state !== "not-found";
    } catch {
      return false;
    }
  }

  start(runner: ServiceRunner): void {
    if (this.platform === "systemd") {
      runOk(runner, "systemctl", ["--user", "start", UNIT_NAME]);
      return;
    }
    const target = this.target();
    const printArgs = ["print", target];
    let ran: ServiceRan;
    try {
      ran = runner.run("launchctl", printArgs);
    } catch (err) {
      throw new Error(
        `${shown("launchctl", printArgs)} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (ran.code === 0) {
      runOk(runner, "launchctl", ["kickstart", target]);
    } else {
      runOk(runner, "launchctl", ["bootstrap", `gui/${this.uid}`, this.file]);
    }
  }

  legacyAuditor(): string[] {
    const dir = path.dirname(this.file);
    return this.platform === "systemd" ? legacyAuditorUnits(dir) : legacyAuditorPlists(dir);
  }
}

export function installAt(svc: Service, args: readonly string[], spec: ServiceSpec): string {
  let dry = false;
  for (const a of args.slice(1)) {
    if (a === "--dry-run") {
      dry = true;
    } else {
      throw new Error(`unknown argument '${a}' (usage: daemon install [--dry-run])`);
    }
  }
  const text = svc.render(spec);
  if (dry) return text;

  const dir = path.dirname(svc.file);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(svc.file, text, "utf8");
  if (svc.platform === "launchd") {
    fs.chmodSync(svc.file, 0o644);
  }

  let out = `wrote ${svc.file}\n${svc.enableHint()}`;
  for (const legacy of svc.legacyAuditor()) {
    if (svc.platform === "systemd") {
      out += `duplicate: ${legacy} is a legacy auditor unit; the daemon now runs the auditor. Disable and remove it yourself (not deleted)\n`;
    } else {
      const stem = path.basename(legacy, path.extname(legacy));
      out += `duplicate: ${legacy} is a legacy auditor agent; the daemon now runs the auditor. Unload it with launchctl bootout gui/${svc.uid}/${stem} and remove it yourself (not deleted)\n`;
    }
  }
  return out;
}

async function notRunningWarning(herdr: HerdrEnv, facts: HerdrFacts): Promise<string | null> {
  const status = await facts.server(herdr.session);
  if (!status || typeof status !== "object" || Array.isArray(status)) return null;
  if ((status as Record<string, unknown>).running !== false) return null;
  const state = field(status, "status") ?? "not running";
  return (
    `warning: herdr reports session ${herdr.session} as ${state}: the unit cannot reach herdr until it runs ` +
    `(\`herdr --session ${herdr.session}\`, or pick a running one from \`herdr session list\`)\n`
  );
}

export function installWith(
  svc: Service,
  runsDir: string,
  args: readonly string[],
  herdr: HerdrEnv,
): string {
  const exe = process.execPath;
  const rawScript = process.argv[1];
  const script =
    rawScript && rawScript.length > 0 && path.resolve(rawScript) !== path.resolve(exe)
      ? path.resolve(rawScript)
      : null;
  const workspace = path.resolve(path.dirname(runsDir));
  const pathVal =
    process.env.PATH && process.env.PATH.length > 0
      ? process.env.PATH
      : `${process.env.HOME ?? ""}/.local/bin:${process.env.HOME ?? ""}/.cargo/bin:/usr/local/bin:/usr/bin:/bin`;
  const log = path.join(runsDir, DAEMON_LOG);
  return installAt(svc, args, { exe, script, workspace, path: pathVal, herdr, log });
}

export async function installResolved(
  svc: Service,
  runsDir: string,
  args: readonly string[],
  facts: HerdrFacts,
): Promise<string> {
  const herdr = await resolveHerdrEnv(null, facts);
  const warn = await notRunningWarning(herdr, facts);
  const text = installWith(svc, runsDir, args, herdr);
  if (!warn) return text;
  return text.endsWith("\n") ? `${text}${warn}` : `${text}\n${warn}`;
}

export function installService(runsDir: string, args: readonly string[]): Promise<string> {
  const svc = Service.forProcess(runsDir);
  return installResolved(svc, runsDir, args, new ProcessFacts());
}

class Inhibitor implements Liveness {
  private readonly child: ChildProcess;
  private exited = false;

  private constructor(child: ChildProcess) {
    this.child = child;
    child.on("exit", () => {
      this.exited = true;
    });
    child.on("error", () => {
      this.exited = true;
    });
  }

  static acquire(): Inhibitor | null {
    try {
      const child = spawn(
        "systemd-inhibit",
        [
          "--what=sleep",
          "--who=quaqua",
          "--why=workers are running",
          "--mode=block",
          "tail",
          `--pid=${process.pid}`,
          "-f",
          "/dev/null",
        ],
        { stdio: "ignore" },
      );
      return new Inhibitor(child);
    } catch {
      return null;
    }
  }

  alive(): boolean {
    return !this.exited && this.child.exitCode === null;
  }

  release(): void {
    try {
      this.child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
}

function liveAgents(ctx: FullDaemonCtx): string[] | null {
  try {
    return ctx.store.withConn((db) => {
      const rows = db
        .prepare(
          "SELECT name FROM agent WHERE ended_ms IS NULL AND role IN ('lead', 'peer') ORDER BY name",
        )
        .all() as Array<{ name: string }>;
      return rows.map((r) => r.name);
    });
  } catch {
    return null;
  }
}

function nap(signal: AbortSignal, ms: number): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function spawnServiceLoop(
  enabled: boolean,
  ctx: FullDaemonCtx,
  signal: AbortSignal,
  sendWakeMail?: (ctx: FullDaemonCtx, body: string) => void,
): WatchHandle | null {
  if (!enabled || process.platform !== "linux" || process.env.QQ_INHIBIT === "0") {
    return null;
  }

  let finished = false;
  const done = (async () => {
    const startMs = performance.now();
    const wake = new WakeDetector(Date.now(), Math.floor(performance.now() - startMs));
    let held: Inhibitor | null = null;

    try {
      while (!signal.aborted) {
        const agents = liveAgents(ctx);
        held = reap(held);
        const dec = inhibitDecision(agents ? agents.length : null, held !== null);
        if (dec === "start") {
          held = Inhibitor.acquire();
        } else if (dec === "stop") {
          held?.release();
          held = null;
        }
        const slept = wake.check(Date.now(), Math.floor(performance.now() - startMs));
        if (slept !== null) {
          const body = wakeBody(slept, agents);
          if (body !== null) {
            if (sendWakeMail) {
              sendWakeMail(ctx, body);
            } else {
              try {
                ctx.store.withConn((db) => {
                  db.prepare(
                    "INSERT INTO mail (sender, recipient, kind, body, created_ms) VALUES (?, ?, ?, ?, ?)",
                  ).run("daemon", "cos", "state", body.slice(0, 4096), Date.now());
                });
              } catch {
                // ignore
              }
            }
          }
        }
        await nap(signal, TICK_MS);
      }
    } finally {
      held?.release();
      finished = true;
    }
  })();

  return {
    done,
    isFinished: () => finished,
  };
}
