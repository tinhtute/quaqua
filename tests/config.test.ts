import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, relative } from "node:path";
import type { DatabaseSync } from "../src/core/db/sqlite.js";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { stubEnv, unstubAllEnvs } from "./helpers.js";
import { Registry } from "../src/cli/index.js";
import * as config from "../src/governance/config/index.js";
import { parse } from "../src/governance/config/parse.js";
import type { DaemonCtx, DaemonHost, VerbHandler } from "../src/core/contracts/index.js";
import { openDb } from "../src/core/db/index.js";
import { FakeHerdr } from "../src/orchestration/herdr/index.js";
import { errResponse, okResponse, parseRequestLine, RpcError, socketPath, type RpcRequest } from "../src/core/rpc/index.js";
import { TestWorkspace } from "./testkit/index.js";

const fixturePath = fileURLToPath(new URL("./fixtures/team.toml", import.meta.url));
const fixture = readFileSync(fixturePath, "utf8");
const tables = ["harness", "kind", "purpose", "kind_reviewer", "profile", "profile_kind", "topology_edge", "setting", "engine_default"];
const snapshot = (db: DatabaseSync, names = tables) => names.map(t => db.prepare("SELECT * FROM " + t + " ORDER BY 1").all());
let ws: TestWorkspace;
let db: DatabaseSync;
beforeEach(() => {
  ws = new TestWorkspace("config");
  db = openDb(ws.dbPath());
  stubEnv("QUAQUA_PROFILE", undefined);
});
afterEach(() => {
  db.close();
  ws.cleanup();
  unstubAllEnvs();
});

