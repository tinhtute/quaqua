import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import type { DatabaseSync } from "../../core/db/sqlite.js";
import { CliError, rpcCall, type CliEnv, type Install } from "../../cli/index.js";
import { AGENT_ONLY, type DaemonCtx } from "../../core/contracts/index.js";
import { BAD_REQUEST, RpcError, type JsonValue, type RpcRequest } from "../../core/rpc/index.js";
import { changedKeys, conflicts, diff, exportTable, exportToml, type Change } from "./export.js";
import { DEFAULTED_KEYS, engineDefault } from "./defaults.js";
import { ACTIVE_PROFILE, badType, capProblem, ConfigError, COS_KEYS, invalid, isCapKey, isRole, isTable, KIND_FIELDS, parse, parseOverride, roleList, SETTING_SECTIONS, unknownKind, unknownRole, validate } from "./parse.js";
import {
  baseKind, baseRoster, envProfile, onCostCap, purposeKind, purposes, putSetting, reviewers, rosterAs,
  setting, settingOrDefault, standIn, storedHarnesses, storedParsed, storedProfiles, transaction, writeEdge, writeFallback,
  writeHarnesses, writeKind, writeProfiles, writePurpose, writeReviewers, type Kind,
} from "./store.js";

const HELP = "get [key] | set <key> <value> | import <file> | validate [file] | export | diff [file]";
const usage = (message: string) => new CliError(2, "usage: quaqua config " + message);
const fail = (message: string) => new CliError(1, message);
const pretty = (value: JsonValue): string => JSON.stringify(value, null, 2);
const nameOk = (name: string) => name.length > 0 && name === name.toLowerCase();

function split(s: string): [string, string | undefined] {
  const i = s.indexOf(".");
  return i < 0 ? [s, undefined] : [s.slice(0, i), s.slice(i + 1)];
}

function loose(raw: string): JsonValue {
  try {
    return JSON.parse(raw) as JsonValue;
  } catch {
    return raw;
  }
}

function kindJson(db: DatabaseSync, k: Kind): Record<string, JsonValue> {
  const { spawn_approval, ...row } = k;
  return { ...row, spawn: spawn_approval ? "approve" : "auto", on_cost_cap: onCostCap(db, k.name) };
}

