import { setTimeout as delay } from "node:timers/promises";
import { outputWithin } from "../../core/proc.js";

export const PANE_BUSY = "pane_busy";
export const NAME_CLASH = "agent_name_clash";

export type Landing =
  | { kind: "landed" }
  | { kind: "blocked" }
  | { kind: "not_landed"; cause: string };

export enum Verb {
  Start = "Start",
  Get = "Get",
  List = "List",
  Wait = "Wait",
  Prompt = "Prompt",
  SendKeys = "SendKeys",
  PaneSplit = "PaneSplit",
  PaneClose = "PaneClose",
  PaneList = "PaneList",
  TabCreate = "TabCreate",
  TabClose = "TabClose",
  TabList = "TabList",
  PaneGet = "PaneGet",
  PaneReportMetadata = "PaneReportMetadata",
  AgentRename = "AgentRename",
  PaneRead = "PaneRead",
  PaneSendKeys = "PaneSendKeys",
  PaneProcessInfo = "PaneProcessInfo",
  PaneMove = "PaneMove",
  WorkspaceList = "WorkspaceList",
  NotificationShow = "NotificationShow",
}

export type MoveTo =
  | { kind: "new_tab"; workspace?: string; label: string }
  | { kind: "new_workspace"; label: string; tabLabel: string }
  | { kind: "split"; tab: string; anchor: string; dir: string };

export class Reply {
  readonly ok: boolean;
  readonly body: string;

  constructor(ok: boolean, body: string) {
    this.ok = ok;
    this.body = body;
  }

  static ok(body: string): Reply {
    return new Reply(true, body);
  }

  static err(code: string): Reply {
    return new Reply(false, JSON.stringify({ error: { code } }));
  }

  errorCode(): string | null {
    try {
      const parsed = JSON.parse(this.body) as { error?: { code?: unknown } };
      return typeof parsed?.error?.code === "string" ? parsed.error.code : null;
    } catch {
      return null;
    }
  }
}

export interface HerdrClient {
  agentStart(
    name: string,
    kind: string,
    pane: string,
    timeoutMs: number,
    agentArgs?: readonly string[],
  ): Promise<Reply>;
  agentGet(name: string): Promise<Reply>;
  agentList(): Promise<Reply>;
  agentWait(name: string, until: readonly string[], timeoutMs: number): Promise<Reply>;
  agentPrompt(
    name: string,
    text: string,
    wait?: { until: readonly string[]; timeoutMs: number },
  ): Promise<Reply>;
  agentSendKeys(name: string, keys: readonly string[]): Promise<Reply>;
  /** `herdr agent rename TARGET NAME`: any pane's agent takes any name, from any process. */
  agentRename(target: string, name: string): Promise<Reply>;
  notificationShow(title: string, body: string, sound?: string): Promise<Reply>;
  paneSplit(target: string, dir: string): Promise<Reply>;
  paneSplitIn(target: string, dir: string, cwd: string): Promise<Reply>;
  paneClose(pane: string): Promise<Reply>;
  paneList(): Promise<Reply>;
  tabCreate(name: string): Promise<Reply>;
  tabClose(tab: string): Promise<Reply>;
  tabList(): Promise<Reply>;
  paneGet(pane: string): Promise<Reply>;
  paneMove(pane: string, to: MoveTo): Promise<Reply>;
  workspaceList(): Promise<Reply>;
  paneReportMetadata(
    pane: string,
    source: string,
    tokens: readonly (readonly [string, string])[],
    display?: string,
  ): Promise<Reply>;
  paneRead(pane: string, lines: number): Promise<Reply>;
  /** `herdr pane send-keys PANE KEYS...`: keys to a pane, addressed by id, never by an agent name. */
  paneSendKeys(pane: string, keys: readonly string[]): Promise<Reply>;
  paneProcessInfo(pane: string): Promise<Reply>;
}

/**
 * Sends `text` to `name` and checks it reached a turn (`working` or `blocked`),
 * retrying once with `enter` if needed.
 */
