import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { callerClaim, CliError, rpcCallAs, type CliEnv } from "../../cli/index.js";
import { field, lines, str, take, validSessionId } from "./text.js";

const MAX_LINES = 20;
const PAGE = 100;
const DAEMON_DOWN = "quaqua daemon down: mail not checked until it answers";
type Format = "plain" | "hook-ups" | "hook-stop";

function usage(): CliError {
  return new CliError(2,
    "usage: quaqua inbox [--for NAME] [--peek] [--all] [--session ID] [--format plain|hook-ups|hook-stop]");
}

function render(format: Format, text: string): string {
  switch (format) {
    case "plain": return text;
    case "hook-ups": return JSON.stringify({
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text },
    });
    case "hook-stop": return JSON.stringify({
      decision: "block",
      reason: "New lead mail received",
      hookSpecificOutput: { hookEventName: "Stop", additionalContext: text },
    });
  }
}

function clearDown(marker: string | undefined): void {
  if (marker) {
    try { unlinkSync(marker); } catch { /* best effort */ }
  }
}

function daemonDown(dir: string, marker: string | undefined, format: Format): string {
  if (!marker || format !== "hook-ups") return "";
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(marker, "", { flag: "wx" });
    return render(format, DAEMON_DOWN);
  } catch {
    return "";
  }
}

function line(mail: unknown): string {
  const id = JSON.stringify(field(mail, "id") ?? null);
  const first = take(lines(str(mail, "body") ?? "")[0] ?? "", 100);
  return "#" + id + " " + (str(mail, "from") ?? "?") + " [" + (str(mail, "kind") ?? "note") + "] " + first;
}

export async function inboxAs(env: CliEnv, claim: string | null, args: readonly string[]): Promise<string> {
  let to: string | undefined;
  let session: string | undefined;
  let peek = false;
  let all = false;
  let format: Format = "plain";
  const iter = args[Symbol.iterator]();
  for (const arg of { [Symbol.iterator]: () => iter }) {
    switch (arg) {
      case "--for": {
        to = iter.next().value;
        if (to === undefined) throw usage();
        break;
      }
      case "--session": {
        session = iter.next().value;
        if (session === undefined) throw usage();
        break;
      }
      case "--peek": peek = true; break;
      case "--all": all = true; break;
      case "--format": {
        const value = iter.next().value;
        if (value === undefined) throw usage();
        if (value !== "plain" && value !== "hook-ups" && value !== "hook-stop") {
          throw new CliError(2, "unknown format '" + value + "': expected plain, hook-ups, or hook-stop");
        }
        format = value;
        break;
      }
      default: throw usage();
    }
  }

  const dir = join(env.runsDir, ".sessions");
  const marker = session && validSessionId(session) ? join(dir, session + ".inbox-down") : undefined;
  const hook = format !== "plain";
  const recipient: Record<string, string> = {};
  if (to !== undefined) recipient.to = to;
  let res;
  try {
    res = await rpcCallAs(env, claim, "mail.inbox", { limit: all ? PAGE : MAX_LINES + 1, ...recipient });
  } catch (error) {
    if (!hook) throw error;
    if (error instanceof CliError &&
        (error.message.startsWith("daemon not running") || error.message.startsWith("rpc failed:"))) {
      return daemonDown(dir, marker, format);
    }
    clearDown(marker);
    return "";
  }
  clearDown(marker);
  const mail = field(res, "mail");
  if (!Array.isArray(mail) || !mail.length) return "";
  const shown = all || mail.length <= MAX_LINES ? mail.length : MAX_LINES - 1;
  const out = mail.slice(0, shown).map(line);
  if (shown < mail.length) out.push("… more waiting: quaqua inbox --all");
  if (!peek) {
    const id = field(mail[shown - 1], "id");
    try {
      await rpcCallAs(env, claim, "mail.ack", {
        upto: typeof id === "number" && Number.isInteger(id) ? id : 0,
        ...recipient,
      });
    } catch (error) {
      if (!hook) throw error;
    }
  }
  return render(format, out.join("\n"));
}

export function inboxCmd(env: CliEnv, args: readonly string[]): Promise<string> {
  return inboxAs(env, callerClaim(), args);
}
