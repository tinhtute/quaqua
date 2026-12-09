import type { JsonValue } from "../../core/rpc/index.js";
import { parseLosslessDates } from "./datetime.js";

export const ROLES = ["cos", "supervisor", "lead", "peer"] as const;
export const COS_ROLE = "cos";
export const COS_KEYS = ["harness", "model", "effort"] as const;
export const ACTIVE_PROFILE = "profile";
export const SETTING_SECTIONS = ["limits", "timers", "strategy", "merge", "grid", "opencode_models", "projects", "notify", "ui", "daemon"];
const NOT_PORTED = "taskforce";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface HarnessSpec {
  herdr_kind: string;
  args: string[];
  efforts: string[];
  stop_keys: string[];
  error_shape: string | null;
}

export interface RawOverride {
  harness?: string | null;
  model?: string | null;
  effort?: string | null;
}

export interface RawKind {
  harness: string;
  model: string;
  effort?: string | null;
  fallback?: string | null;
  can_review: boolean;
  spawn?: string | null;
  on_cost_cap?: string | null;
  use_for?: string | null;
  avoid?: string | null;
}

export interface Edge {
  from: string;
  to: string;
  edge: string;
}

export type Profiles = Map<string, Map<string, RawOverride>>;

export interface Parsed {
  harnesses: Map<string, HarnessSpec | null>;
  kinds: Map<string, RawKind>;
  profiles: Profiles;
  purposes: Map<string, string>;
  reviewers: string[];
  edges: Edge[];
  settings: Map<string, JsonValue>;
}

export const KIND_FIELDS = ["harness", "model", "effort", "fallback", "can_review", "spawn", "on_cost_cap", "use_for", "avoid"];
export const NATIVE_HARNESSES = ["claude", "pi"];
export const isRole = (role: string): boolean => ROLES.some(r => r === role);
export const invalid = (message: string): never => { throw new ConfigError("invalid config: " + message); };
export const unknownHarness = (kind: string, harness: string): never => {
  throw new ConfigError("kind '" + kind + "': unknown harness '" + harness + "'");
};
export const unknownKind = (referrer: string, kind: string): never => {
  throw new ConfigError(referrer + ": unknown kind '" + kind + "'");
};
export const unknownRole = (path: string, role: string): never => {
  throw new ConfigError(path + ": unknown role '" + role + "'");
};
export const badType = (path: string, expected: string): never => {
  throw new ConfigError(path + ": expected " + expected);
};
const unknownKey = (path: string): never => { throw new ConfigError("unknown key '" + path + "'"); };

export function isTable(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object") return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === null || proto === Object.prototype;
}

export function table(v: unknown, path: string): Record<string, unknown> {
  if (!isTable(v)) return badType(path, "table");
  return v;
}

export function string(v: unknown, path: string): string {
  return typeof v === "string" ? v : badType(path, "string");
}

function strings(v: unknown, path: string): string[] {
  if (!Array.isArray(v)) return badType(path, "array");
  return v.map(item => typeof item === "string" ? item : badType(path, "string entries"));
}

export function roleList(path: string, value: unknown): string[] {
  return strings(value, path).filter(r => {
    if (r === NOT_PORTED) return false;
    if (!isRole(r)) unknownRole(path, r);
    return true;
  });
}

export function entries<T>(obj: Record<string, T>): [string, T][] {
  return Object.keys(obj).sort().map(key => [key, obj[key]!]);
}

