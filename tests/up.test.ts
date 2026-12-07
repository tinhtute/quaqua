import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { expect, it, vi } from "bun:test";
import { CliError, rpcCall } from "../src/cli/index.js";
import { cosLaunch, seed } from "../src/governance/config/index.js";
import { Service } from "../src/daemon/service.js";
import { openDb } from "../src/core/db/index.js";
import { socketPath } from "../src/core/rpc/index.js";
import { COS_START_DEADLINE_MS, farmOf } from "../src/governance/identity/index.js";
import { TestWorkspace } from "./testkit/index.js";
import { CliUp, CONFIRM_GUARD_KEY, agentInPaneJson, cosPane, restorablePanes, up, upCmd, type UpHost } from "../src/orchestration/up/index.js";
import { COS_START, registerProcFacts, startCos } from "../src/governance/identity/index.js";
import { FakeHerdr, Reply, Verb } from "../src/orchestration/herdr/index.js";
import { PRINCIPAL } from "../src/core/contracts/index.js";
import { CONFIRM_GUARD_KEY as SPAWN_CONFIRM_GUARD_KEY } from "../src/orchestration/task/spawn_cmd.js";
import { ServiceHost, ensureAnswers, waitBudget, type DaemonHost, type Ping } from "../src/orchestration/up/daemon.js";

function hosts() {
  const launch = {
    harness: "claude", model: "opus.4", effort: "high", herdr_kind: "claude",
    argv: ["claude", "--model", "claude-opus-4", "--effort", "high"],
    agentArgs() { return this.argv.slice(1); },
  };
  let clock = 0;
  const host = {
    name: () => "farm",
    insideHerdr: vi.fn(() => false),
    sessionRunning: vi.fn(() => true),
    startSession: vi.fn(),
    launch: vi.fn(() => launch),
    workspaceRoot: () => "/scratch/farm",
    recorded: vi.fn<UpHost["recorded"]>(() => ({ paneId: "p1", agentSession: "old" })),
    workspace: vi.fn<UpHost["workspace"]>(() => ({ id: "w1" })),
    createWorkspace: vi.fn<UpHost["createWorkspace"]>(() => ({ id: "w1" })),
    cosPane: vi.fn<UpHost["cosPane"]>(() => ({ pane: "p1", live: false })),
    agentInPane: vi.fn<UpHost["agentInPane"]>(() => null),
    restoreView: vi.fn<UpHost["restoreView"]>(() => ({ pending: false, agent: false })),
    prepare: vi.fn<UpHost["prepare"]>(() => null),
    focus: vi.fn<UpHost["focus"]>(),
    attach: vi.fn<UpHost["attach"]>(),
    line: vi.fn<UpHost["line"]>(),
  } satisfies UpHost;
  const daemon = {
    // The daemon is the one writer of the binding: `up` never starts an agent itself.
    cosStart: vi.fn<DaemonHost["cosStart"]>((pane) => ({ kind: "started" as const, pane, pid: 42 })),
    cosAdopt: vi.fn<DaemonHost["cosAdopt"]>(() => ({ kind: "none" as const, pane: null, pid: null })),
    service: vi.fn(() => ({ unit: "unit", status: "status unit" })),
    ping: vi.fn<DaemonHost["ping"]>(() => ({ kind: "answers" })),
    unitInstalled: vi.fn(() => true),
    startUnit: vi.fn(),
    installUnit: vi.fn(),
    askInstall: vi.fn<DaemonHost["askInstall"]>(() => "no_tty"),
    wait: () => ({ deadlineMs: 1_000, pollMs: 600 }),
    line: vi.fn<DaemonHost["line"]>(),
    sleep: vi.fn((ms: number) => { clock += ms; }),
    now: () => clock,
  } satisfies DaemonHost;
  return { host, daemon, launch };
}

