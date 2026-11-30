import { count, json, object } from "../driver/shared.js";

export type Format = "claude" | "pi";
export interface Turn { tsMs: number; role: "user" | "assistant"; content: string }
export interface ToolCall {
  tsMs: number;
  tool: string;
  argsJson: string;
  resultJson: string | null;
  ok: boolean | null;
}
export interface Parsed {
  turns: Turn[];
  tools: ToolCall[];
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
}

function timestamp(value: unknown): number {
  if (typeof value !== "string") return 0;
  const parts = /^(\d+)-(\d+)-(\d+)T(\d+):(\d+):(\d+)(?:\.(\d+))?Z?$/.exec(value);
  if (!parts) return 0;
  const [, year, month, day, hour, minute, second, fraction = ""] = parts;
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  date.setUTCHours(Number(hour), Number(minute), Number(second), Number(fraction.padEnd(3, "0").slice(0, 3)));
  return Math.max(0, date.getTime() || 0);
}

export function parse(format: Format, text: string): Parsed {
  const out: Parsed = { turns: [], tools: [], tokensIn: null, tokensOut: null, costUsd: null };
  const seenMessages = new Set<string>();
  const calls = new Map<string, ToolCall>();
  let cost: number | null = 0;
  for (const line of text.split("\n")) {
    const row = object(json(line));
    const msg = object(row?.message);
    if (!msg) continue;
    const tsMs = timestamp(row?.timestamp);
    const content = msg.content;
    const blocks: (Record<string, unknown> | undefined)[] = typeof content === "string" ? [{ type: "text", text: content }] :
      Array.isArray(content) ? content.map(object) : [];
    const role = msg.role;
    const results = format === "claude" && role === "user"
      ? blocks.filter((block) => block?.type === "tool_result") : [];
    if ((role === "user" || role === "assistant") && !results.length) {
      const content = blocks.flatMap((b) => b?.type === "text" && typeof b.text === "string" ? [b.text] : []).join("\n");
      if (content.trim()) out.turns.push({ tsMs, role, content });
    }
    if (role === "assistant") {
      for (const block of blocks) {
        if (!block || block.type !== (format === "claude" ? "tool_use" : "toolCall")) continue;
        const id = typeof block.id === "string" ? block.id : "";
        if (format === "claude" && id && calls.has(id)) continue;
        const args = format === "claude" ? block.input : block.arguments;
        const call: ToolCall = { tsMs, tool: typeof block.name === "string" ? block.name : "?",
          argsJson: args === undefined ? "{}" : JSON.stringify(args), resultJson: null, ok: null };
        out.tools.push(call);
        if (!calls.has(id)) calls.set(id, call);
      }
      if (format === "claude" && typeof msg.id === "string") {
        if (seenMessages.has(msg.id)) continue;
        seenMessages.add(msg.id);
      }
      if (!Object.hasOwn(msg, "usage")) continue;
      const usage = object(msg.usage);
      const claude = format === "claude";
      out.tokensIn = (out.tokensIn ?? 0) + count(usage?.[claude ? "input_tokens" : "input"])
        + count(usage?.[claude ? "cache_read_input_tokens" : "cacheRead"])
        + count(usage?.[claude ? "cache_creation_input_tokens" : "cacheWrite"]);
      out.tokensOut = (out.tokensOut ?? 0) + count(usage?.[claude ? "output_tokens" : "output"]);
      const total = object(usage?.cost)?.total;
      cost = !claude && cost !== null && typeof total === "number" ? cost + total : null;
      out.costUsd = cost;
    }
    for (const result of format === "pi" && role === "toolResult" ? [msg] : results) {
      const id = result?.[format === "claude" ? "tool_use_id" : "toolCallId"];
      const call = calls.get(typeof id === "string" ? id : "");
      if (call) {
        call.resultJson = JSON.stringify(result?.content ?? null);
        call.ok = result?.[format === "claude" ? "is_error" : "isError"] !== true;
      }
    }
  }
  return out;
}