function fields(value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> {
  const row = table(value, path);
  for (const k of Object.keys(row)) if (!allowed.includes(k)) unknownKey(path + "." + k);
  return row;
}

export function parseOverride(value: unknown, path: string): RawOverride {
  const row = fields(value, path, COS_KEYS);
  return Object.fromEntries(entries(row).map(([k, v]) => [k, v === null ? null : string(v, path + "." + k)]));
}

function parseKind(value: unknown, path: string): RawKind {
  const row = fields(value, path, KIND_FIELDS);
  const out: RawKind = { harness: string(row.harness, path + ".harness"), model: string(row.model, path + ".model"), can_review: false };
  if (row.can_review !== undefined) {
    if (typeof row.can_review !== "boolean") return badType(path + ".can_review", "boolean");
    out.can_review = row.can_review;
  }
  for (const k of ["effort", "fallback", "spawn", "on_cost_cap", "use_for", "avoid"] as const) {
    if (row[k] !== undefined) out[k] = string(row[k], path + "." + k);
  }
  return out;
}

export function parseSpec(value: unknown, path: string): HarnessSpec {
  const row = fields(value, path, ["herdr_kind", "args", "efforts", "stop_keys", "error_shape"]);
  return {
    herdr_kind: string(row.herdr_kind, path + ".herdr_kind"),
    args: strings(row.args, path + ".args"),
    efforts: strings(row.efforts === undefined ? [] : row.efforts, path + ".efforts"),
    stop_keys: strings(row.stop_keys === undefined ? [] : row.stop_keys, path + ".stop_keys"),
    error_shape: row.error_shape == null ? null : string(row.error_shape, path + ".error_shape"),
  };
}

function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

/** Settings the engine reads as worker caps: an integer, never negative, at least `capMin`. */
export const CAP_KEYS: readonly string[] = [
  "limits.max_workers_per_project", "limits.max_workers_ceiling", "limits.max_workers_per_orchestrator",
  "roles.lead.max_peers",
];

export function isCapKey(key: string): boolean {
  return CAP_KEYS.includes(key) || (key.startsWith("projects.") &&
    (key.endsWith(".max_workers") || key.endsWith(".max_workers_per_orchestrator")));
}

/** 0 is a legal answer for the two caps that hold one orchestrator's spawns (a freeze), not for a project. */
export function capMin(key: string): number {
  return key === "limits.max_workers_per_orchestrator" || key === "roles.lead.max_peers" ? 0 : 1;
}

export function capProblem(key: string, value: unknown, min = capMin(key)): string | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    return key + ": expected an integer >= " + min + " (got " + JSON.stringify(value) + ")";
  }
  return null;
}

/**
 * A project row may nest one table (`[projects.mina]`), so `projects.mina.max_workers` is the key a
 * `quaqua config set` writes and a spawn reads; every other setting entry is a leaf.
 */
function flattenSetting(value: unknown, key: string, out: Map<string, JsonValue>): void {
  if (!isTable(value)) {
    out.set(key, json(value));
    return;
  }
  for (const [k, v] of entries(value)) flattenSetting(v, key + "." + k, out);
}

export function parseDocument(text: string): Record<string, unknown> {
  try {
    return parseLosslessDates(text);
  } catch (err) {
    throw new ConfigError("team.toml: " + (err instanceof Error ? err.message : String(err)));
  }
}

export function parse(text: string): Parsed {
  const doc = parseDocument(text);
  const known = ["schema_version", "harnesses", "kinds", "purposes", "roles", "profile", "profiles", NOT_PORTED, ...SETTING_SECTIONS];
  for (const [key] of entries(doc)) if (!known.includes(key)) unknownKey(key);
  const section = (key: string) => doc[key] === undefined ? {} : table(doc[key], key);
  const p: Parsed = {
    harnesses: new Map(entries(section("harnesses")).map(([n, v]) => [n, parseSpec(v, "harnesses." + n)])),
    kinds: new Map(entries(section("kinds")).map(([n, v]) => [n, parseKind(v, "kinds." + n)])),
    profiles: new Map(entries(section("profiles")).map(([n, v]) => [
      n, new Map(entries(table(v, "profiles." + n)).map(([k, o]) => [k, parseOverride(o, "profiles." + n + "." + k)])),
    ])),
    purposes: new Map(entries(section("purposes")).map(([n, v]) => [n, string(v, "purposes." + n)])),
    reviewers: [],
    edges: [],
    settings: new Map(),
  };
  if (doc.schema_version !== undefined) p.settings.set("schema_version", json(doc.schema_version));
  if (doc.profile !== undefined) p.settings.set(ACTIVE_PROFILE, string(doc.profile, ACTIVE_PROFILE));
  for (const sec of SETTING_SECTIONS) {
    for (const [k, v] of entries(section(sec))) {
      const key = sec + "." + k;
      if (key === "strategy.default_reviewer") p.reviewers = strings(v, key);
      else if (sec === "projects" && isTable(v)) flattenSetting(v, key, p.settings);
      else p.settings.set(key, json(v));
    }
  }
  for (const [role, value] of entries(section("roles"))) {
    if (!isRole(role)) unknownRole("roles", role);
    const prefix = "roles." + role;
    const row = fields(value, prefix, ["can_spawn", "can_prompt", "reports_to", "max_peers", ...(role === COS_ROLE ? COS_KEYS : [])]);
    if (role === COS_ROLE) {
      for (const k of COS_KEYS) if (row[k] !== undefined) p.settings.set(prefix + "." + k, string(row[k], prefix + "." + k));
    }
    if (row.can_spawn !== undefined) {
      for (const to of new Set(roleList(prefix + ".can_spawn", row.can_spawn))) p.edges.push({ from: role, to, edge: "spawn" });
    }
    if (row.can_prompt !== undefined) p.settings.set(prefix + ".can_prompt", roleList(prefix + ".can_prompt", row.can_prompt));
    if (row.reports_to !== undefined) {
      const key = prefix + ".reports_to";
      const to = string(row.reports_to, key);
      if (isRole(to)) p.edges.push({ from: role, to, edge: "report" });
      else if (to === "owner") p.settings.set(key, to);
      else unknownRole(key, to);
    }
    if (row.max_peers !== undefined) p.settings.set(prefix + ".max_peers", json(row.max_peers));
  }
  return p;
}