it("starts the herdr session first, ignores stale identity on creation, focuses then attaches", async () => {
  const { host, daemon, launch } = hosts();
  host.sessionRunning.mockReturnValue(false);
  host.workspace.mockReturnValue(null);
  expect(await up(host, daemon)).toBe("fresh");
  expect(host.startSession.mock.invocationCallOrder[0]).toBeLessThan(host.launch.mock.invocationCallOrder[0]!);
  expect(host.launch.mock.invocationCallOrder[0]).toBeLessThan(daemon.ping.mock.invocationCallOrder[0]!);
  expect(host.createWorkspace).toHaveBeenCalledWith("farm", "/scratch/farm");
  expect(host.recorded).not.toHaveBeenCalled();
  expect(host.cosPane).toHaveBeenCalledWith("w1", null);
  expect(daemon.cosStart).toHaveBeenCalledWith("p1", null);
  expect(host.focus).toHaveBeenCalledWith("p1");
  expect(host.focus.mock.invocationCallOrder[0]).toBeLessThan(host.attach.mock.invocationCallOrder[0]!);
});

it("reuses a live agent and warns on focus failures without attaching from a pane", async () => {
  const { host, daemon } = hosts();
  host.cosPane.mockReturnValue({ pane: "p1", live: true });
  daemon.cosAdopt.mockResolvedValueOnce({ kind: "live", pane: "p1", pid: 42 });
  host.insideHerdr.mockReturnValue(true);
  host.focus.mockRejectedValue(new Error("no focus"));
  daemon.ping.mockReturnValue({ kind: "refused", why: "not a principal" });
  expect(await up(host, daemon)).toBe("live");
  expect(daemon.startUnit).not.toHaveBeenCalled();
  expect(host.line).toHaveBeenCalledWith(expect.stringContaining("focusing it failed (no focus)"));
  expect(daemon.cosStart).not.toHaveBeenCalled();
  expect(daemon.cosAdopt).toHaveBeenCalled();
  expect(host.attach).not.toHaveBeenCalled();
});

it("names a recorded session the CoS did not come up on and takes the fresh one it started", async () => {
  const { host, daemon } = hosts();
  // The daemon drops a resume the harness would not take and starts fresh in the
  // same pane; `up` is the one that has to say which id was left behind.
  daemon.cosStart.mockResolvedValueOnce({ kind: "started", pane: "p1", pid: 42 });
  expect(await up(host, daemon)).toBe("fresh");
  expect(daemon.cosStart).toHaveBeenCalledTimes(1);
  expect(daemon.cosStart).toHaveBeenCalledWith("p1", "old");
  const said = host.line.mock.calls.map(([line]) => line as string)
    .filter((line) => line.includes("recorded session old"));
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("starting fresh in pane p1");
});

it("asks the daemon for the recorded session once and takes its answer", async () => {
  const { host, daemon } = hosts();
  daemon.cosStart.mockResolvedValueOnce({ kind: "resumed", pane: "p1", pid: 42 });
  expect(await up(host, daemon)).toBe("resumed");
  expect(daemon.cosStart).toHaveBeenCalledTimes(1);
  expect(daemon.cosStart).toHaveBeenCalledWith("p1", "old");
  expect(host.line).toHaveBeenCalledWith(expect.stringContaining("resumed the CoS session old in pane p1"));
});

it("resumes Pi but never guesses a generic resume flag or starts in an occupied pane", async () => {
  const { host, daemon, launch } = hosts();
  launch.harness = launch.herdr_kind = "pi";
  daemon.cosStart.mockResolvedValueOnce({ kind: "resumed", pane: "p1", pid: 42 });
  expect(await up(host, daemon)).toBe("resumed");
  expect(daemon.cosStart).toHaveBeenLastCalledWith("p1", "old");
  launch.harness = launch.herdr_kind = "generic";
  expect(await up(host, daemon)).toBe("fresh");
  expect(daemon.cosStart).toHaveBeenLastCalledWith("p1", "old");
  expect(host.line).toHaveBeenCalledWith(expect.stringContaining("has no resume flag"));
  daemon.cosStart.mockClear();
  host.agentInPane.mockReturnValue({ pane: "p1", status: "idle", name: "other", session: null });
  daemon.cosAdopt.mockResolvedValueOnce({ kind: "live", pane: "p1", pid: 42 });
  expect(await up(host, daemon)).toBe("live");
  expect(daemon.cosStart).not.toHaveBeenCalled();
});

