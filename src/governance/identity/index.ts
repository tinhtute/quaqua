import fs from "node:fs";
import path from "node:path";
import { CliError, type CliEnv, type Install, type Registry } from "../../cli/index.js";
import type { DaemonHost, PeerResolver } from "../../core/contracts/index.js";
import { openDb } from "../../core/db/index.js";
import { DB_FILE } from "../../core/db/path.js";
import { CliHerdr, type HerdrClient, type Reply } from "../../orchestration/herdr/index.js";
import type { JsonValue } from "../../core/rpc/index.js";
import { COS_IDENTITY_FILE, HerdrPeers, loadCosIdentity } from "./peer.js";

export * from "./peer.js";
/** The `--source` herdr records the tokens under. */
export const TOKEN_SOURCE = "herdr-quaqua";
/** Default CoS display-agent label when `ui.cos_label` is unset. */
export const DEFAULT_COS_LABEL = "🍑 CoS";

/** The two herdr pane calls identity needs. */
export interface PaneOps {
  /** `herdr pane get PANE`, parsed: `{"result":{"pane":{"tokens":{..},"agent_session":..}}}`. */
  paneGet(pane: string): Promise<JsonValue>;
  /** `herdr pane report-metadata PANE --source SOURCE --token K=V ... [--display-agent TEXT]`. */
  paneReportMetadata(
    pane: string,
    source: string,
    tokens: readonly (readonly [string, string])[],
    display?: string,
  ): Promise<void>;
}

/** `pane get` reply: its JSON is read, so a blank body is an error. */
export function paneGetReply(reply: Reply): JsonValue {
  if (reply.ok && reply.body.trim().length === 0) {
    throw new Error("herdr pane get: empty reply");
  }
  return replyJson(reply);
}

/** `pane report-metadata` reply: herdr prints nothing, so a blank ok body is accepted. */
export function reportMetadataReply(reply: Reply): void {
  if (reply.ok && reply.body.trim().length === 0) {
    return;
  }
  replyJson(reply);
}

export function replyJson(reply: Reply): JsonValue {
  if (!reply.ok) {
    throw new Error(reply.errorCode() ?? reply.body);
  }
  return JSON.parse(reply.body) as JsonValue;
}

export class HerdrPaneOps implements PaneOps {
  private readonly herdr: HerdrClient;

  constructor(herdr: HerdrClient) {
    this.herdr = herdr;
  }

  async paneGet(pane: string): Promise<JsonValue> {
    const reply = await this.herdr.paneGet(pane);
    return paneGetReply(reply);
  }

  async paneReportMetadata(
    pane: string,
    source: string,
    tokens: readonly (readonly [string, string])[],
    display?: string,
  ): Promise<void> {
    const reply = await this.herdr.paneReportMetadata(pane, source, tokens, display);
    reportMetadataReply(reply);
  }
}

export type Retag =
  | { kind: "skipped"; role: string }
  | { kind: "unchanged" }
  | { kind: "tagged" };

/** Farm id of a workspace root: its last component, lowercased, reduced to `[a-z0-9_-]`. */
export function farmOf(root: string): string {
  let resolved = root;
  try {
    resolved = fs.realpathSync(root);
  } catch {
    // keep as-is when path does not exist yet
  }
  const base = path.basename(resolved).toLowerCase();
  if (!base || base === path.sep) return "";
  let out = "";
  for (const ch of base) {
    if (/^[a-z0-9_-]$/.test(ch)) {
      out += ch;
    } else {
      out += "-";
    }
  }
  return out;
}

function getPaneObj(val: JsonValue): Record<string, unknown> | null {
  if (!val || typeof val !== "object" || Array.isArray(val)) return null;
  const result = (val as Record<string, unknown>).result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const pane = (result as Record<string, unknown>).pane;
  if (!pane || typeof pane !== "object" || Array.isArray(pane)) return null;
  return pane as Record<string, unknown>;
}

function token(val: JsonValue, key: string): string | null {
  const pane = getPaneObj(val);
  const tokens = pane?.tokens;
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return null;
  const v = (tokens as Record<string, unknown>)[key];
  return typeof v === "string" ? v : null;
}

function displayAgent(val: JsonValue): string | null {
  const pane = getPaneObj(val);
  const v = pane?.display_agent;
  return typeof v === "string" ? v : null;
}

function agentSession(val: JsonValue): string | null {
  const pane = getPaneObj(val);
  const s = pane?.agent_session;
  if (typeof s === "string" && s.length > 0) return s;
  if (s && typeof s === "object" && !Array.isArray(s)) {
    const inner = (s as Record<string, unknown>).value;
    if (typeof inner === "string" && inner.length > 0) return inner;
  }
  return null;
}