describe("config", () => {
  it("seeds the template once and resolves targets without the TOML file", () => {
    writeFileSync(ws.teamToml(), fixture);
    expect(config.init(db, ws.teamToml())).toBe(config.Seeded.Fresh);
    unlinkSync(ws.teamToml());
    expect(config.resolveSpawn(db, "tieude")).toMatchObject({
      harness: { name: "pi", driver: "native" }, effort: "high", fallback: "sude",
      model: "mistral/deepseek-v4-1-flash-1017",
    });
    expect(() => config.resolveSpawn(db, "ghost")).toThrow("no such kind 'ghost'");
    expect(config.roster(db).map(k => k.name)).toEqual(["ni", "sude", "suhuynh", "tieude", "truonglao"]);
    expect(config.harness(db, "opencode")?.driver).toBe("generic");
    expect(config.harness(db, "omp")).toBeNull();
    expect(config.purposeKind(db, "build")).toBe("sude");
    expect(config.purposeKind(db, "design")).toBe("truonglao");
    expect(config.reviewers(db)).toEqual(["suhuynh"]);
    expect(config.setting(db, "limits.depth")).toBe(2);
    expect(config.setting(db, "timers.stall")).toBe("10m");
    expect(config.setting(db, "roles.lead.max_peers")).toBe(4);
    expect(config.topology(db)).toEqual([
      { from: "cos", to: "lead", edge: "spawn" },
      { from: "cos", to: "peer", edge: "spawn" },
      { from: "lead", to: "cos", edge: "report" },
      { from: "lead", to: "peer", edge: "spawn" },
    ]);
    config.setConfig(db, "kind.ni.model", "edited");
    const before = snapshot(db);
    expect(config.seed(db, "not toml")).toBe(config.Seeded.AlreadySeeded);
    expect(snapshot(db)).toEqual(before);
  });

  it("atomically refuses unknown harnesses in seeds, edits, imports and file validation", () => {
    for (const h of ["omp", "nope"]) {
      const invalid = fixture.replaceAll('harness = "pi"', 'harness = "' + h + '"');
      expect(() => config.seed(db, invalid)).toThrow("unknown harness '" + h + "'");
      expect(snapshot(db)).toEqual(tables.map(() => []));
    }
    config.seed(db, fixture);
    const before = snapshot(db);
    for (const h of ["omp", "nope"]) {
      const invalid = fixture.replaceAll('harness = "pi"', 'harness = "' + h + '"');
      writeFileSync(ws.teamToml(), invalid);
      expect(() => config.execConfig(db, ["validate", ws.teamToml()])).toThrow("unknown harness");
      expect(() => config.importConfig(db, invalid, true)).toThrow("unknown harness");
      expect(() => config.setConfig(db, "kind.ni.harness", h)).toThrow("unknown harness");
      expect(() => config.setConfig(db, "kind.fresh", JSON.stringify({ harness: h, model: "m" }))).toThrow("unknown harness");
      expect(snapshot(db)).toEqual(before);
    }
  });

  it("sets typed roles, kind fields and reviewers without rewriting the source file", () => {
    config.seed(db, fixture);
    writeFileSync(ws.teamToml(), fixture);
    config.setConfig(db, "roles.lead.reports_to", "supervisor");
    expect(config.topology(db).filter(e => e.from === "lead" && e.edge === "report")).toEqual([{ from: "lead", to: "supervisor", edge: "report" }]);
    expect(config.setting(db, "roles.lead.reports_to")).toBeUndefined();
    config.setConfig(db, "roles.lead.reports_to", "owner");
    expect(config.topology(db).some(e => e.from === "lead" && e.edge === "report")).toBe(false);
    expect(config.setting(db, "roles.lead.reports_to")).toBe("owner");
    expect(() => config.setConfig(db, "roles.lead.reports_to", "nobody")).toThrow("unknown role");
    expect(() => config.setConfig(db, "roles.lead.max_peers", "abc")).toThrow("expected an integer >= 0");
    expect(() => config.setConfig(db, "roles.lead.can_prompt", '["wizard"]')).toThrow("unknown role");
    expect(() => config.setConfig(db, "roles.lead.can_prompt", "[3]")).toThrow("expected string entries");
    config.setConfig(db, "roles.lead.max_peers", "6");
    config.setConfig(db, "roles.lead.can_prompt", '["peer"]');
    config.setConfig(db, "kind.scout", '{"harness":"pi","model":"m","effort":"low","fallback":"ni","can_review":true,"spawn":"approve","on_cost_cap":"kill"}');
    config.setConfig(db, "kind.scout.effort", "null");
    config.setConfig(db, "purpose.scout", "scout");
    config.setConfig(db, "reviewers", '["scout","ni"]');
    expect(config.getConfig(db, "kind.scout")).toMatchObject({ effort: null, fallback: "ni", can_review: true, spawn: "approve", on_cost_cap: "kill" });
    expect(config.getConfig(db, "purpose.scout")).toBe("scout");
    expect(config.getConfig(db, "strategy.default_reviewer")).toEqual(["scout", "ni"]);
    expect(config.execRoster(db)).toContain("scout\tpi/m\tuse: -\tavoid: -");
    expect(readFileSync(ws.teamToml(), "utf8")).toBe(fixture);
  });

  const declared = '[harnesses.kimi]\nherdr_kind = "kimi"\nefforts = ["low"]\nargs = ["-m", "{model}"]\n[kinds.k]\nharness = "kimi"\nmodel = "m"\neffort = "low"\n';
  it.each([
    ["omp", declared.replaceAll("kimi", "omp"), "unknown harness"],
    ["native", declared.replaceAll("kimi", "claude"), "cannot be redeclared"],
    ["uppercase", declared.replaceAll("kimi", "Kimi"), "must be lowercase"],
    ["no model", declared.replace("{model}", "m"), "must contain {model}"],
    ["unknown placeholder", declared.replace("{model}", "{model}{nope}"), "unknown placeholder"],
    ["deferred placeholder", declared.replace("{model}", "{model}{prompt}"), "not wired yet"],
    ["interrupt key", declared.replace("\nargs", '\nstop_keys = ["ctrl+c"]\nargs'), "must never send ctrl+c"],
    ["error shape", declared.replace("\nargs", '\nerror_shape = "zzz"\nargs'), "unknown error_shape"],
  ])("refuses invalid declared harness: %s", (_name, text, message) => {
    expect(() => config.importConfig(db, text)).toThrow(message);
    expect(snapshot(db)).toEqual(tables.map(() => []));
  });

  it("imports a declared harness and uses it in later edits and CoS argv", () => {
    expect(config.importConfig(db, declared)).toEqual([1, []]);
    expect(config.resolveSpawn(db, "k").harness).toMatchObject({ name: "kimi", driver: "generic", spec: { herdr_kind: "kimi", args: ["-m", "{model}"] } });
    config.setConfig(db, "kind.k2", '{"harness":"kimi","model":"m2"}');
    expect(config.execConfig(db, ["validate"])).toBe("ok");
    expect(() => config.setConfig(db, "kind.k2.effort", "high")).toThrow("harnesses.kimi.efforts");
    config.setConfig(db, "roles.cos.harness", "kimi");
    config.setConfig(db, "roles.cos.model", "m with spaces");
    config.setConfig(db, "roles.cos.effort", "low");
    expect(config.cosLaunch(db).argv).toEqual(["kimi", "-m", "m with spaces"]);
  });

  it("switches only future reads and lets the CLI's profile override the stored switch", () => {
    config.seed(db, fixture);
    db.exec("INSERT INTO agent (name, role, started_ms) VALUES ('w1', 'peer', 2)");
    const live = snapshot(db, ["agent", "run"]);
    config.setConfig(db, "profile.fast", '{"ni":{"model":"haiku-5.5","effort":"low"}}');
    config.setConfig(db, "profile.alt.ni", '{"model":"sonnet-5.5"}');
    expect(config.getConfig(db, "profile.alt")).toEqual({ ni: { harness: null, model: "sonnet-5.5", effort: null } });
    expect(config.kind(db, "ni")?.model).toBe("opus-5.5");
    config.setConfig(db, "profile", "fast");
    expect(config.resolveSpawn(db, "ni")).toMatchObject({ model: "haiku-5.5", effort: "low" });
    stubEnv("QUAQUA_PROFILE", " alt ");
    expect(config.kind(db, "ni")?.model).toBe("sonnet-5.5");
    expect(config.execRoster(db, "alt")).toContain("sonnet-5.5");
    expect(config.execRoster(db)).toContain("haiku-5.5");
    expect(config.getConfig(db, "kind.ni.model")).toBe("opus-5.5");
    expect(() => config.setConfig(db, "profile", "missing")).toThrow("unknown profile 'missing'");
    stubEnv("QUAQUA_PROFILE", undefined);
    config.setConfig(db, "profile", "none");
    expect(config.kind(db, "ni")?.model).toBe("opus-5.5");
    expect(snapshot(db, ["agent", "run"])).toEqual(live);
  });

  it("reports drift and refuses resets including fields omitted from a named kind", () => {
    config.seed(db, fixture);
    writeFileSync(ws.teamToml(), fixture);
    config.setConfig(db, "limits.depth", "3");
    config.setConfig(db, "kind.ni.effort", "high");
    const before = snapshot(db);
    expect(config.execConfig(db, ["validate"], ws.runsDir())).toContain('limits.depth: stored 3, team.toml 2');
    expect(config.diff(db, fixture)).toContain('~ limits.depth: stored 3 -> default 2');
    expect(() => config.importConfig(db, fixture)).toThrow("nothing written, rerun with --yes");
    expect(snapshot(db)).toEqual(before);
    const partial = '[kinds.ni]\nharness = "claude"\nmodel = "opus-5.5"\n';
    expect(() => config.importConfig(db, partial)).toThrow('kinds.ni.effort: stored "high", import writes (unset)');
    expect(snapshot(db)).toEqual(before);
    expect(config.importConfig(db, fixture, true)[0]).toBe(5);
    expect(config.diff(db, fixture)).toBe("no differences");
    expect(readFileSync(ws.teamToml(), "utf8")).toBe(fixture);
  });

  it("round-trips base TOML, including profile and role values, without changing storage", () => {
    config.seed(db, config.ENGINE_DEFAULT);
    config.setConfig(db, "profile.alt.ni", '{"model":"sonnet-5.5"}');
    config.setConfig(db, "profile", "alt");
    config.setConfig(db, "roles.lead.max_peers", "6");
    config.setConfig(db, "ui.cos_label", " 🎯 Lead ");
    const before = snapshot(db);
    const text = config.exportToml(db);
    const fork = openDb(ws.dbPath() + ".fork");
    try {
      config.seed(fork, text);
      expect(snapshot(fork)).toEqual(before);
      expect(config.diff(db, text)).toBe("no differences");
    } finally {
      fork.close();
    }
    expect(config.kind(db, "ni")?.model).toBe("sonnet-5.5");
    expect(config.cosLabelIn(ws.runsDir())).toBe("🎯 Lead");
    expect(snapshot(db)).toEqual(before);
  });

  it("matches Rust's tagged datetime settings without losing nanoseconds", () => {
    const source = [
      "[timers]",
      "at = 1979-05-27 07:32:00.1234567891z",
      "same_as_text = '1979-05-27T07:32:00.123456789Z'",
      "sample = [1979-05-27, 10:30, { at = 10:30:01.00001, label = 'at = 1999-01-01' }]",
      'note = """',
      "at = 1999-01-01",
      '"""',
      "[timers.1979-05-27]",
      "sample = 5 # at = 1999-01-01",
      "",
    ].join("\n");
    const date = (value: string) => ({ $__toml_private_datetime: value });
    config.seed(db, source);
    expect(config.setting(db, "timers.at")).toEqual(date("1979-05-27T07:32:00.123456789Z"));
    expect(config.setting(db, "timers.same_as_text")).toBe("1979-05-27T07:32:00.123456789Z");
    expect(config.setting(db, "timers.sample")).toEqual([
      date("1979-05-27"), date("10:30"), { at: date("10:30:01.00001"), label: "at = 1999-01-01" },
    ]);
    expect(config.setting(db, "timers.note")).toBe("at = 1999-01-01\n");
    expect(config.setting(db, "timers.1979-05-27")).toEqual({ sample: 5 });
    expect(config.exportToml(db)).toContain('"$__toml_private_datetime" = "1979-05-27T07:32:00.123456789Z"');
    expect(config.diff(db, source)).toBe("no differences");
    expect(() => config.importConfig(db, "[timers]\nat = 1979-02-30")).toThrow("invalid datetime");
  });

  it("validates datetime drift without mismatching stored tags and TOML literals", () => {
    const before = "[timers]\nat = 10:30:00.123456789\nlist = [10:30:00.123456789, { at = 1979-05-27 }]\n";
    config.seed(db, before);
    writeFileSync(ws.teamToml(), before);
    expect(config.execConfig(db, ["validate"], ws.runsDir())).toBe("ok");

    const edited = before.replace("at = 10:30:00.123456789", "at = 10:30:00.123456788");
    writeFileSync(ws.teamToml(), edited);
    expect(config.execConfig(db, ["validate"], ws.runsDir())).toContain(
      "1 stored value(s) differ from team.toml",
    );
    expect(config.conflicts(db, edited)).toEqual([[
      "timers.at",
      '{ "$__toml_private_datetime" = "10:30:00.123456789" }',
      '{ "$__toml_private_datetime" = "10:30:00.123456788" }',
    ]]);
  });

  it("requires --yes when a datetime tag in exported TOML is edited even to an equivalent spelling", () => {
    const source = "[timers]\nat = 10:30:00.1\n";
    config.seed(db, source);
    expect(config.importConfig(db, source.replace(".1", ".100"))).toEqual([0, []]);
    const edited = config.exportToml(db).replace("10:30:00.1", "10:30:00.100");
    const before = snapshot(db);

    expect(() => config.importConfig(db, edited)).toThrow("nothing written, rerun with --yes");
    expect(snapshot(db)).toEqual(before);
    expect(config.importConfig(db, edited, true)[1]).toEqual([[
      "timers.at",
      '{ "$__toml_private_datetime" = "10:30:00.1" }',
      '{ "$__toml_private_datetime" = "10:30:00.100" }',
    ]]);
    expect(config.setting(db, "timers.at")).toEqual({ $__toml_private_datetime: "10:30:00.100" });
    expect(config.conflicts(db, source).map(([key]) => key)).toEqual(["timers.at"]);
  });

  it("uses explicit CoS launch settings and diagnoses missing and invalid keys", () => {
    expect(() => config.cosLaunch(db)).toThrow(/quaqua config set roles\.cos\.harness <harness>[\s\S]+roles\.cos\.model <model>[\s\S]+roles\.cos\.effort <effort>/);
    config.seed(db, config.ENGINE_DEFAULT);
    const launch = config.cosLaunch(db);
    expect(launch.argv).toEqual(["claude", "--model", "claude-opus-5-5", "--effort", "low"]);
    expect(launch.agentArgs()).toEqual(launch.argv.slice(1));
    config.setConfig(db, "roles.cos.harness", "pi");
    expect(config.cosLaunch(db).argv).toEqual(["pi", "--model", "opus-5.5", "--thinking", "low", "-e", ".qq/pi-gate.ts"]);
    expect(() => config.setConfig(db, "roles.lead.model", "forbidden")).toThrow("unknown key");
    config.setConfig(db, "roles.cos.harness", "nonexistent");
    expect(() => config.execConfig(db, ["validate"])).toThrow("unknown harness");
    expect(() => config.cosLaunch(db)).toThrow("roles.cos.harness");
  });

  it("reads every worker cap from the config database, the shipped template supplying the defaults", () => {
    config.seed(db, fixture);
    expect(config.workerCap(db, "alpha")).toEqual({
      cap: 4, key: "limits.max_workers_per_project", source: "inherited", requested: 4,
      ceiling: { value: 8, key: "limits.max_workers_ceiling" },
    });
    expect(config.workerCap(db, "zimage")).toMatchObject({
      cap: 3, requested: 3, source: "project", key: "projects.zimage.max_workers",
    });
    config.setConfig(db, "projects.alpha.max_workers", "2");
    expect(config.workerCap(db, "alpha")).toMatchObject({ cap: 2, key: "projects.alpha.max_workers", source: "project" });
    config.setConfig(db, "limits.max_workers_ceiling", "2");
    config.setConfig(db, "projects.alpha.max_workers", "5");
    expect(config.workerCap(db, "alpha")).toMatchObject({ cap: 2, requested: 5, key: "projects.alpha.max_workers" });
    expect(config.workerCap(db, "zimage")).toMatchObject({ cap: 2, requested: 3 });
    expect(() => config.setConfig(db, "projects.alpha.max_workers", "0")).toThrow("expected an integer >= 1");
    expect(() => config.setConfig(db, "limits.max_workers_ceiling", "many")).toThrow("expected an integer >= 1");
    expect(config.getConfig(db, "projects.alpha.max_workers")).toBe(5);
    expect(config.getConfig(db, "limits.max_workers_per_project")).toBe(4);
    expect(config.exportToml(db)).toContain("max_workers = 5");
  });
  it("reads a cap stored in the retired shape, and the current row wins over it", () => {
    config.seed(db, fixture);
    const put = (key: string, value: unknown) => db.prepare(
      "INSERT INTO setting(key,value_json) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json")
      .run(key, JSON.stringify(value));
    put("projects.table", { max_workers_per_orchestrator: 3 });
    expect(config.workerCap(db, "table")).toMatchObject({
      cap: 3, requested: 3, source: "legacy", key: "projects.table.max_workers_per_orchestrator",
    });
    put("projects.tablerow", { max_workers: 2 });
    expect(config.workerCap(db, "tablerow")).toMatchObject({ cap: 2, source: "legacy", key: "projects.tablerow.max_workers" });
    config.setConfig(db, "projects.leaf.max_workers_per_orchestrator", "5");
    expect(config.workerCap(db, "leaf")).toMatchObject({
      cap: 5, source: "legacy", key: "projects.leaf.max_workers_per_orchestrator",
    });
    config.setConfig(db, "projects.table.max_workers", "6");
    expect(config.workerCap(db, "table")).toMatchObject({ cap: 6, source: "project", key: "projects.table.max_workers" });
  });
  it("lets a stored 0 freeze one orchestrator, and reports a bad lead cap to a Lead only", () => {
    config.seed(db, fixture);
    config.setConfig(db, "limits.max_workers_per_orchestrator", "0");
    expect(config.orchestratorCap(db, undefined)).toEqual({ max: 0, key: "limits.max_workers_per_orchestrator" });
    expect(config.orchestratorCap(db, "cos")).toEqual({ max: 0, key: "limits.max_workers_per_orchestrator" });
    expect(config.orchestratorCap(db, "lead")).toEqual({ max: 0, key: "limits.max_workers_per_orchestrator" });
    db.prepare("INSERT INTO setting(key,value_json) VALUES ('roles.lead.max_peers','-1') " +
      "ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json").run();
    expect(config.orchestratorCap(db, undefined)).toEqual({ max: 0, key: "limits.max_workers_per_orchestrator" });
    expect(() => config.orchestratorCap(db, "lead")).toThrow("roles.lead.max_peers");
    config.setConfig(db, "roles.lead.max_peers", "0");
    config.setConfig(db, "limits.max_workers_per_orchestrator", "8");
    expect(config.orchestratorCap(db, "lead")).toEqual({ max: 0, key: "roles.lead.max_peers" });
  });
  it("takes every defaulted cap from the shipped template, and the template carries each one", () => {
    const shipped = parse(readFileSync(new URL("../templates/workspace/team.toml", import.meta.url), "utf8")).settings;
    for (const key of config.DEFAULTED_KEYS) {
      expect(shipped.get(key), key).toBeDefined();
      expect(config.engineDefault(key), key).toBe(shipped.get(key));
    }
    expect(shipped.get("limits.max_workers_per_project")).toBe(4);
    expect(shipped.get("limits.max_workers_ceiling")).toBe(8);
  });
  it("names every cap key it defaults in the no-argument `config diff`", () => {
    config.seed(db, "[timers]\nstall = \"10m\"\n");
    const out = config.diff(db);
    expect(out).toContain("+ limits.max_workers_per_project = 4");
    expect(out).toContain("+ limits.max_workers_ceiling = 8");
    expect(config.getConfig(db, "limits.max_workers_ceiling")).toBe(8);
    expect(() => config.getConfig(db, "projects.absent.max_workers")).toThrow("no such key");
  });
  it("reads optional launchd and timing settings and uses defaults when absent", () => {    expect(config.launchdConfig(db)).toEqual({ label: null, dir: null });
    expect(config.daemonStartSec(db)).toBe(90);
    stubEnv("QQ_STALL_SEC", undefined);
    expect(config.stallSec(db)).toBe(600);
    config.setConfig(db, "daemon.launchd_label", "com.example.quaqua");
    config.setConfig(db, "daemon.launchd_dir", "foo");
    config.setConfig(db, "notify.daemon_start_sec", "0");
    config.setConfig(db, "notify.stall_sec", "1.25");
    expect(config.launchdConfigIn(ws.runsDir())).toEqual({ label: "com.example.quaqua", dir: "foo" });
    expect(config.daemonStartSec(db)).toBe(90);
    expect(config.stallSec(db)).toBe(1.25);
    stubEnv("QQ_STALL_SEC", "0");
    expect(config.stallSec(db)).toBe(0);
  });
});

