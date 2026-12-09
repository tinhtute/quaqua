import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "../../core/db/sqlite.js";
import { DB_FILE } from "../../core/db/path.js";
import type { JsonValue } from "../../core/rpc/index.js";
import {
  ACTIVE_PROFILE, COS_KEYS, ConfigError, invalid, NATIVE_HARNESSES, parse, parseSpec,
  unknownHarness, validate, type Edge, type HarnessSpec, type Parsed, type Profiles, type RawKind,
} from "./parse.js";
import { engineDefault } from "./defaults.js";

export enum Seeded {
  Fresh = "Fresh",
  AlreadySeeded = "AlreadySeeded",
}

export type Driver = "native" | "generic";

export interface Kind {
  name: string;
  harness: string;
  model: string;
  effort: string | null;
  fallback: string | null;
  can_review: boolean;
  spawn_approval: boolean;
  use_for: string | null;
  avoid: string | null;
}

export interface Harness {
  name: string;
  driver: Driver;
  spec: HarnessSpec | null;
}

export interface SpawnTarget {
  kind: string;
  harness: Harness;
  model: string;
  effort: string | null;
  fallback: string | null;
}

export interface CosLaunch {
  harness: string;
  model: string;
  effort: string;
  herdr_kind: string;
  argv: string[];
  agentArgs(): string[];
}

export function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function writeHarnesses(db: DatabaseSync, declared: Iterable<[string, HarnessSpec | null]>): void {
  const native = db.prepare("INSERT OR IGNORE INTO harness (name, driver) VALUES (?, 'native')");
  for (const name of NATIVE_HARNESSES) native.run(name);
  const generic = db.prepare(
    "INSERT INTO harness (name, driver, args_template, herdr_agent_kind) VALUES (?, 'generic', ?, ?) " +
    "ON CONFLICT(name) DO UPDATE SET driver = 'generic', args_template = excluded.args_template, herdr_agent_kind = excluded.herdr_agent_kind",
  );
  for (const [name, spec] of declared) {
    if (spec === null) continue;
    const { herdr_kind, ...stored } = spec;
    generic.run(name, JSON.stringify(stored), herdr_kind);
  }
}

export function writeProfiles(db: DatabaseSync, profiles: Profiles): void {
  const name = db.prepare("INSERT OR IGNORE INTO profile (name) VALUES (?)");
  const override = db.prepare(
    "INSERT INTO profile_kind (profile, kind, harness, model, effort) VALUES (?, ?, ?, ?, ?) " +
    "ON CONFLICT(profile, kind) DO UPDATE SET harness = excluded.harness, model = excluded.model, effort = excluded.effort",
  );
  for (const [p, kinds] of profiles) {
    name.run(p);
    for (const [k, o] of kinds) override.run(p, k, o.harness ?? null, o.model ?? null, o.effort ?? null);
  }
}

export function writeKind(db: DatabaseSync, name: string, k: RawKind, upsert = true): void {
  const conflict = " ON CONFLICT(name) DO UPDATE SET harness = excluded.harness, model = excluded.model, " +
    "effort = excluded.effort, can_review = excluded.can_review, spawn = excluded.spawn, on_cost_cap = excluded.on_cost_cap, " +
    "use_for = excluded.use_for, avoid = excluded.avoid";
  db.prepare(
    "INSERT INTO kind (name, harness, model, effort, can_review, spawn, on_cost_cap, use_for, avoid) " +
    "VALUES (?, ?, ?, ?, ?, COALESCE(?, 'auto'), COALESCE(?, 'warn'), ?, ?)" + (upsert ? conflict : ""),
  ).run(name, k.harness, k.model, k.effort ?? null, Number(k.can_review), k.spawn ?? null, k.on_cost_cap ?? null, k.use_for ?? null, k.avoid ?? null);
}

export function writeFallback(db: DatabaseSync, name: string, fallback: string | null | undefined): void {
  db.prepare("UPDATE kind SET fallback = ? WHERE name = ?").run(fallback ?? null, name);
}

export function writePurpose(db: DatabaseSync, name: string, kind: string, upsert = true): void {
  db.prepare("INSERT INTO purpose (name, kind) VALUES (?, ?)" + (upsert ? " ON CONFLICT(name) DO UPDATE SET kind = excluded.kind" : "")).run(name, kind);
}

