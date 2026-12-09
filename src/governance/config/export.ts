import { DatabaseSync } from "../../core/db/sqlite.js";
import { stringify, type TomlTable, type TomlValue } from "smol-toml";
import { migrate } from "../../core/db/index.js";
import { workspaceAsset } from "../init/assets.js";
import type { JsonValue } from "../../core/rpc/index.js";
import { DATETIME_FIELD, TomlDatetime } from "./datetime.js";
import { ACTIVE_PROFILE, entries, invalid, isTable, parseDocument, SETTING_SECTIONS } from "./parse.js";
import { baseRoster, onCostCap, purposes, putSetting, reviewers, seed, setting, storedHarnesses, storedProfiles, topology } from "./store.js";
import { ENGINE_DEFAULTS } from "./defaults.js";

export const ENGINE_DEFAULT = workspaceAsset("team.toml").toString("utf8");

function sub(t: TomlTable, key: string): TomlTable {
  return (t[key] ??= Object.create(null) as TomlTable) as TomlTable;
}

function bad(message: string): never {
  return invalid("export: " + message);
}

function tomlValue(value: JsonValue, key: string): TomlValue {
  if (value === null) return bad("setting '" + key + "' has no team.toml form: null");
  if (Array.isArray(value)) return value.map(v => tomlValue(v, key));
  if (typeof value === "object") return Object.fromEntries(entries(value).map(([k, v]) => [k, tomlValue(v, key)]));
  return value;
}

export function exportTable(db: DatabaseSync): TomlTable {
  const doc: TomlTable = Object.create(null);
  for (const [name, spec] of storedHarnesses(db)) {
    const s = spec ?? bad("harness '" + name + "' has no declaration");
    const t = sub(sub(doc, "harnesses"), name);
    t.herdr_kind = s.herdr_kind;
    t.args = s.args;
    if (s.efforts.length) t.efforts = s.efforts;
    if (s.stop_keys.length) t.stop_keys = s.stop_keys;
    if (s.error_shape !== null) t.error_shape = s.error_shape;
  }
  for (const k of baseRoster(db)) {
    const t = sub(sub(doc, "kinds"), k.name);
    t.harness = k.harness;
    t.model = k.model;
    for (const f of ["effort", "fallback", "use_for", "avoid"] as const) {
      if (k[f] !== null) t[f] = k[f];
    }
    t.can_review = k.can_review;
    t.spawn = k.spawn_approval ? "approve" : "auto";
    t.on_cost_cap = onCostCap(db, k.name);
  }
  for (const [p, k] of purposes(db)) sub(doc, "purposes")[p] = k;
  const rs = reviewers(db);
  if (rs.length) sub(doc, "strategy").default_reviewer = rs;
  for (const { from, to, edge } of topology(db)) {
    const t = sub(sub(doc, "roles"), from);
    if (edge === "spawn") ((t.can_spawn ??= []) as TomlValue[]).push(to);
    else if (edge === "report") {
      if (Object.hasOwn(t, "reports_to")) bad("role '" + from + "' has two report edges");
      t.reports_to = to;
    } else bad("edge '" + edge + "' (" + from + " -> " + to + ") has no team.toml form");
  }
  for (const { key } of db.prepare("SELECT key FROM setting ORDER BY key").all() as { key: string }[]) {
    const value = tomlValue(setting(db, key) ?? null, key);
    const [sec, role, field, ...more] = key.split(".");
    if (key === "schema_version" || key === ACTIVE_PROFILE) {
      if (key === ACTIVE_PROFILE && typeof value !== "string") bad("setting 'profile' is not a string");
      doc[key] = value;
    } else if (sec === "roles" && role !== undefined && field !== undefined && !more.length) {
      const t = sub(sub(doc, "roles"), role);
      if (Object.hasOwn(t, field)) bad(key + " is set twice (edge and setting)");
      t[field] = value;
    } else if (sec === "projects" && role !== undefined && field !== undefined && !more.length) {
      sub(sub(doc, "projects"), role)[field] = value;
    } else if (sec !== undefined && SETTING_SECTIONS.includes(sec) && role !== undefined) {
      sub(doc, sec)[key.slice(sec.length + 1)] = value;
    } else bad("setting '" + key + "' has no team.toml form");
  }
  for (const [name, overrides] of storedProfiles(db)) {
    const t = sub(sub(doc, "profiles"), name);
    for (const [kind, o] of overrides) {
      const row = sub(t, kind);
      for (const f of ["harness", "model", "effort"] as const) if (o[f] != null) row[f] = o[f];
    }
  }
  return doc;
}