it("preserves configuration and missing-pane failures with distinct exit codes", async () => {
  const { host, daemon } = hosts();
  host.launch.mockImplementationOnce(() => { throw new CliError(1, "set roles.cos.harness"); });
  await expect(up(host, daemon)).rejects.toMatchObject({ code: 1, message: "set roles.cos.harness" });
  expect(daemon.ping).not.toHaveBeenCalled();
  host.cosPane.mockRejectedValueOnce(new Error("no pane"));
  await expect(up(host, daemon)).rejects.toMatchObject({ code: 69, message: "workspace 'w1': no pane" });
  await expect(upCmd({ runsDir: "" }, ["other"])).rejects.toMatchObject({ code: 64 });
});

it("asks before installing, waits only until the deadline and diagnoses missing units", async () => {
  const { daemon } = hosts();
  const unreachable: Ping = { kind: "unreachable" };
  daemon.ping.mockReturnValue(unreachable);
  daemon.unitInstalled.mockReturnValue(false);
  await expect(ensureAnswers(daemon)).rejects.toMatchObject({ code: 69, message: expect.stringContaining("quaqua daemon install") });
  expect(daemon.startUnit).not.toHaveBeenCalled();
  daemon.askInstall.mockReturnValue("yes");
  daemon.ping.mockReturnValueOnce(unreachable).mockReturnValueOnce(unreachable)
    .mockReturnValueOnce({ kind: "refused", why: "not allowed" });
  expect(await ensureAnswers(daemon)).toBe("started");
  expect(daemon.installUnit.mock.invocationCallOrder[0]).toBeLessThan(daemon.startUnit.mock.invocationCallOrder[0]!);
  expect(daemon.line).toHaveBeenCalledWith(expect.stringContaining("not allowed"));
  daemon.sleep.mockClear();
  await expect(ensureAnswers(daemon)).rejects.toMatchObject({ code: 69, message: expect.stringContaining("status unit") });
  expect(daemon.sleep.mock.calls).toEqual([[600], [400]]);
});

it("does not start a second daemon on unclear ping and can continue without a backend", async () => {
  const { daemon } = hosts();
  daemon.ping.mockReturnValueOnce({ kind: "unclear", why: "closed" }).mockReturnValue({ kind: "unreachable" });
  daemon.service.mockImplementation(() => { throw new Error("no launch backend"); });
  expect(await ensureAnswers(daemon)).toBe("refused");
  expect(await ensureAnswers(daemon)).toBe("unsupported");
  expect(daemon.startUnit).not.toHaveBeenCalled();
});

it("selects a tagged or matching recorded CoS pane ahead of fallback tab order, never a worker", () => {
  const lists = (role?: string, allWorkers = false) => ({
    panes: JSON.stringify({ result: { panes: [
      { pane_id: "p2", workspace_id: "w1", tab_id: "w1:t2", tokens: { grid_role: allWorkers ? "worker" : role } },
      { pane_id: "p1", workspace_id: "w1", tab_id: "w1:t1", tokens: { grid_role: allWorkers ? "worker" : undefined } },
      { pane_id: "p3", workspace_id: "w1", tab_id: "w1:t1", tokens: { grid_role: "worker" } },
    ] } }),
    tabs: '{"result":{"tabs":[{"tab_id":"w1:t1"},{"tab_id":"w1:t2"}]}}',
    agents: '{"result":{"agents":[{"pane_id":"p2","agent_status":"idle","agent_session":{"value":"old"}}]}}',
  });
  // A tag names nobody: the recorded pane wins, and with no record tab order decides.
  expect(cosPane(lists("cos"), "w1")).toEqual({ pane: "p1", live: false });
  expect(cosPane(lists("cos"), "w1")).toEqual({ pane: "p1", live: false });
  // A token, a record and a session choose nothing: tab order, never a worker.
  expect(cosPane(lists(), "w1")).toEqual({ pane: "p1", live: false });
  expect(cosPane(lists("worker"), "w1").pane).toBe("p1");
  expect(() => cosPane(lists(undefined, true), "w1")).toThrow("hosts a worker");
  expect(() => cosPane(lists(), "missing")).toThrow("has no pane");
  expect(agentInPaneJson(lists().agents, "p2")).toMatchObject({ name: null, status: "idle", session: "old" });
});