export function writeReviewers(db: DatabaseSync, reviewers: string[], replace = true): void {
  if (replace) db.exec("DELETE FROM kind_reviewer");
  const insert = db.prepare("INSERT INTO kind_reviewer (position, kind) VALUES (?, ?)");
  reviewers.forEach((kind, i) => insert.run(i, kind));
}

export function writeEdge(db: DatabaseSync, { from, to, edge }: Edge, ignore = false): void {
  db.prepare("INSERT " + (ignore ? "OR IGNORE " : "") + "INTO topology_edge (from_role, to_role, edge) VALUES (?, ?, ?)").run(from, to, edge);
}

export function putSetting(db: DatabaseSync, key: string, value: JsonValue, upsert = true): void {
  db.prepare("INSERT INTO setting (key, value_json) VALUES (?, ?)" + (upsert ? " ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json" : "")).run(key, JSON.stringify(value));
}

export function init(db: DatabaseSync, teamToml: string): Seeded {
  return seed(db, readFileSync(teamToml, "utf8"));
}

export function seed(db: DatabaseSync, text: string): Seeded {
  return transaction(db, () => {
    if (db.prepare("SELECT 1 FROM kind LIMIT 1").get()) return Seeded.AlreadySeeded;
    const p = parse(text);
    validate(p);
    writeHarnesses(db, p.harnesses);
    for (const [name, k] of p.kinds) writeKind(db, name, k, false);
    for (const [name, k] of p.kinds) if (k.fallback != null) writeFallback(db, name, k.fallback);
    writeProfiles(db, p.profiles);
    for (const [name, k] of p.purposes) writePurpose(db, name, k, false);
    writeReviewers(db, p.reviewers, false);
    for (const edge of p.edges) writeEdge(db, edge);
    for (const [key, value] of p.settings) putSetting(db, key, value, false);
    return Seeded.Fresh;
  });
}

export function storedProfiles(db: DatabaseSync): Profiles {
  const out: Profiles = new Map();
  for (const { name } of db.prepare("SELECT name FROM profile ORDER BY name").all() as { name: string }[]) out.set(name, new Map());
  type Row = { profile: string; kind: string; harness: string | null; model: string | null; effort: string | null };
  for (const { profile, kind, ...o } of db.prepare("SELECT profile, kind, harness, model, effort FROM profile_kind ORDER BY profile, kind").all() as Row[]) out.get(profile)!.set(kind, o);
  return out;
}

export function storedHarnesses(db: DatabaseSync): Map<string, HarnessSpec | null> {
  return new Map((db.prepare("SELECT name FROM harness WHERE driver = 'generic' ORDER BY name").all() as { name: string }[])
    .map(({ name }) => [name, harness(db, name)?.spec ?? null]));
}

type KindRow = Omit<Kind, "can_review" | "spawn_approval"> & { can_review: number; spawn: string };
const KIND_COLS = "name, harness, model, effort, fallback, can_review, spawn, use_for, avoid";

function rowKind({ can_review, spawn, ...row }: KindRow): Kind {
  return { ...row, can_review: can_review === 1, spawn_approval: spawn === "approve" };
}

export function baseRoster(db: DatabaseSync): Kind[] {
  return (db.prepare("SELECT " + KIND_COLS + " FROM kind ORDER BY name").all() as KindRow[]).map(rowKind);
}

export function baseKind(db: DatabaseSync, name: string): Kind | null {
  const row = db.prepare("SELECT " + KIND_COLS + " FROM kind WHERE name = ?").get(name) as KindRow | undefined;
  return row ? rowKind(row) : null;
}

export function harness(db: DatabaseSync, name: string): Harness | null {
  type Row = { name: string; driver: string; args_template: string | null; herdr_agent_kind: string | null };
  const row = db.prepare("SELECT name, driver, args_template, herdr_agent_kind FROM harness WHERE name = ?").get(name) as Row | undefined;
  if (!row) return null;
  const { driver, args_template, herdr_agent_kind } = row;
  if (driver !== "native" && driver !== "generic") return invalid("harness driver '" + driver + "'");
  let spec: HarnessSpec | null = null;
  if (args_template !== null && herdr_agent_kind !== null) {
    try {
      const { args, efforts, stop_keys, error_shape } = JSON.parse(args_template);
      spec = parseSpec({ args, efforts, stop_keys, error_shape, herdr_kind: herdr_agent_kind }, "harness '" + name + "'");
    } catch (err) {
      invalid("harness '" + name + "': " + String(err));
    }
  }
  return { name, driver, spec };
}

