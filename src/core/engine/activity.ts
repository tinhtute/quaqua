type Field = "string" | "number" | "uint" | "boolean" | "strings";
type FieldValue<T> =
  T extends "string" ? string :
  T extends "number" | "uint" ? number :
  T extends "boolean" ? boolean :
  T extends "strings" ? string[] :
  T extends { optional: infer V } ? FieldValue<V> | null :
  T extends { default: infer V } ? FieldValue<V> :
  never;

type Shape = Field | { optional: Field } | Record<string, Field | { optional: Field } | { default: Field }> | null;
type ShapeValue<T> = T extends Field | { optional: Field } ? FieldValue<T> : { -readonly [K in keyof T]: FieldValue<T[K]> };
type Variants<T> = {
  [K in keyof T]: T[K] extends null ? K : { [P in K]: ShapeValue<T[K]> }
}[keyof T];
type Families<T> = { [K in keyof T]: { [P in K]: Variants<T[K]> } }[keyof T] | "Unknown";

const requestShapes = {
  Herdr: {
    Spawn: { name: "string", kind: "string", repo: "string", approve_kinds: { default: "strings" } },
    Cleanup: { name: "string", repo: "string" },
    Prompt: { name: "string", task: "string" },
    SendKeys: { name: "string", keys: "string" },
    Stop: { name: "string" },
    AgentWait: { name: "string", until: { default: "strings" }, timeout_ms: "uint" },
    Unknown: null,
  },
  Git: {
    WorktreeAdd: { path: "string", branch: "string", base: { optional: "string" } },
    WorktreeRemove: { path: "string" },
    BranchCreate: { name: "string", base: "string" },
    Commit: { message: "string" },
    Merge: { branch: "string" },
    CurrentSha: null,
    DiffHash: { path: "string" },
  },
  Grid: {
    Reconcile: { tab: { optional: "string" }, only: { optional: "string" } },
    Plan: { tab: { optional: "string" } },
  },
  ReportFile: {
    Read: { path: "string" },
    Write: { path: "string", content: "string" },
    CheckMtime: { path: "string" },
    Exists: { path: "string" },
  },
  Cost: {
    QuerySpend: { session_pattern: "string" },
    CheckBudget: { spend: "number", budget: "number" },
  },
  Session: { Mtime: { harness: "string", session_kind: "string", session_value: "string", cwd: "string" } },
} as const satisfies Record<string, Record<string, Shape>>;

const resultShapes = {
  Herdr: {
    Spawned: { name: "string" },
    Cleaned: { name: "string" },
    Prompted: { name: "string" },
    SpawnFailed: { name: "string", cause: "string" },
    PromptFailed: { name: "string", cause: "string" },
    KeysSent: { name: "string" },
    Stopped: { name: "string" },
    AgentOutput: { content: "string" },
    AgentWait: {
      name: "string", status: "string", seq: "uint", session_kind: "string",
      session_value: "string", harness: "string", cwd: "string",
      err: { default: "string" }, lead_waiting: { default: "boolean" }, hook_active: { default: "boolean" },
    },
    Unknown: null,
  },
  Git: {
    WorktreeAdded: { path: "string" },
    WorktreeRemoved: { path: "string" },
    BranchCreated: { name: "string" },
    Committed: { sha: "string" },
    Merged: { sha: "string" },
    Sha: "string",
    DiffHash: { hash: "string", stat: "string" },
  },
  Grid: { Reconciled: { changed: "boolean" }, PlanJson: "string" },
  ReportFile: { Content: "string", Written: null, MtimeMs: "uint", Exists: "boolean", ArmFailed: "string" },
  Cost: { Spend: "number", BudgetExceeded: "boolean" },
  Session: { Mtime: { optional: "uint" } },
} as const satisfies Record<string, Record<string, Shape>>;