it("keeps a lead's pane and a worker's pane away from the CoS, and names both when none is left", () => {
  const pane = (id: string, tab: string, role?: string) => ({
    pane_id: id, workspace_id: "w1", tab_id: tab, tokens: role === undefined ? {} : { grid_role: role },
  });
  const lists = (panes: ReturnType<typeof pane>[]) => ({
    panes: JSON.stringify({ result: { panes } }),
    tabs: '{"result":{"tabs":[{"tab_id":"w1:t1"},{"tab_id":"w1:t2"}]}}',
    agents: '{"result":{"agents":[]}}',
  });
  // The lead sits in the first tab, so tab order alone would hand it the CoS.
  expect(cosPane(lists([pane("p1", "w1:t1", "lead"), pane("p2", "w1:t2")]), "w1"))
    .toEqual({ pane: "p2", live: false });
  expect(() => cosPane(lists([pane("p1", "w1:t1", "lead"), pane("p2", "w1:t2", "worker")]), "w1"))
    .toThrow("grid_role=worker|lead");
});

it("installs the harness hook before it asks the daemon to start, and names what a failed start was missing", async () => {
  const { host, daemon } = hosts();
  host.prepare.mockReturnValue("/scratch/farm/.qq/pi-gate.ts");
  daemon.cosStart.mockResolvedValueOnce({ kind: "resumed", pane: "p1", pid: 42 });
  expect(await up(host, daemon)).toBe("resumed");
  expect(host.prepare).toHaveBeenCalledWith("claude");
  expect(host.prepare.mock.invocationCallOrder[0]).toBeLessThan(daemon.cosStart.mock.invocationCallOrder[0]!);

  const quiet = hosts();
  quiet.host.prepare.mockReturnValue(null);
  quiet.daemon.cosStart.mockResolvedValueOnce({ kind: "resumed", pane: "p1", pid: 42 });
  expect(await up(quiet.host, quiet.daemon)).toBe("resumed");
  expect(quiet.daemon.cosStart).toHaveBeenCalledTimes(1);

  const failed = hosts();
  failed.host.prepare.mockReturnValue("/scratch/farm/.qq/pi-gate.ts");
  failed.daemon.cosStart.mockRejectedValueOnce(new Error("timed out waiting for agent startup"));
  await expect(up(failed.host, failed.daemon)).rejects.toMatchObject({ code: 1,
    message: expect.stringContaining("timed out waiting for agent startup (claude loads its gate from /scratch/farm/.qq/pi-gate.ts)") });

  const missing = hosts();
  missing.host.prepare.mockImplementation(() => {
    throw new Error("/scratch/farm/scripts/hooks/herdr-gate.sh is missing: run `quaqua init`");
  });
  await expect(up(missing.host, missing.daemon)).rejects.toMatchObject({ code: 1,
    message: expect.stringContaining("herdr-gate.sh is missing") });
  expect(missing.daemon.cosStart).not.toHaveBeenCalled();
});

it("states, in seconds, the whole wait a start is given: the recorded session and the retry both", async () => {
  const { host, daemon } = hosts();
  daemon.cosStart.mockResolvedValueOnce({ kind: "started", pane: "p1", pid: 42 });
  expect(await up(host, daemon)).toBe("fresh");
  const said = host.line.mock.calls.map(([line]) => line as string)
    .filter((line) => line.includes("waiting up to"));
  expect(said).toHaveLength(1);
  const seconds = Number(/waiting up to (\d+)s for it/.exec(said[0]!)?.[1]);
  // The number is the deadline the client itself waits on: two harness launches, and
  // the backstop past each window, so a retry that binds the CoS is still awaited.
  expect(seconds * 1000).toBeGreaterThan(2 * 60_000);
  // One number for both: what `up` states is what it waits.
  expect(seconds * 1000).toBe(COS_START_DEADLINE_MS);
});

it("names one launch when the harness has no resume flag, even with a recorded session", async () => {
  const { host, daemon, launch } = hosts();
  // The workspace declares a harness of its own: no driver, no resume flag, so the
  // recorded session is dropped and the daemon runs a single launch.
  launch.harness = launch.herdr_kind = "generic";
  daemon.cosStart.mockResolvedValueOnce({ kind: "started", pane: "p1", pid: 42 });
  expect(await up(host, daemon)).toBe("fresh");
  const said = host.line.mock.calls.map(([line]) => line as string)
    .filter((line) => line.includes("waiting up to"));
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("one launch");
  expect(said[0]).not.toContain("fresh retry");
});

