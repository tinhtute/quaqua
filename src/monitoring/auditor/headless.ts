import { query as sdkQuery, type Options as ClaudeSdkOptions, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { Claude } from "../../orchestration/driver/claude.js";

export const READ_ONLY_TOOL_LIST: readonly string[] = [
  "Read", "Grep", "Glob", "Bash(git log:*)", "Bash(git diff:*)", "Bash(git show:*)", "Bash(git status:*)",
  "Bash(git rev-parse:*)", "Bash(git rev-list:*)", "Bash(git branch --list:*)", "Bash(git worktree list:*)",
  "Bash(git ls-files:*)", "Bash(git cat-file:*)", "Bash(herdr status:*)", "Bash(herdr agent list:*)",
  "Bash(herdr agent get:*)", "Bash(herdr agent read:*)", "Bash(herdr pane list:*)", "Bash(herdr pane get:*)",
  "Bash(herdr pane read:*)", "Bash(herdr tab list:*)", "Bash(herdr workspace list:*)", "Bash(sqlite3 -safe -readonly:*)",
];

const READ_ONLY_TOOLS = READ_ONLY_TOOL_LIST.join(",");
const DISALLOWED_TOOLS: readonly string[] = ["Bash(git *--output*)"];
const claudeDriver = new Claude();

export type HeadlessQueryFn = (params: {
  prompt: string;
  options?: ClaudeSdkOptions;
}) => AsyncIterable<SDKMessage>;

export interface HeadlessClaudeOptions {
  prompt: string;
  model: string;
  effort?: string;
  cwd: string;
  timeoutMs?: number;
  executable?: string;
  env?: Record<string, string | undefined>;
  queryFn?: HeadlessQueryFn;
}

export function headlessCommand(kind: string, launchArgs: readonly string[], prompt: string) {
  if (kind !== "claude") return null;
  return {
    program: kind,
    args: ["-p", ...launchArgs, "--permission-mode", "dontAsk", "--setting-sources", "", "--allowedTools",
      READ_ONLY_TOOLS, "--disallowedTools", "Bash(git *--output*)", "--", prompt],
  };
}

/**
 * Builds `@anthropic-ai/claude-agent-sdk` options for a read-only headless audit.
 * Uses local `claude` CLI login (subscription) without requiring `ANTHROPIC_API_KEY`.
 */
export function buildHeadlessClaudeOptions(
  opts: Omit<HeadlessClaudeOptions, "prompt" | "queryFn" | "timeoutMs">,
  abortController?: AbortController,
): ClaudeSdkOptions {
  return claudeDriver.sdkOptions({
    model: opts.model,
    effort: opts.effort,
    cwd: opts.cwd,
    permissionMode: "dontAsk",
    settingSources: [],
    allowedTools: [...READ_ONLY_TOOL_LIST],
    disallowedTools: [...DISALLOWED_TOOLS],
    persistSession: false,
    executable: opts.executable,
    env: opts.env,
    abortController,
  });
}

function extractAssistantText(msg: SDKMessage): string {
  if (msg.type !== "assistant") return "";
  const content = (msg.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string" && text.length > 0) parts.push(text);
    }
  }
  return parts.join("\n");
}

/**
 * Runs a read-only headless Claude audit via `@anthropic-ai/claude-agent-sdk` `query()`,
 * authenticating via the local `claude` CLI session rather than requiring `ANTHROPIC_API_KEY`.
 */
export async function runHeadlessClaude(opts: HeadlessClaudeOptions): Promise<string> {
  const abortController = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const timer = setTimeout(() => abortController.abort(), timeoutMs);
  const sdkOptions = buildHeadlessClaudeOptions(opts, abortController);
  const runQuery: HeadlessQueryFn = opts.queryFn ?? sdkQuery;

  let finalResult: string | null = null;
  const assistantChunks: string[] = [];

  try {
    for await (const msg of runQuery({ prompt: opts.prompt, options: sdkOptions })) {
      if (msg.type === "assistant") {
        const text = extractAssistantText(msg);
        if (text) assistantChunks.push(text);
      } else if (msg.type === "result") {
        if (msg.is_error || msg.subtype !== "success") {
          const errors = "errors" in msg && Array.isArray(msg.errors) && msg.errors.length > 0
            ? msg.errors.join("; ")
            : msg.subtype;
          throw new Error(`claude agent sdk failed: ${errors}`);
        }
        finalResult = msg.result;
      }
    }
  } finally {
    clearTimeout(timer);
  }

  const report = (finalResult ?? assistantChunks.join("\n")).trim();
  if (!report) {
    throw new Error("`claude` printed no report");
  }
  return report + "\n";
}