export function exportToml(db: DatabaseSync): string {
  const doc = exportTable(db);
  if (Object.keys(doc).length === 0) return "";
  try {
    return stringify(doc);
  } catch (err) {
    return bad(String(err));
  }
}

function comparisonValue(v: unknown): unknown {
  return v instanceof TomlDatetime ? v.toJSON() : v;
}

function isDatetimeEncoding(v: Record<string, unknown>): boolean {
  return Object.keys(v).length === 1 && typeof v[DATETIME_FIELD] === "string";
}

function display(value: unknown): string {
  const v = comparisonValue(value);
  if (Array.isArray(v)) return "[" + v.map(display).join(", ") + "]";
  if (isTable(v)) return "{ " + entries(v).map(([k, x]) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)) + " = " + display(x)).join(", ") + " }";
  if (typeof v === "number" && !Number.isFinite(v)) return Number.isNaN(v) ? "nan" : v < 0 ? "-inf" : "inf";
  return JSON.stringify(v);
}

function flatten(t: Record<string, unknown>, prefix = "", out = new Map<string, string>()): Map<string, string> {
  for (const [k, raw] of entries(t)) {
    const key = prefix ? prefix + "." + k : k;
    const v = comparisonValue(raw);
    if (isTable(v) && !isDatetimeEncoding(v)) flatten(v, key, out);
    else out.set(key, display(v));
  }
  return out;
}

export type Change = [key: string, before: string, after: string];
const roleEdge = (k: string) => k.startsWith("roles.") && (k.endsWith(".can_spawn") || k.endsWith(".reports_to"));

export function changedKeys(before: TomlTable, after: TomlTable): Change[] {
  const a = flatten(after);
  const changed: Change[] = [];
  for (const [k, v] of [...flatten(before)].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (!roleEdge(k) && v !== a.get(k)) changed.push([k, v, a.get(k) ?? "(unset)"]);
  }
  return changed;
}

export function conflicts(db: DatabaseSync, file: string): Change[] {
  const want = flatten(parseDocument(file));
  const have = flatten(exportTable(db));
  const out: Change[] = [];
  for (const k of [...want.keys()].sort()) {
    const v = have.get(k);
    if (!roleEdge(k) && v !== undefined && v !== want.get(k)) out.push([k, v, want.get(k)!]);
  }
  return out;
}

export function diff(db: DatabaseSync, defaults = ENGINE_DEFAULT): string {
  const scratch = new DatabaseSync(":memory:");
  let want: Map<string, string>;
  try {
    migrate(scratch);
    seed(scratch, defaults);
    // A key the shipped template does not carry yet is still an engine default, so the no-argument
    // `quaqua config diff` names it. A file handed in by a caller is that caller's whole default set.
    if (defaults === ENGINE_DEFAULT) {
      for (const [key, value] of ENGINE_DEFAULTS) if (setting(scratch, key) === undefined) putSetting(scratch, key, value);
    }
    want = flatten(exportTable(scratch));
  } finally {
    scratch.close();
  }
  let have: Map<string, string>;
  try {
    have = flatten(exportTable(db));
  } catch (err) {
    return invalid("diff: the stored config cannot be exported: " + (err instanceof Error ? err.message : String(err)));
  }
  const lines: string[] = [];
  for (const k of [...new Set([...want.keys(), ...have.keys()])].sort()) {
    const s = have.get(k), d = want.get(k);
    if (s === undefined) lines.push("+ " + k + " = " + d);
    else if (d === undefined) lines.push("- " + k + " = " + s);
    else if (s !== d) lines.push("~ " + k + ": stored " + s + " -> default " + d);
  }
  return lines.join("\n") || "no differences";
}