it("gives cos.start its own client deadline through rpcCall and leaves every other verb its own", async () => {
  // Reached through the module, not an import, so a missing export is a failed
  // assertion instead of a test file that will not load.
  const daemon = (await import("../src/orchestration/up/daemon.js")) as unknown as Record<string, unknown>;
  const policy = daemon["clientDeadline"] as ((verb: string) => { timeoutMs?: number }) | undefined;
  expect(typeof policy).toBe("function");
  expect(policy!(COS_START)).toEqual({ timeoutMs: COS_START_DEADLINE_MS });
  // The default RPC deadline is not touched: no other verb gets an override.
  for (const verb of ["ping", "stop", "cos.adopt", "workflow.start"]) {
    expect(policy!(verb)).toEqual({});
  }
});

it("carries the caller's deadline to the socket, and a call without one keeps the default", async () => {
  const ws = new TestWorkspace("up-rpc-deadline");
  const sock = socketPath(ws.runsDir());
  // One daemon that takes the request and never answers, one that answers late.
  const quiet = net.createServer((conn) => { conn.on("data", () => {}); });
  const slow = net.createServer((conn) => {
    conn.on("data", () => {
      setTimeout(() => { conn.end(`${JSON.stringify({ ok: true, result: "pong" })}\n`); }, 150);
    });
  });
  const listen = (server: net.Server): Promise<void> =>
    new Promise((done) => { server.listen(sock, done); });
  try {
    await listen(quiet);
    const began = Date.now();
    // An explicit deadline wins over the verb's own: 80 ms, not the 30 s `call` holds
    // and not the bound cos.start carries.
    await expect(rpcCall({ runsDir: ws.runsDir() }, COS_START, { pane: "p1" }, { timeoutMs: 80 }))
      .rejects.toThrow("RPC call timed out");
    expect(Date.now() - began).toBeLessThan(5_000);
    quiet.close();
    await listen(slow);
    // No options at all: the deadline `call` itself holds still lets a slow answer in.
    expect(await rpcCall({ runsDir: ws.runsDir() }, "ping")).toBe("pong");
  } finally {
    quiet.close();
    slow.close();
    ws.cleanup();
  }
});

it("keeps its RPC client waiting past the default deadline for a CoS start", async () => {
  const ws = new TestWorkspace("up-cos-deadline");
  try {
    const seen: Array<{ verb: string; timeoutMs?: number }> = [];
    const svc = new ServiceHost(ws.runsDir(), undefined, undefined, undefined,
      async (_env, verb, _args, options) => {
        seen.push({ verb, timeoutMs: options?.timeoutMs });
        return verb === COS_START ? { kind: "started", pane: "p1", pid: 42 } : "pong";
      });
    expect(await svc.cosStart("p1", "gone")).toMatchObject({ kind: "started", pane: "p1" });
    await svc.ping();
    // A recorded id the harness will not take costs the daemon two launch attempts,
    // each bounded by a 60 s herdr window and by the backstop past it. The default
    // 30 s deadline abandons the call while the daemon is still on the first.
    expect(seen).toHaveLength(2);
    expect(seen[0]!).toMatchObject({ verb: COS_START });
    expect(seen[0]!.timeoutMs ?? 0).toBeGreaterThan(2 * 60_000);
    // Every other verb keeps the deadline the RPC layer itself holds.
    expect(seen[1]!.timeoutMs).toBeUndefined();
  } finally { ws.cleanup(); }
});

it("adopts a CoS that has been running unbound and says so in one line", async () => {
  const { host, daemon } = hosts();
  host.cosPane.mockReturnValue({ pane: "p1", live: true });
  daemon.cosAdopt.mockResolvedValueOnce({ kind: "adopted", pane: "p1", pid: 42 });
  expect(await up(host, daemon)).toBe("adopted");
  expect(daemon.cosAdopt).toHaveBeenCalled();
  expect(daemon.cosStart).not.toHaveBeenCalled();
  const said = host.line.mock.calls.map(([line]) => line as string).filter((line) => line.includes("adopted the CoS"));
  expect(said).toHaveLength(1);
});