function checkHarness(name: string, spec: HarnessSpec): void {
  const bad = (m: string): never => invalid("harnesses." + name + ": " + m);
  if (!name.trim() || name !== name.toLowerCase()) bad("name must be lowercase");
  if (name === "omp") unknownHarness("harnesses." + name, name);
  if (NATIVE_HARNESSES.includes(name)) bad("a native harness cannot be redeclared");
  if (!spec.herdr_kind.trim()) bad("empty herdr_kind");
  for (const arg of spec.args) {
    let rest = arg;
    for (let open = rest.indexOf("{"); open !== -1; open = rest.indexOf("{")) {
      const close = rest.indexOf("}", open + 1);
      if (close === -1) bad("unclosed '{' in arg '" + arg + "'");
      const token = rest.slice(open + 1, close);
      if (token === "prompt" || token === "rules_file") bad("placeholder {" + token + "} is not wired yet");
      if (token !== "model" && token !== "effort") bad("unknown placeholder {" + token + "} in arg '" + arg + "'");
      rest = rest.slice(close + 1);
    }
  }
  if (!spec.args.some(arg => arg.includes("{model}"))) bad("args must contain {model}");
  if (spec.stop_keys.some(k => k.includes("ctrl+c"))) bad("stop_keys must never send ctrl+c");
  if (spec.error_shape !== null && !["claude", "pi", "agy", "opencode"].includes(spec.error_shape)) bad("unknown error_shape '" + spec.error_shape + "'");
}

export function validate(p: Parsed): void {
  const checkTarget = (ref: string, harness: string, effort: string | null | undefined) => {
    if (!NATIVE_HARNESSES.includes(harness) && !p.harnesses.has(harness)) unknownHarness(ref, harness);
    const efforts = p.harnesses.get(harness)?.efforts;
    if (effort != null && efforts?.length && !efforts.includes(effort)) {
      invalid(ref + ": effort '" + effort + "' is not one of harnesses." + harness + ".efforts " + JSON.stringify(efforts));
    }
  };
  for (const [n, spec] of p.harnesses) if (spec !== null) checkHarness(n, spec);
  for (const [n, k] of p.kinds) {
    const ref = "kind '" + n + "'";
    checkTarget(n, k.harness, k.effort);
    if (!k.model.trim()) invalid(ref + ": empty model");
    if (k.spawn != null && !["auto", "approve"].includes(k.spawn)) invalid(ref + ": spawn '" + k.spawn + "'");
    if (k.on_cost_cap != null && !["warn", "kill"].includes(k.on_cost_cap)) invalid(ref + ": on_cost_cap '" + k.on_cost_cap + "'");
    if (k.fallback != null && !p.kinds.has(k.fallback)) unknownKind("kinds." + n + ".fallback", k.fallback);
  }
  const cos = (k: string) => {
    const value = p.settings.get("roles.cos." + k);
    return typeof value === "string" ? value : undefined;
  };
  for (const k of COS_KEYS) if (cos(k)?.trim() === "") invalid("roles.cos." + k + ": empty value");
  const h = cos("harness");
  if (h !== undefined) checkTarget("roles.cos.harness", h, cos("effort"));
  for (const [n, overrides] of p.profiles) {
    if (["", "none", "null"].includes(n)) invalid("profile name '" + n + "' is reserved (config set profile none clears the switch)");
    for (const [k, o] of overrides) {
      const at = "profiles." + n + "." + k;
      const base = p.kinds.get(k) ?? unknownKind(at, k);
      checkTarget(at, o.harness ?? base.harness, o.effort ?? base.effort);
      if (o.model?.trim() === "") invalid(at + ": empty model");
    }
  }
  if (p.settings.has(ACTIVE_PROFILE)) {
    const n = p.settings.get(ACTIVE_PROFILE);
    if (typeof n !== "string" || !p.profiles.has(n)) invalid("unknown profile '" + (typeof n === "string" ? n : "") + "'");
  }
  for (const [n, k] of p.purposes) if (!p.kinds.has(k)) unknownKind("purposes." + n, k);
  for (const k of p.reviewers) if (!p.kinds.has(k)) unknownKind("strategy.default_reviewer", k);
  for (const [key, value] of p.settings) {
    if (!isCapKey(key)) continue;
    const problem = capProblem(key, value);
    if (problem !== null) invalid(problem);
  }
}