export function setting(db: DatabaseSync, key: string): JsonValue | undefined {
  const row = db.prepare("SELECT value_json FROM setting WHERE key = ?").get(key) as { value_json: string } | undefined;
  if (!row) return undefined;
  try {
    return JSON.parse(row.value_json) as JsonValue;
  } catch (err) {
    return invalid(err instanceof Error ? err.message : String(err));
  }
}

/** The stored value, or the engine default when the database has no row for it. */
export function settingOrDefault(db: DatabaseSync, key: string): JsonValue | undefined {
  const value = setting(db, key);
  return value === undefined ? engineDefault(key) : value;
}

function stringSetting(db: DatabaseSync, key: string): string | null {
  const value = setting(db, key);
  return typeof value === "string" ? value : null;
}

function optionalStringSetting(db: DatabaseSync, key: string): string | null {
  try {
    return stringSetting(db, key);
  } catch {
    return null;
  }
}

export function envProfile(): string | null {
  return process.env.QUAQUA_PROFILE?.trim() || null;
}

export function activeProfile(db: DatabaseSync): string | null {
  return envProfile() ?? stringSetting(db, ACTIVE_PROFILE);
}

function overridesFor(db: DatabaseSync, name: string | null) {
  if (name === null) return new Map<string, never>();
  return storedProfiles(db).get(name) ?? invalid("unknown profile '" + name + "'");
}

function applyOverride(k: Kind, o?: { harness?: string | null; model?: string | null; effort?: string | null }): Kind {
  return o ? { ...k, harness: o.harness ?? k.harness, model: o.model ?? k.model, effort: o.effort ?? k.effort } : k;
}

export function rosterAs(db: DatabaseSync, requested: string | null = null): Kind[] {
  const overrides = overridesFor(db, requested ?? stringSetting(db, ACTIVE_PROFILE));
  return baseRoster(db).map(k => applyOverride(k, overrides.get(k.name)));
}

export function roster(db: DatabaseSync): Kind[] {
  return rosterAs(db, activeProfile(db));
}

export function kind(db: DatabaseSync, name: string): Kind | null {
  const base = baseKind(db, name);
  return base && applyOverride(base, overridesFor(db, activeProfile(db)).get(name));
}

export function resolveSpawn(db: DatabaseSync, name: string): SpawnTarget {
  const k = kind(db, name);
  if (!k) throw new ConfigError("no such kind '" + name + "'");
  const h = harness(db, k.harness) ?? unknownHarness(name, k.harness);
  return { kind: name, harness: h, model: k.model, effort: k.effort, fallback: k.fallback };
}

export function cosLaunch(db: DatabaseSync): CosLaunch {
  const value = (key: string) => stringSetting(db, "roles.cos." + key)?.trim() || "";
  const values = COS_KEYS.map(value);
  const missing = COS_KEYS.filter((_, i) => !values[i]);
  if (missing.length) invalid(
    "the CoS launch is not configured: missing " + missing.map(k => "roles.cos." + k).join(", ") +
    ".\nrun each of these from a herdr pane (outside one the Principal reads the config only):\n" +
    missing.map(k => "  quaqua config set roles.cos." + k + " <" + k + ">").join("\n"),
  );
  const [name, model, effort] = values as [string, string, string];
  const h = NATIVE_HARNESSES.includes(name) ? null : harness(db, name);
  let argv: string[];
  switch (name) {
    case "claude":
      argv = [name, "--model", model.startsWith("claude-") ? model : "claude-" + model.replaceAll(".", "-"), "--effort", effort];
      break;
    case "pi":
      argv = [name, "--model", model, "--thinking", effort, "-e", ".qq/pi-gate.ts"];
      break;
    default:
      if (h?.driver !== "generic") return unknownHarness("roles.cos.harness", name);
      argv = [h.spec?.herdr_kind ?? name, ...(h.spec?.args.map(a => a.replaceAll("{effort}", () => effort).replaceAll("{model}", () => model)) ?? [])];
  }
  return { harness: name, model, effort, herdr_kind: argv[0]!, argv, agentArgs: () => argv.slice(1) };
}

