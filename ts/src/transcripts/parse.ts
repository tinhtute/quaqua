import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { object } from "../driver/shared.js";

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

function entryFrom(value: unknown): Entry | null {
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
  return text.trim() ? { role, text, sidechain: row.isSidechain === true } : null;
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