export function getConfig(db: DatabaseSync, key?: string): JsonValue {
  const no = (): never => { throw fail("no such key '" + key + "'"); };
  if (key === undefined) {
    const settings = db.prepare("SELECT key, value_json FROM setting ORDER BY key").all() as { key: string; value_json: string }[];
    const stored = new Map(settings.map(({ key, value_json }) => [key, JSON.parse(value_json) as JsonValue]));
    for (const key of DEFAULTED_KEYS) {
      const value = engineDefault(key);
      if (value !== undefined && !stored.has(key)) stored.set(key, value);
    }
    return {
      kinds: Object.fromEntries(baseRoster(db).map(k => [k.name, kindJson(db, k)])),
      purposes: Object.fromEntries(purposes(db)),
      reviewers: reviewers(db),
      settings: Object.fromEntries([...stored].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
    };
  }
  if (key === "reviewers" || key === "strategy.default_reviewer") return reviewers(db);
  if (key.startsWith("kind.")) {
    const [name, field] = split(key.slice(5));
    const v = kindJson(db, baseKind(db, name) ?? no());
    return field === undefined ? v : Object.hasOwn(v, field) ? v[field]! : no();
  }
  if (key.startsWith("profile.")) {
    const profile = storedProfiles(db).get(key.slice(8)) ?? no();
    return Object.fromEntries([...profile].map(([k, o]) => [k, {
      harness: o.harness ?? null, model: o.model ?? null, effort: o.effort ?? null,
    }]));
  }
  if (key.startsWith("purpose.")) return purposeKind(db, key.slice(8)) ?? no();
  const value = settingOrDefault(db, key);
  return value === undefined ? no() : value;
}

function editKind(db: DatabaseSync, name: string, patch: Record<string, unknown>): void {
  if (!nameOk(name)) throw new CliError(2, "kind name '" + name + "' must be lowercase");
  const base = baseKind(db, name);
  const row: Record<string, unknown> = { ...(base && kindJson(db, base)), ...patch };
  for (const f of Object.keys(patch)) if (!KIND_FIELDS.includes(f)) throw new CliError(2, "unknown kind field '" + f + "'");
  const str = (f: string) => {
    const v = row[f];
    if (v == null || typeof v === "string") return v ?? null;
    throw new CliError(2, "kind." + name + "." + f + " must be a string");
  };
  const need = (f: string) => {
    const v = str(f);
    if (v !== null) return v;
    throw new CliError(2, "kind '" + name + "' needs '" + f + "'");
  };
  const canReview = row.can_review ?? false;
  if (typeof canReview !== "boolean") throw new CliError(2, "can_review is true or false");
  const k = {
    harness: need("harness"), model: need("model"), can_review: canReview,
    effort: str("effort"), fallback: str("fallback"), spawn: str("spawn"), on_cost_cap: str("on_cost_cap"),
    use_for: str("use_for"), avoid: str("avoid"),
  };
  const kinds = new Map([[name, k]]);
  const fallback = k.fallback == null || k.fallback === name ? null : baseKind(db, k.fallback);
  validate({
    harnesses: storedHarnesses(db),
    kinds: new Map([...(fallback ? [[fallback.name, standIn(fallback)] as const] : []), ...kinds]),
    profiles: storedProfiles(db),
    purposes: new Map(), reviewers: [], edges: [], settings: new Map(),
  });
  writeKind(db, name, k);
  writeFallback(db, name, k.fallback);
}

function editProfile(db: DatabaseSync, rest: string, raw: string): void {
  const [name, kind] = split(rest);
  if (!nameOk(name) || kind === "") throw new CliError(2, "profile." + rest + ": names must be lowercase and non-empty");
  const parseOne = (v: unknown) => {
    try {
      return parseOverride(v, "profile." + rest);
    } catch (err) {
      throw new CliError(2, errorMessage(err));
    }
  };
  const p = storedParsed(db);
  let perKind = p.profiles.get(name) ?? new Map();
  const value = loose(raw);
  if (kind === undefined) {
    if (!isTable(value)) throw new CliError(2, "profile." + name + ": value must be a JSON object of kind -> override");
    perKind = new Map(Object.entries(value).map(([k, o]) => [k, parseOne(o)]));
  } else if (value === null) perKind.delete(kind);
  else perKind.set(kind, parseOne(value));
  p.profiles.set(name, perKind);
  validate(p);
  db.prepare("DELETE FROM profile_kind WHERE profile = ?").run(name);
  writeProfiles(db, new Map([[name, perKind]]));
}

function settingKey(key: string): boolean {
  const [sec, role, field, ...rest] = key.split(".");
  if (key === "schema_version") return true;
  if (SETTING_SECTIONS.includes(sec!)) return role !== undefined && [role, ...(field === undefined ? [] : [field]), ...rest].every(Boolean);
  return sec === "roles" && role !== undefined && isRole(role) && field !== undefined && !rest.length &&
    (["can_prompt", "reports_to", "max_peers"].includes(field) || (role === "cos" && COS_KEYS.some(k => k === field)));
}

function editSetting(db: DatabaseSync, key: string, value: JsonValue): void {
  const [sec, role, field] = key.split(".");
  if (isCapKey(key)) {
    const problem = capProblem(key, value);
    if (problem !== null) throw new ConfigError(problem);
  }
  if (sec === "roles") {
    if (field === "can_prompt") value = roleList(key, value);
    if (field === "max_peers" && (typeof value !== "number" || !Number.isInteger(value) || value < 0)) badType(key, "integer");
    if (field === "reports_to") {
      if (typeof value !== "string") return badType(key, "string");
      if (!(isRole(value) || value === "owner")) unknownRole(key, value);
      db.prepare("DELETE FROM topology_edge WHERE from_role = ? AND edge = 'report'").run(role!);
      if (isRole(value)) {
        db.prepare("DELETE FROM setting WHERE key = ?").run(key);
        writeEdge(db, { from: role!, to: value, edge: "report" });
        return;
      }
    }
  }
  putSetting(db, key, value);
}

function requireKind(db: DatabaseSync, from: string, name: string): void {
  if (!baseKind(db, name)) unknownKind(from, name);
}

export function setConfig(db: DatabaseSync, key: string, raw: string): void {
  transaction(db, () => {
    writeHarnesses(db, []);
    if (key.startsWith("kind.")) {
      const [name, field] = split(key.slice(5));
      if (field === undefined) {
        const obj = loose(raw);
        if (!isTable(obj)) throw new CliError(2, "kind." + name + ": value must be a JSON object");
        editKind(db, name, obj);
      } else {
        if (!KIND_FIELDS.includes(field)) throw new CliError(2, "unknown kind field '" + field + "'");
        let value: JsonValue = raw;
        if (["effort", "fallback", "use_for", "avoid"].includes(field) && (!raw || raw === "null")) value = null;
        if (field === "can_review") {
          if (!["true", "false", "1", "0"].includes(raw)) throw new CliError(2, "can_review is true or false");
          value = raw === "true" || raw === "1";
        }
        if (!baseKind(db, name)) throw fail("no such kind '" + name + "'");
        editKind(db, name, { [field]: value });
      }
    } else if (key.startsWith("purpose.")) {
      requireKind(db, key, raw);
      writePurpose(db, key.slice(8), raw);
    } else if (key === ACTIVE_PROFILE) {
      const name = raw.trim();
      if (["", "none", "null"].includes(name)) db.prepare("DELETE FROM setting WHERE key = ?").run(key);
      else {
        const p = storedParsed(db);
        p.settings.set(key, name);
        validate(p);
        putSetting(db, key, name);
      }
    } else if (key.startsWith("profile.")) {
      editProfile(db, key.slice(8), raw);
    } else if (key === "reviewers" || key === "strategy.default_reviewer") {
      const list = loose(raw);
      if (!Array.isArray(list)) throw new CliError(2, "reviewers must be a JSON array of kinds");
      writeReviewers(db, list.map(n => {
        if (typeof n !== "string") throw new CliError(2, "reviewers must be strings");
        requireKind(db, "reviewers", n);
        return n;
      }));
    } else {
      if (!settingKey(key)) throw new CliError(2, "unknown key '" + key + "': use kind.<name>[.field], purpose.<p>, reviewers or a team.toml setting");
      editSetting(db, key, loose(raw));
    }
  });
}

function parseChecked(db: DatabaseSync, text: string) {
  const p = parse(text);
  const profiles = storedProfiles(db);
  for (const [n, o] of p.profiles) profiles.set(n, new Map([...(profiles.get(n) ?? []), ...o]));
  const merged = {
    ...p,
    kinds: new Map([...baseRoster(db).map(k => [k.name, standIn(k)] as const), ...p.kinds]),
    harnesses: new Map([...storedHarnesses(db), ...p.harnesses]),
    profiles,
  };
  validate(merged);
  return { p, profiles };
}

function driftLines(changed: Change[], file: string): string {
  return changed.map(([k, before, after]) => "  ~ " + k + ": stored " + before + ", " + file + " " + after).join("\n");
}

export function importConfig(db: DatabaseSync, text: string, yes = false): [number, Change[]] {
  return transaction(db, () => {
    const { p, profiles } = parseChecked(db, text);
    const before = exportTable(db);
    writeHarnesses(db, p.harnesses);
    for (const [n, k] of p.kinds) {
      if (!nameOk(n)) invalid("kind name '" + n + "' must be lowercase");
      writeKind(db, n, k);
    }
    for (const [n, k] of p.kinds) writeFallback(db, n, k.fallback);
    writeProfiles(db, new Map([...p.profiles.keys()].map(n => [n, profiles.get(n)!])));
    for (const [n, kind] of p.purposes) writePurpose(db, n, kind);
    if (p.reviewers.length) writeReviewers(db, p.reviewers);
    for (const edge of p.edges) writeEdge(db, edge, true);
    for (const [key, value] of p.settings) putSetting(db, key, value);
    const changed = changedKeys(before, exportTable(db));
    if (changed.length && !yes) invalid("import would overwrite " + changed.length + " stored value(s); nothing written, rerun with --yes to overwrite:\n" + driftLines(changed, "import writes"));
    return [p.kinds.size, changed];
  });
}

export function execConfig(db: DatabaseSync, args: readonly string[], runsDir?: string): string {
  const [sub, first, second] = args;
  const file = (p: string) => readFileSync(p, "utf8");
  switch (sub) {
    case "get": {
      const value = getConfig(db, first);
      return typeof value === "string" ? value : pretty(value);
    }
    case "set":
      if (first === undefined || second === undefined) throw usage("set <key> <value>");
      setConfig(db, first, second);
      return "set " + first;
    case "import": {
      const tail = args.slice(1);
      const paths = tail.filter(p => p !== "--yes");
      if (paths.length !== 1) throw usage("import <team.toml> [--yes]");
      const [n, changed] = importConfig(db, file(paths[0]!), tail.includes("--yes"));
      return "imported " + n + " kinds" + (changed.length ? "\noverwrote:\n" + driftLines(changed, "import writes") : "");
    }
    case "export": return exportToml(db);
    case "diff": return diff(db, first === undefined ? undefined : file(first));
    case "validate": {
      if (first !== undefined) {
        parseChecked(db, file(first));
        return "ok";
      }
      validate(storedParsed(db));
      if (runsDir === undefined) return "ok";
      let text: string;
      try {
        text = file(join(dirname(runsDir), "team.toml"));
      } catch {
        return "ok";
      }
      const drift = conflicts(db, text);
      return drift.length ? "ok\ndrift: " + drift.length + " stored value(s) differ from team.toml (a plain import refuses them; --yes resets them to the file):\n" + driftLines(drift, "team.toml") : "ok";
    }
    default: throw usage(HELP);
  }
}

export function execRoster(db: DatabaseSync, profile?: string): string {
  return rosterAs(db, profile).map(k => k.name + "\t" + k.harness + "/" + k.model +
    (k.effort === null ? "" : " (" + k.effort + ")") + "\tuse: " + (k.use_for ?? "-") + "\tavoid: " + (k.avoid ?? "-")).join("\n");
}

const errorMessage = (err: unknown) => err instanceof Error ? err.message : String(err);
export const PRINCIPAL_CONFIG: readonly string[] = ["diff", "export", "get", "validate"];

export type CheckConfigWrite = (db: DatabaseSync, caller: string) => string | null;

export function configHandler(checkWrite?: CheckConfigWrite) {
  return (ctx: DaemonCtx, req: RpcRequest): JsonValue => {
    const { argv } = requestArgs(req);
    const sub = argv[0] ?? "";
    if (!PRINCIPAL_CONFIG.includes(sub)) {
      if (req.caller_principal) {
        throw new RpcError(AGENT_ONLY, "'config " + sub + "' changes the farm, so it must be run from the CoS pane: " +
          "the caller speaks as the read-only Principal 'owner' — it is in no herdr pane, in one that hosts " +
          "no known agent, or in one herdr could not describe");
      }
      if (!req.caller) throw new RpcError("refused", "a config write needs an identified caller");
      if (!checkWrite) throw new RpcError("refused", "config write authority is unavailable");
      let refusal: string | null;
      try {
        refusal = checkWrite(ctx.db, req.caller);
      } catch (err) {
        throw new RpcError("internal", errorMessage(err));
      }
      if (refusal !== null) throw new RpcError("refused", refusal);
    }
    return serve(() => execConfig(ctx.db, argv, ctx.runsDir));
  };
}

function requestArgs(req: RpcRequest): { argv: string[]; profile?: string } {
  const body = isTable(req.args) ? req.args : {};
  const argv = Array.isArray(body.argv) ? body.argv.filter((v): v is string => typeof v === "string") : [];
  return { argv, profile: typeof body.profile === "string" && body.profile ? body.profile : undefined };
}

function serve(action: () => string): JsonValue {
  try {
    return { out: action() };
  } catch (err) {
    throw new RpcError(err instanceof CliError && err.code === 2 ? BAD_REQUEST : "config_refused", errorMessage(err));
  }
}

async function client(env: CliEnv, verb: string, argv: readonly string[]): Promise<string> {
  const profile = envProfile();
  const result = await rpcCall(env, verb, { argv: [...argv], ...(profile ? { profile } : {}) });
  return isTable(result) && typeof result.out === "string" ? result.out : "";
}

export function configCmd(env: CliEnv, args: readonly string[]): Promise<string> {
  const sub = args[0];
  const argv = [...args];
  switch (sub) {
    case "get":
    case "export": break;
    case "set":
      if (args.length < 3) throw usage("set <key> <value>");
      break;
    case "import":
      if (args.length < 2) throw usage("import <team.toml> [--yes]");
    case "diff":
    case "validate": {
      const i = argv.findIndex((a, i) => i > 0 && a !== "--yes");
      if (i !== -1 && !isAbsolute(argv[i]!)) {
        const cwd = process.cwd();
        argv[i] = cwd + (cwd.endsWith(sep) ? "" : sep) + argv[i];
      }
      break;
    }
    default: throw usage(HELP);
  }
  return client(env, "config", argv);
}

export function rosterCmd(env: CliEnv, args: readonly string[]): Promise<string> {
  return client(env, "roster", args);
}

export function installConfig(checkWrite?: CheckConfigWrite): Install {
  return (registry, daemon) => {
    registry.register({ name: "config", help: HELP, run: configCmd });
    registry.register({ name: "roster", help: "list kinds with harness, model, use_for and avoid", run: rosterCmd });
    daemon?.registerVerb("config", configHandler(checkWrite));
    daemon?.registerVerb("roster", (ctx, req) => serve(() => execRoster(ctx.db, requestArgs(req).profile)));
  };
}

export const INSTALL: Install = installConfig();