describe("CLI and daemon registration", () => {
  const ctx = (): DaemonCtx => ({
    db, runsDir: ws.runsDir(), socket: socketPath(ws.runsDir()), herdr: new FakeHerdr(), requestShutdown() {},
  });

  it("refuses Principal, unmapped and peer writes, but permits reads", () => {
    config.seed(db, fixture);
    const choice = config.configHandler((_db, caller) => caller === "cos" ? null : caller + " -> config: refused");
    const before = snapshot(db);
    const write: RpcRequest = { verb: "config", args: { argv: ["set", "limits.depth", "3"] } };
    expect(() => choice(ctx(), { ...write, caller: "owner", caller_principal: true })).toThrow("agent_only");
    expect(() => choice(ctx(), write)).toThrow("identified caller");
    expect(() => choice(ctx(), { ...write, caller: "peer" })).toThrow("peer -> config");
    expect(() => config.configHandler()(ctx(), { ...write, caller: "cos" })).toThrow("authority is unavailable");
    expect(choice(ctx(), { verb: "config", args: { argv: ["get", "limits.depth"] }, caller_principal: true })).toEqual({ out: "2" });
    expect(snapshot(db)).toEqual(before);
    expect(choice(ctx(), { ...write, caller: "cos" })).toEqual({ out: "set limits.depth" });
    expect(config.setting(db, "limits.depth")).toBe(3);
  });

  it("transports a caller-relative import path over RPC and dispatches registered roster", async () => {
    const reg = new Registry();
    const handlers = new Map<string, VerbHandler>();
    const host: DaemonHost = {
      registerVerb: (name, fn) => { handlers.set(name, fn); },
      registerKind() {}, enableService() {}, async serve() {},
    };
    config.installConfig(() => null)(reg, host);
    const context = ctx();
    const server = createServer(conn => {
      conn.once("data", async buf => {
        try {
          const req = parseRequestLine(buf.toString().trim());
          req.caller = "cos";
          conn.end(JSON.stringify(okResponse(await handlers.get(req.verb)!(context, req))) + "\n");
        } catch (err) {
          conn.end(JSON.stringify(errResponse(err instanceof RpcError ? err : new RpcError("internal", String(err)))) + "\n");
        }
      });
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(context.socket, resolve));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await reg.dispatch(context, ["config", "import", relative(process.cwd(), fixturePath)])).toBe(0);
      expect(log).toHaveBeenCalledWith("imported 5 kinds");
      const physical = join(ws.root, "physical");
      mkdirSync(join(physical, "child"), { recursive: true });
      const link = join(ws.root, "link");
      symlinkSync(join(physical, "child"), link, "junction");
      writeFileSync(join(physical, "alternatives.toml"), '[limits]\nextra = 3\n');
      writeFileSync(join(ws.root, "alternatives.toml"), '[limits]\nextra = 8\n');
      expect(await reg.dispatch(context, ["config", "import", relative(process.cwd(), link) + "/../alternatives.toml"])).toBe(0);
      expect(config.setting(db, "limits.extra")).toBe(3);
      expect(await reg.dispatch(context, ["roster"])).toBe(0);
      expect(log).toHaveBeenLastCalledWith(expect.stringContaining("ni\tclaude/opus-5.5"));
      for (const args of [[], ["bogus"], ["set", "limits.depth"], ["import"]]) {
        expect(await reg.dispatch(context, ["config", ...args])).toBe(2);
      }
    } finally {
      stderr.mockRestore();
      log.mockRestore();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