it("keeps an unopenable database unreachable instead of a bare start failure", async () => {
  const { host, daemon } = hosts();
  host.prepare.mockImplementation(() => { throw new CliError(69, "/home/x/runs/qq.db: unable to open database file"); });
  await expect(up(host, daemon)).rejects.toMatchObject({ code: 69,
    message: "/home/x/runs/qq.db: unable to open database file" });
  expect(daemon.cosStart).not.toHaveBeenCalled();

  const ws = new TestWorkspace("up-prepare-db");
  try {
    const gate = join(ws.root, "scripts", "hooks", "herdr-gate.sh");
    mkdirSync(dirname(gate), { recursive: true });
    writeFileSync(gate, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    mkdirSync(join(ws.runsDir(), "qq.db"), { recursive: true });
    const cli = new CliUp(ws.runsDir());
    cli.setRoot(ws.root);
    let thrown: unknown;
    try { cli.prepare("pi"); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(CliError);
    expect(thrown).toMatchObject({ code: 69 });
  } finally { ws.cleanup(); }
});

it("writes the pi gate extension at the workspace root with the configured allowance and leaves Claude alone", () => {
  const ws = new TestWorkspace("up-prepare");
  const db = openDb(ws.dbPath());
  const allow = (value: unknown) => db.prepare(
    "INSERT INTO setting(key,value_json) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json")
    .run(CONFIRM_GUARD_KEY, JSON.stringify(value));
  const extension = join(ws.root, ".qq", "pi-gate.ts");
  try {
    expect(CONFIRM_GUARD_KEY).toBe(SPAWN_CONFIRM_GUARD_KEY);
    const gate = join(ws.root, "scripts", "hooks", "herdr-gate.sh");
    mkdirSync(dirname(gate), { recursive: true });
    writeFileSync(gate, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const host = new CliUp(ws.runsDir());
    host.setRoot(ws.root);
    expect(host.prepare("pi")).toBe(extension);
    expect(readFileSync(extension, "utf8")).toContain(`PI_CONFIRM_GUARD_ALLOW = "all";`);
    expect(readFileSync(extension, "utf8")).toContain(JSON.stringify(gate));
    allow("git push,rm -rf");
    host.prepare("pi");
    expect(readFileSync(extension, "utf8")).toContain(`PI_CONFIRM_GUARD_ALLOW = "git push,rm -rf";`);
    allow("");
    host.prepare("pi");
    expect(readFileSync(extension, "utf8")).not.toContain("PI_CONFIRM_GUARD_ALLOW");
    expect(host.prepare("claude")).toBeNull();
    expect(existsSync(join(ws.root, ".claude", "settings.local.json"))).toBe(false);
    rmSync(gate);
    expect(() => host.prepare("pi")).toThrow(/herdr-gate\.sh is missing/);
  } finally { db.close(); ws.cleanup(); }
});

it("reports the pane's own words when the daemon's start fails", async () => {
  const ws = new TestWorkspace("up-start-fail");
  try {
    const herdr = new FakeHerdr();
    const pane = herdr.seedPane("main");
    herdr.setPaneProcesses(pane, 500);
    herdr.setPaneText(pane, "Error: cannot find extension .qq/pi-gate.ts");
    herdr.setReply(Verb.Start, Reply.err("agent_start_failed"));
    const db = openDb(ws.dbPath());
    try {
      for (const [key, value] of [
        ["roles.cos.harness", "claude"],
        ["roles.cos.model", "opus.4"],
        ["roles.cos.effort", "high"],
      ] as const) {
        db.prepare("INSERT INTO setting (key, value_json) VALUES (?, ?)").run(key, JSON.stringify(value));
      }
      herdr.setWorkspaceRoot(ws.root);
      herdr.setPaneProcesses(pane, 500);
      registerProcFacts(herdr.procFacts());
      await expect(
        startCos({ runsDir: ws.runsDir(), db, herdr, proc: herdr.procFacts(),
          sleep: () => Promise.resolve(), findMs: 0 },
          { verb: COS_START, caller: PRINCIPAL, caller_pane: null, args: { pane } } as never),
      ).rejects.toMatchObject({ message: expect.stringContaining("Error: cannot find extension .qq/pi-gate.ts") });
    } finally {
      registerProcFacts(null);
      db.close();
    }
  } finally { ws.cleanup(); }
});

it("reads launch and deadlines from config, preserving the missing keys error", () => {
  const ws = new TestWorkspace("up-config");
  const db = openDb(ws.dbPath());
  try {
    const host = new CliUp(ws.runsDir());
    expect(() => host.launch()).toThrow("roles.cos.harness");
    seed(db, '[roles.cos]\nharness = "claude"\nmodel = "opus.4"\neffort = "high"\n[notify]\ndaemon_start_sec = 2\n');
    expect(host.launch()).toMatchObject({ model: cosLaunch(db).model, herdr_kind: "claude" });
    expect(waitBudget(db)).toEqual({ deadlineMs: 2_000, pollMs: 200 });
    expect(host.budget()).toBe(2_000);
  } finally { db.close(); ws.cleanup(); }
});

it("uses a fake Herdr binary to start a detached service and address the farm instead of the ambient session", async () => {
  const ws = new TestWorkspace("up-herdr");
  const env = process.env.HERDR_ENV;
  const pidFile = join(ws.root, "pid");
  try {
    const bin = join(ws.root, "fake-herdr");
    writeFileSync(bin, `#!/bin/sh
dir=$(dirname "$0")
printf '%s\\n' "$*" >> "$dir/argv"
[ "$1" = --session ] && shift 2
case "$1 $2" in
  "status server")
    [ -f "$dir/pid" ] || exit 1
    printf '{"running":true,"session":"fake","socket":"%s/herdr.sock"}' "$dir"
    ;;
  "server ")
    echo 'server was here' >&2
    echo $$ > "$dir/pid"
    exec sleep 20
    ;;
esac
`, { mode: 0o700 });
    const host = new CliUp(ws.runsDir());
    host.bin = bin;
    host.setRoot(ws.root);
    process.env.HERDR_ENV = "1";
    process.env.HERDR_SESSION = "ambient";
    expect(await host.sessionRunning()).toBe(false);
    await host.startSession();
    expect(host.insideHerdr()).toBe(true);
    expect(process.env.HERDR_SESSION).toBe("fake");
    expect(readFileSync(join(ws.root, "argv"), "utf8").split("\n")[0])
      .toBe(`--session ${farmOf(ws.root)} status server --json`);
    expect(readFileSync(join(ws.runsDir(), "herdr-server.log"), "utf8")).toContain("server was here");
    const pid = readFileSync(pidFile, "utf8").trim();
    const pgid = execFileSync("ps", ["-o", "pgid=", "-p", pid], { encoding: "utf8" }).trim();
    const ownPgid = execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim();
    expect(pgid).toBe(pid);
    expect(pgid).not.toBe(ownPgid);
  } finally {
    try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM"); } catch { /* process may not have started */ }
    if (env === undefined) delete process.env.HERDR_ENV;
    else process.env.HERDR_ENV = env;
    ws.cleanup();
  }
});

it("delegates service detection and startup to systemd or launchd", () => {
  const ws = new TestWorkspace("up-service");
  try {
    const runner = { run: vi.fn().mockReturnValue({ code: 0, stdout: "loaded\n", stderr: "" }) };
    const systemd = Service.resolve("systemd", ws.root, null, { label: null, dir: null }, 501);
    const linux = new ServiceHost(ws.runsDir(), systemd, runner);
    expect(linux.unitInstalled()).toBe(true);
    linux.startUnit();
    expect(runner.run).toHaveBeenLastCalledWith("systemctl", ["--user", "start", "quaqua-daemon.service"]);
    const launchd = Service.resolve("launchd", ws.root, null, { label: null, dir: null }, 501);
    const mac = new ServiceHost(ws.runsDir(), launchd, runner);
    expect(mac.unitInstalled()).toBe(false);
    mkdirSync(dirname(launchd.file), { recursive: true });
    writeFileSync(launchd.file, "<plist/>");
    expect(mac.unitInstalled()).toBe(true);
    mac.startUnit();
    expect(runner.run).toHaveBeenLastCalledWith("launchctl", ["kickstart", "gui/501/com.quaqua.daemon"]);
  } finally { ws.cleanup(); }
});

// herdr 0.9.5 lists a saved pane and its agent about a second before it spawns the
// pane's shell and relaunches the agent there itself. Until then `pane process-info`
// answers pane_not_found, so the daemon's scan skips the pane: it finds no harness to
// adopt, or only some of them, and a start is refused.
it("asks for no adoption while herdr still restores panes, then adopts the agent it brought back", async () => {
  const { host, daemon } = hosts();
  host.sessionRunning.mockReturnValue(false);
  daemon.wait = () => ({ deadlineMs: 10_000, pollMs: 600 });
  host.restoreView
    .mockReturnValueOnce({ pending: true, agent: true })
    .mockReturnValueOnce({ pending: true, agent: true })
    .mockReturnValue({ pending: false, agent: true });
  daemon.cosAdopt
    .mockResolvedValueOnce({ kind: "none", pane: null, pid: null })
    .mockResolvedValueOnce({ kind: "adopted", pane: "p1", pid: 42 });
  expect(await up(host, daemon)).toBe("adopted");
  // Two polls of a partial restore pass before the scan is asked at all.
  expect(daemon.sleep.mock.invocationCallOrder[1]).toBeLessThan(daemon.cosAdopt.mock.invocationCallOrder[0]!);
  expect(daemon.cosAdopt).toHaveBeenCalledTimes(2);
  expect(daemon.cosStart).not.toHaveBeenCalled();
});

it("stops waiting for herdr's agent at the wait budget and lets the daemon answer the start", async () => {
  const { host, daemon } = hosts();
  host.sessionRunning.mockReturnValue(false);
  host.restoreView.mockReturnValue({ pending: false, agent: true });
  expect(await up(host, daemon)).toBe("fresh");
  // deadlineMs 1000, pollMs 600: the first ask, one after 600 ms, one at the deadline.
  expect(daemon.cosAdopt).toHaveBeenCalledTimes(3);
  expect(daemon.sleep.mock.calls.map(([ms]) => ms)).toEqual([600, 400]);
  expect(daemon.cosStart).toHaveBeenCalledTimes(1);
});

it("gives a restore that never finishes the same budget, then asks once", async () => {
  const { host, daemon } = hosts();
  host.sessionRunning.mockReturnValue(false);
  host.restoreView.mockReturnValue({ pending: true, agent: false });
  expect(await up(host, daemon)).toBe("fresh");
  expect(daemon.sleep.mock.calls.map(([ms]) => ms)).toEqual([600, 400]);
  expect(daemon.cosAdopt).toHaveBeenCalledTimes(1);
  expect(daemon.cosStart).toHaveBeenCalledTimes(1);
});

it("keeps waiting when herdr does not answer and starts once the agent is gone from the pane", async () => {
  const { host, daemon } = hosts();
  host.sessionRunning.mockReturnValue(false);
  daemon.wait = () => ({ deadlineMs: 10_000, pollMs: 600 });
  host.restoreView
    .mockReturnValueOnce({ pending: false, agent: true })
    .mockReturnValueOnce(null)
    .mockReturnValueOnce({ pending: false, agent: true })
    .mockReturnValue({ pending: false, agent: false });
  expect(await up(host, daemon)).toBe("fresh");
  expect(daemon.cosAdopt).toHaveBeenCalledTimes(3);
  expect(daemon.sleep.mock.calls.map(([ms]) => ms)).toEqual([600, 600]);
  expect(daemon.cosStart).toHaveBeenCalledTimes(1);
});

it("does not wait on a session that was already running, or on a restored pane with no agent", async () => {
  const running = hosts();
  running.host.restoreView.mockReturnValue({ pending: true, agent: true });
  expect(await up(running.host, running.daemon)).toBe("fresh");
  expect(running.host.restoreView).not.toHaveBeenCalled();
  expect(running.daemon.cosAdopt).toHaveBeenCalledTimes(1);
  expect(running.daemon.sleep).not.toHaveBeenCalled();
  const empty = hosts();
  empty.host.sessionRunning.mockReturnValue(false);
  expect(await up(empty.host, empty.daemon)).toBe("fresh");
  expect(empty.daemon.cosAdopt).toHaveBeenCalledTimes(1);
  expect(empty.daemon.sleep).not.toHaveBeenCalled();
});

it("counts as restorable every listed pane herdr did not give up on", () => {
  const body = JSON.stringify({ result: { panes: [
    { pane_id: "w1:p1", agent: "claude" },
    { pane_id: "w1:p2", restore_error: "Saved directory is unavailable." },
    { pane_id: "w2:p3", foreground_cwd: "/scratch" },
    { agent: "claude" },
  ] } });
  expect(restorablePanes(body)).toEqual(["w1:p1", "w2:p3"]);
  expect(restorablePanes("not json")).toEqual([]);
});
