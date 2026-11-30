import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { getSessionMessages, type SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { object } from "../../orchestration/driver/shared.js";

export interface Entry {
  role: "user" | "assistant";
  text: string;
  sidechain: boolean;
}

export interface Scan { entries: Entry[]; unparseable: number }

const INJECTED_PREFIXES = [
  "<system-reminder>", "<local-command-caveat>", "<local-command-stdout>",
  "<command-name>", "<command-message>", "<task-notification>", "<bash-input>",
  "<bash-stdout>", "<user-prompt-submit-hook>", "[Request interrupted by user",
];

function injected(text: string): boolean {
  return INJECTED_PREFIXES.some((prefix) => text.trimStart().startsWith(prefix));
}

export function entryFrom(value: unknown): Entry | null {
  const row = object(value);
  if (typeof row?.type !== "string") return null;
  const message = object(row.message);
  const role = message?.role === "user" || message?.role === "assistant" ? message.role : row.type;
  if (role !== "user" && role !== "assistant") return null;
  const content = message?.content;
  let text = "";
  if (typeof content === "string") {
    if (role === "user" && injected(content)) return null;
    text = content;
  } else if (Array.isArray(content)) {
    for (const item of content) {
      const block = object(item);
      if (role === "user" && block?.type === "tool_result") return null;
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      if (role === "user" && injected(block.text)) continue;
      text += (text ? "\n" : "") + block.text;
    }
  }
  const sidechain = row.isSidechain === true ||
    (typeof row.parent_agent_id === "string" && row.parent_agent_id.length > 0);
  return text.trim() ? { role, text, sidechain } : null;
}

/**
 * Converts a `@anthropic-ai/claude-agent-sdk` `SessionMessage` into a transcript `Entry`.
 */
export function entryFromSessionMessage(msg: SessionMessage): Entry | null {
  return entryFrom({
    type: msg.type,
    message: msg.message,
    isSidechain: msg.parent_agent_id !== null,
    parent_agent_id: msg.parent_agent_id,
  });
}

export type SessionMessagesReader = (
  sessionId: string,
  options?: { dir?: string },
) => Promise<SessionMessage[]>;

/**
 * Reads transcript entries for a Claude session ID via `@anthropic-ai/claude-agent-sdk`'s
 * `getSessionMessages` (which reads local `~/.claude/projects` without requiring an API key).
 */
export async function readSessionEntries(
  sessionId: string,
  options?: { dir?: string; reader?: SessionMessagesReader },
): Promise<Entry[]> {
  const reader: SessionMessagesReader = options?.reader ?? getSessionMessages;
  const messages = await reader(sessionId, options?.dir ? { dir: options.dir } : undefined);
  const entries: Entry[] = [];
  for (const msg of messages) {
    const entry = entryFromSessionMessage(msg);
    if (entry) entries.push(entry);
  }
  return entries;
}

export async function readEntries(path: string): Promise<Scan> {
  const input = createReadStream(path, { encoding: "utf8", highWaterMark: 256 * 1024 });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const scan: Scan = { entries: [], unparseable: 0 };
  try {
    for await (const line of lines) {
      if (!line.includes("user") && !line.includes("assistant")) continue;
      let value: unknown;
      try { value = JSON.parse(line); } catch { scan.unparseable++; continue; }
      const entry = entryFrom(value);
      if (entry) scan.entries.push(entry);
    }
  } finally {
    lines.close();
    input.destroy();
  }
  return scan;
}