export function purposeKind(db: DatabaseSync, purpose: string): string | null {
  const row = db.prepare("SELECT kind FROM purpose WHERE name = ?").get(purpose) as { kind: string } | undefined;
  return row?.kind ?? null;
}

export function purposes(db: DatabaseSync): Map<string, string> {
  return new Map((db.prepare("SELECT name, kind FROM purpose ORDER BY name").all() as { name: string; kind: string }[]).map(({ name, kind }) => [name, kind]));
}

export function reviewers(db: DatabaseSync): string[] {
  return (db.prepare("SELECT kind FROM kind_reviewer ORDER BY position").all() as { kind: string }[]).map(row => row.kind);
}

export function topology(db: DatabaseSync): Edge[] {
  return db.prepare("SELECT from_role AS 'from', to_role AS 'to', edge FROM topology_edge ORDER BY from_role, to_role, edge").all() as unknown as Edge[];
}

export function onCostCap(db: DatabaseSync, name: string): string {
  return (db.prepare("SELECT on_cost_cap FROM kind WHERE name = ?").get(name) as { on_cost_cap: string }).on_cost_cap;
}

export function standIn(k: Kind): RawKind {
  return { harness: k.harness, model: k.model, effort: k.effort, can_review: k.can_review, use_for: k.use_for, avoid: k.avoid };
}

export function storedParsed(db: DatabaseSync): Parsed {
  const settings = new Map<string, JsonValue>();
  for (const key of [ACTIVE_PROFILE, ...COS_KEYS.map(k => "roles.cos." + k)]) {
    const value = setting(db, key);
    if (value !== undefined) settings.set(key, value);
  }
  return {
    harnesses: storedHarnesses(db),
    kinds: new Map(baseRoster(db).map(k => [k.name, { ...standIn(k), fallback: k.fallback }])),
    profiles: storedProfiles(db),
    purposes: purposes(db),
    reviewers: reviewers(db),
    edges: [],
    settings,
  };
}

export const COS_LABEL = "🍑 CoS";

export function cosLabel(db: DatabaseSync): string {
  return optionalStringSetting(db, "ui.cos_label")?.trim() || COS_LABEL;
}

function readOnly<T>(runsDir: string, fallback: T, read: (db: DatabaseSync) => T): T {
  try {
    const db = new DatabaseSync(join(runsDir, DB_FILE), { readOnly: true });
    try {
      return read(db);
    } finally {
      db.close();
    }
  } catch {
    return fallback;
  }
}

export function cosLabelIn(runsDir: string): string {
  return readOnly(runsDir, COS_LABEL, cosLabel);
}

export interface LaunchdConfig {
  label: string | null;
  dir: string | null;
}

export function launchdConfig(db: DatabaseSync): LaunchdConfig {
  return { label: optionalStringSetting(db, "daemon.launchd_label"), dir: optionalStringSetting(db, "daemon.launchd_dir") };
}

export function launchdConfigIn(runsDir: string): LaunchdConfig {
  return readOnly<LaunchdConfig>(runsDir, { label: null, dir: null }, launchdConfig);
}

export const DAEMON_START_SEC = 90;

function numberSetting(db: DatabaseSync, key: string): number | undefined {
  try {
    const value = setting(db, key);
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const DURATION_LIMIT = 2 ** 64;
export function daemonStartSec(db: DatabaseSync): number {
  const value = numberSetting(db, "notify.daemon_start_sec") ?? 0;
  return value > 0 && value < DURATION_LIMIT ? value : DAEMON_START_SEC;
}

export function stallSec(db: DatabaseSync): number {
  const raw = process.env.QQ_STALL_SEC;
  const env = raw && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) ? Number(raw) : NaN;
  const value = Number.isFinite(env) && env >= 0 ? env : numberSetting(db, "notify.stall_sec") ?? -1;
  return value >= 0 && value < DURATION_LIMIT ? value : 600;
}