export async function promptLanded(
  herdr: HerdrClient,
  name: string,
  text: string,
): Promise<{ landing: Landing; body: string | null }> {
  let body: string | null = null;
  let cause: string;
  try {
    const first = await herdr.agentPrompt(name, text, {
      until: ["working", "blocked"],
      timeoutMs: 10_000,
    });
    body = first.body;
    if (first.ok) {
      return { landing: { kind: "landed" }, body };
    }
    if (first.errorCode() === "agent_blocked") {
      return { landing: { kind: "blocked" }, body };
    }
    cause = first.errorCode() ?? first.body;
  } catch (err) {
    cause = err instanceof Error ? err.message : String(err);
  }

  console.error(`WATCHDOG prompt-not-landed | name=${name} - sent enter once`);
  try {
    await herdr.agentSendKeys(name, ["enter"]);
  } catch {
    // best-effort enter
  }
  try {
    const retry = await herdr.agentWait(name, ["working", "blocked"], 10_000);
    if (retry.ok) {
      return { landing: { kind: "landed" }, body };
    }
    const after = retry.errorCode() ?? retry.body;
    return {
      landing: {
        kind: "not_landed",
        cause: `the prompt to ${name} did not land (no working/blocked within 10s: ${cause}; after one enter: ${after})`,
      },
      body,
    };
  } catch (err) {
    const after = err instanceof Error ? err.message : String(err);
    return {
      landing: {
        kind: "not_landed",
        cause: `the prompt to ${name} did not land (no working/blocked within 10s: ${cause}; after one enter: ${after})`,
      },
      body,
    };
  }
}

/**
 * Answers the first-run trust dialog a harness draws in its pane (`down` then
 * `enter`), then waits for it to leave the pane. Best effort: a pane with no
 * dialog, or keys that do not land, return without throwing.
 */
/** How long the first-run trust dialog is given: the reads that find it, then the
 * reads that wait for it to leave, both paced by sleeps. */
const TRUST_FIND_TRIES = 11;
const TRUST_FIND_GAP_MS = 100;
const TRUST_SETTLE_TRIES = 60;
const TRUST_SETTLE_GAP_MS = 500;
/**
 * The whole of the trust-dialog wait: one sleep between each pair of reads, so this is
 * the wall clock it can spend on the sleeps alone. A caller that has to wait for a
 * `cos.start` counts it, because either launch attempt can draw the dialog.
 */
export const TRUST_DIALOG_BUDGET_MS =
  (TRUST_FIND_TRIES - 1) * TRUST_FIND_GAP_MS + (TRUST_SETTLE_TRIES - 1) * TRUST_SETTLE_GAP_MS;

export async function acceptTrustDialog(
  client: Pick<HerdrClient, "paneRead" | "paneSendKeys">,
  pane: string,
): Promise<void> {
  const read = async (lines: number): Promise<string> => {
    try {
      const reply = await client.paneRead(pane, lines);
      return reply.ok ? reply.body : "";
    } catch {
      return "";
    }
  };
  let drawn = "";
  for (let index = 0; index < TRUST_FIND_TRIES; index++) {
    drawn = (await read(40)).trim();
    if (drawn) break;
    if (index < TRUST_FIND_TRIES - 1) await delay(TRUST_FIND_GAP_MS);
  }
  if (!drawn.includes("trust")) return;
  try {
    // Addressed by pane id: the herdr agent name 'cos' can be squatted by any pane.
    if (!(await client.paneSendKeys(pane, ["down", "enter"])).ok) return;
  } catch {
    return;
  }
  for (let index = 0; index < TRUST_SETTLE_TRIES; index++) {
    const tail = (await read(12)).trim();
    if (tail && !tail.includes("trust")) return;
    if (index < TRUST_SETTLE_TRIES - 1) await delay(TRUST_SETTLE_GAP_MS);
  }
}

/** The backstop on one herdr call that waits for nothing: a command answer. */
export const QUICK_LIMIT_MS = 30_000;
/**
 * How far past its own `--timeout` a herdr call is allowed to run before its
 * subprocess is killed: the wait inside herdr answers first in every normal run.
 */
export const WAIT_SLACK_MS = 15_000;

function appendWaitArgs(args: string[], until: readonly string[], timeoutMs: number): void {
  for (const s of until) {
    args.push("--until", s);
  }
  args.push("--timeout", String(timeoutMs));
}

export class CliHerdr implements HerdrClient {
  readonly bin: string;

  constructor(bin?: string) {
    const envBin = process.env.HERDR_BIN_PATH;
    this.bin = bin ?? (envBin && envBin.length > 0 ? envBin : "herdr");
  }

  async runFor(args: readonly string[], limitMs: number): Promise<Reply> {
    const out = await outputWithin(this.bin, args, limitMs);
    const stdout = out.stdout.toString("utf8");
    const body = stdout.trim().length === 0 ? out.stderr.toString("utf8") : stdout;
    return new Reply(out.code === 0, body);
  }

  private run(args: readonly string[]): Promise<Reply> {
    return this.runFor(args, QUICK_LIMIT_MS);
  }

  private runWaiting(args: readonly string[], waitMs: number): Promise<Reply> {
    return this.runFor(args, waitMs + WAIT_SLACK_MS);
  }