/**
 * Tags `pane` as the CoS pane of `farm` and labels it `label`.
 * A pane carrying a role other than `cos` is never touched; one already complete is not rewritten.
 */
export async function retagCos(
  panes: PaneOps,
  pane: string,
  farm: string,
  label: string,
): Promise<Retag> {
  if (pane.length === 0) {
    throw new Error("pane is empty");
  }
  const got = await panes.paneGet(pane);
  const role = token(got, "grid_role");
  if (role !== null && role !== "cos") {
    return { kind: "skipped", role };
  }
  if (
    role === "cos" &&
    token(got, "grid_owner") === "cos" &&
    token(got, "grid_farm") === farm &&
    displayAgent(got) === label
  ) {
    return { kind: "unchanged" };
  }
  await panes.paneReportMetadata(
    pane,
    TOKEN_SOURCE,
    [
      ["grid_role", "cos"],
      ["grid_owner", "cos"],
      ["grid_farm", farm],
    ],
    label,
  );
  return { kind: "tagged" };
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isWorkerWorktree(p: string): boolean {
  const parts = path.normalize(p).split(path.sep);
  return parts.includes(".wt") || isFile(path.join(p, ".git"));
}

/**
 * Eligible CoS workspace: never a worker worktree, and `cwd` is the workspace itself
 * (marked by `projects/INDEX.md`) or a CoS directory with its own `identity.md` / `projects/INDEX.md`.
 */
export function isEligibleWorkspace(cwd: string, wsRoot: string): boolean {
  if (isWorkerWorktree(cwd) || isWorkerWorktree(wsRoot)) {
    return false;
  }
  let same: boolean;
  try {
    same = fs.realpathSync(cwd) === fs.realpathSync(wsRoot);
  } catch {
    same = path.resolve(cwd) === path.resolve(wsRoot);
  }
  if (same && isFile(path.join(wsRoot, "projects", "INDEX.md"))) {
    return true;
  }
  return (
    isFile(path.join(cwd, "identity.md")) ||
    isFile(path.join(cwd, ".cos", "identity.md")) ||
    isFile(path.join(cwd, "projects", "INDEX.md")) ||
    isFile(path.join(cwd, ".cos", "projects", "INDEX.md"))
  );
}

/** The pane this process runs in: `$HERDR_PANE`, then `$HERDR_PANE_ID`. */
export function paneFromEnv(): string | null {
  for (const key of ["HERDR_PANE", "HERDR_PANE_ID"]) {
    const v = process.env[key]?.trim();
    if (v && v.length > 0) return v;
  }
  return null;
}

export function cliPanes(): PaneOps {
  return new HerdrPaneOps(new CliHerdr());
}

/**
 * Reads `ui.cos_label` from `<runsDir>/qq.db` if present, else `DEFAULT_COS_LABEL`.
 */
export function cosLabelIn(runsDir: string): string {
  const dbPath = path.join(runsDir, DB_FILE);
  if (!fs.existsSync(dbPath)) {
    return DEFAULT_COS_LABEL;
  }
  let db;
  try {
    db = openDb(dbPath);
    const row = db
      .prepare("SELECT value_json FROM setting WHERE key = ?")
      .get("ui.cos_label") as { value_json: string } | undefined;
    if (!row) return DEFAULT_COS_LABEL;
    const parsed = JSON.parse(row.value_json) as unknown;
    if (typeof parsed === "string" && parsed.trim().length > 0) {
      return parsed.trim();
    }
    return DEFAULT_COS_LABEL;
  } catch {
    return DEFAULT_COS_LABEL;
  } finally {
    db?.close();
  }
}

/** The open, non-CoS agent the engine placed in `pane`, or `null`. */
function openAgentOn(runsDir: string, pane: string): string | null {
  const dbPath = path.join(runsDir, DB_FILE);
  if (!fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = openDb(dbPath);
    const row = db
      .prepare(
        "SELECT name FROM agent WHERE pane_id = ? AND ended_ms IS NULL AND role <> 'cos' ORDER BY id DESC LIMIT 1",
      )
      .get(pane) as { name: string } | undefined;
    return typeof row?.name === "string" ? row.name : null;
  } catch (err) {
    throw new Error(`agent rows: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    db?.close();
  }
}

/**
 * Writes `runs/cos.identity.json` as `{agent_session, pane_id}` (pretty, tmp + rename,
 * only when it differs). A pane with no agent session removes a record that names this
 * same pane and leaves a record for another pane alone. A pane the engine placed
 * another agent in is refused: the record is what names the CoS, so only the CoS pane
 * may write it.
 */
export async function recordIdentity(
  panes: PaneOps,
  pane: string,
  runsDir: string,
): Promise<boolean> {
  const session = agentSession(await panes.paneGet(pane));
  const filePath = path.join(runsDir, COS_IDENTITY_FILE);
  if (!session) {
    const existing = loadCosIdentity(runsDir);
    if (existing && existing.paneId === pane) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // ignore if already gone
      }
    }
    return false;
  }
  const holder = openAgentOn(runsDir, pane);
  if (holder !== null) {
    throw new Error(
      `pane ${pane} holds the open agent '${holder}'; only the CoS pane may be recorded as the CoS`,
    );
  }
  const body = JSON.stringify({ agent_session: session, pane_id: pane }, null, 2);
  try {
    if (fs.readFileSync(filePath, "utf8") === body) {
      return true;
    }
  } catch {
    // file does not exist yet
  }
  fs.mkdirSync(runsDir, { recursive: true });
  const tmp = path.join(runsDir, `.${COS_IDENTITY_FILE}.tmp`);
  fs.writeFileSync(tmp, body, "utf8");
  fs.renameSync(tmp, filePath);
  return true;
}

/**
 * SessionStart twin of `heal`: re-tags the pane when `cwd` is an eligible CoS workspace
 * and records `cos.identity.json`. Returns `null` when not eligible.
 */
export async function sessionRetag(
  panes: PaneOps,
  pane: string | null | undefined,
  cwd: string,
  wsRoot: string,
  labelOverride?: string,
): Promise<Retag | null> {
  const trimmed = pane?.trim();
  if (!trimmed) return null;
  if (!isEligibleWorkspace(cwd, wsRoot)) return null;
  const runsDir = path.join(wsRoot, "runs");
  const label = labelOverride ?? cosLabelIn(runsDir);
  const res = await retagCos(panes, trimmed, farmOf(wsRoot), label);
  if (res.kind !== "skipped") {
    await recordIdentity(panes, trimmed, runsDir);
  }
  return res;
}

/**
 * Restores CoS pane tokens: the pane recorded in `cos.identity.json` is tagged when
 * it still hosts the recorded agent session and carries no other role.
 */
export async function heal(
  panes: PaneOps,
  runsDir: string,
  labelOverride?: string,
): Promise<string[]> {
  const identity = loadCosIdentity(runsDir);
  if (!identity) return [];
  const parent = path.dirname(runsDir);
  if (!parent || parent === runsDir) {
    throw new Error(`${runsDir} has no workspace parent`);
  }
  const farm = farmOf(parent);
  const got = await panes.paneGet(identity.paneId);
  if (agentSession(got) !== identity.agentSession) {
    return [];
  }
  const label = labelOverride ?? cosLabelIn(runsDir);
  const res = await retagCos(panes, identity.paneId, farm, label);
  if (res.kind === "tagged") {
    return [`tagged cos pane ${identity.paneId} (farm ${farm})`];
  }
  return [];
}

export async function identityCmd(
  env: CliEnv,
  args: readonly string[],
  panes: PaneOps = cliPanes(),
): Promise<string> {
  if (args.length !== 1 || args[0] !== "heal") {
    throw new CliError(2, "usage: quaqua identity heal");
  }
  try {
    const actions = await heal(panes, env.runsDir);
    return actions.length === 0 ? "identity heal: nothing to heal" : actions.join("\n");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CliError(1, msg);
  }
}

interface PeerCapableDaemon extends DaemonHost {
  requirePeer?: (peers: PeerResolver) => void;
  herdr?: () => HerdrClient;
  runsDir?: () => string;
}

/** The entry `cli::MODULES` lists in Wave 3. */
export const INSTALL: Install = (registry: Registry, daemon?: DaemonHost): void => {
  const peerDaemon = daemon as PeerCapableDaemon | undefined;
  if (peerDaemon?.requirePeer && peerDaemon.herdr && peerDaemon.runsDir) {
    peerDaemon.requirePeer(HerdrPeers.withCosBootstrap(peerDaemon.herdr(), peerDaemon.runsDir()));
  }
  registry.register({
    name: "identity",
    help: "identity heal: restore the CoS pane tokens after a herdr restart",
    run: (env, args) => identityCmd(env, args),
  });
};