type Requests = typeof requestShapes;
type Results = typeof resultShapes;
export type HerdrRequest = Variants<Requests["Herdr"]>;
export type HerdrResult = Variants<Results["Herdr"]>;
export type GitRequest = Variants<Requests["Git"]>;
export type GitResult = Variants<Results["Git"]>;
export type GridRequest = Variants<Requests["Grid"]>;
export type GridResult = Variants<Results["Grid"]>;
export type ReportFileRequest = Variants<Requests["ReportFile"]>;
export type ReportFileResult = Variants<Results["ReportFile"]>;
export type CostRequest = Variants<Requests["Cost"]>;
export type CostResult = Variants<Results["Cost"]>;
export type SessionRequest = Variants<Requests["Session"]>;
export type SessionResult = Variants<Results["Session"]>;
export type ActivityRequest = Families<Requests>;
export type ActivityResult = Families<Results>;

const errorPrefixes = {
  ExecutionFailed: "activity execution failed",
  NotFound: "activity resource not found",
  Timeout: "activity timed out",
  Cancelled: "activity cancelled",
};

export class ActivityError extends Error {
  override readonly name = "ActivityError";

  constructor(readonly kind: keyof typeof errorPrefixes, message: string) {
    super(errorPrefixes[kind] + ": " + message);
  }
}

export interface Activity {
  execute(request: ActivityRequest): ActivityResult | Promise<ActivityResult>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function firstTag(value: unknown): [string, unknown] | undefined {
  const obj = record(value);
  if (!obj) return undefined;
  const tag = Object.keys(obj).sort()[0];
  return tag === undefined ? undefined : [tag, obj[tag]];
}

function readField(type: Field, value: unknown): unknown {
  switch (type) {
    case "uint": return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    case "number": return typeof value === "number" && Number.isFinite(value) ? value : undefined;
    case "strings": return Array.isArray(value) && value.every(x => typeof x === "string") ? value : undefined;
    default: return typeof value === type ? value : undefined;
  }
}

function isOptionalShape(shape: Exclude<Shape, Field | null>): shape is { optional: Field } {
  return typeof shape.optional === "string";
}

function decodeVariant(value: unknown, shapes: Record<string, Shape>, permissive: boolean): unknown {
  if (typeof value === "string" && Object.hasOwn(shapes, value) && shapes[value] === null && !permissive) return value;
  const entry = firstTag(value);
  if (!entry || (!permissive && Object.keys(record(value)!).length !== 1)) return undefined;
  const [tag, payload] = entry;
  const shape = Object.hasOwn(shapes, tag) ? shapes[tag] : undefined;
  if (shape === undefined) return undefined;
  if (shape === null) return !permissive && payload === null ? tag : undefined;
  if (typeof shape === "string" || isOptionalShape(shape)) {
    const decoded = typeof shape === "string" ? readField(shape, payload)
      : payload === null ? null : readField(shape.optional, payload);
    return decoded === undefined ? undefined : { [tag]: decoded };
  }
  const object = record(payload);
  if (!object) return undefined;
  const fields: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(shape)) {
    const raw = Object.hasOwn(object, key) ? object[key] : undefined;
    let field: unknown;
    if (typeof spec === "string") field = readField(spec, raw);
    else if ("optional" in spec) field = raw == null ? null : readField(spec.optional, raw);
    else if (raw === undefined) {
      field = spec.default === "strings" ? [] : spec.default === "boolean" ? false : "";
    } else field = readField(spec.default, raw);
    if (field === undefined) return undefined;
    fields[key] = field;
  }
  return { [tag]: fields };
}

function decode<T extends Record<string, Record<string, Shape>>>(value: unknown, shapes: T): Families<T> {
  const entry = firstTag(value);
  if (!entry) return "Unknown";
  const [family, payload] = entry;
  const variants = Object.hasOwn(shapes, family) ? shapes[family] : undefined;
  if (!variants) return "Unknown";
  const decoded = decodeVariant(payload, variants, family === "Herdr");
  if (family === "Herdr") return { Herdr: decoded ?? "Unknown" } as Families<T>;
  return decoded === undefined ? "Unknown" : { [family]: decoded } as Families<T>;
}

export function decodeActivityRequest(value: unknown): ActivityRequest {
  return decode(value, requestShapes);
}

export function decodeActivityResult(value: unknown): ActivityResult {
  return decode(value, resultShapes);
}