  agentStart(
    name: string,
    kind: string,
    pane: string,
    timeoutMs: number,
    agentArgs: readonly string[] = [],
  ): Promise<Reply> {
    if (agentArgs[0] === "--") {
      throw new Error("agentArgs must not start with `--`; the separator is added here");
    }
    const args = [
      "agent",
      "start",
      name,
      "--kind",
      kind,
      "--pane",
      pane,
      "--timeout",
      String(timeoutMs),
    ];
    if (agentArgs.length > 0) {
      args.push("--", ...agentArgs);
    }
    return this.runWaiting(args, timeoutMs);
  }

  agentGet(name: string): Promise<Reply> {
    return this.run(["agent", "get", name]);
  }

  agentList(): Promise<Reply> {
    return this.run(["agent", "list"]);
  }

  agentWait(name: string, until: readonly string[], timeoutMs: number): Promise<Reply> {
    const args = ["agent", "wait", name];
    appendWaitArgs(args, until, timeoutMs);
    return this.runWaiting(args, timeoutMs);
  }

  agentPrompt(
    name: string,
    text: string,
    wait?: { until: readonly string[]; timeoutMs: number },
  ): Promise<Reply> {
    const args = ["agent", "prompt", name, text];
    if (wait) {
      args.push("--wait");
      appendWaitArgs(args, wait.until, wait.timeoutMs);
      return this.runWaiting(args, wait.timeoutMs);
    }
    return this.run(args);
  }

  agentSendKeys(name: string, keys: readonly string[]): Promise<Reply> {
    return this.run(["agent", "send-keys", name, ...keys]);
  }

  agentRename(target: string, name: string): Promise<Reply> {
    return this.run(["agent", "rename", target, name]);
  }

  notificationShow(title: string, body: string, sound?: string): Promise<Reply> {
    const args = ["notification", "show", title, "--body", body];
    if (sound) {
      args.push("--sound", sound);
    }
    return this.run(args);
  }

  paneSplit(target: string, dir: string): Promise<Reply> {
    return this.run(["pane", "split", target, "--direction", dir, "--no-focus"]);
  }

  paneSplitIn(target: string, dir: string, cwd: string): Promise<Reply> {
    return this.run(["pane", "split", target, "--direction", dir, "--cwd", cwd, "--no-focus"]);
  }

  paneClose(pane: string): Promise<Reply> {
    return this.run(["pane", "close", pane]);
  }

  paneList(): Promise<Reply> {
    return this.run(["pane", "list"]);
  }

  tabCreate(name: string): Promise<Reply> {
    return this.run(["tab", "create", "--label", name, "--no-focus"]);
  }

  tabClose(tab: string): Promise<Reply> {
    return this.run(["tab", "close", tab]);
  }

  tabList(): Promise<Reply> {
    return this.run(["tab", "list"]);
  }

  paneGet(pane: string): Promise<Reply> {
    return this.run(["pane", "get", pane]);
  }

  paneProcessInfo(pane: string): Promise<Reply> {
    return this.run(["pane", "process-info", "--pane", pane]);
  }

  paneRead(pane: string, lines: number): Promise<Reply> {
    return this.run(["pane", "read", pane, "--source", "recent-unwrapped", "--lines", String(lines)]);
  }

  paneSendKeys(pane: string, keys: readonly string[]): Promise<Reply> {
    return this.run(["pane", "send-keys", pane, ...keys]);
  }

  paneMove(pane: string, to: MoveTo): Promise<Reply> {
    const args = ["pane", "move", pane];
    if (to.kind === "new_tab") {
      if (to.workspace) args.push("--workspace", to.workspace);
      args.push("--new-tab", "--label", to.label);
    } else if (to.kind === "new_workspace") {
      args.push("--new-workspace", "--label", to.label, "--tab-label", to.tabLabel);
    } else {
      args.push("--tab", to.tab, "--split", to.dir, "--target-pane", to.anchor);
    }
    args.push("--no-focus");
    return this.run(args);
  }

  workspaceList(): Promise<Reply> {
    return this.run(["workspace", "list"]);
  }

  paneReportMetadata(
    pane: string,
    source: string,
    tokens: readonly (readonly [string, string])[],
    display?: string,
  ): Promise<Reply> {
    const args = ["pane", "report-metadata", pane, "--source", source];
    for (const [k, v] of tokens) {
      args.push("--token", `${k}=${v}`);
    }
    if (display !== undefined) {
      args.push("--display-agent", display);
    }
    return this.run(args);
  }
}

export * from "./fake.js";
