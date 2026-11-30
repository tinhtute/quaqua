import { join } from "node:path";
import type { Options as ClaudeSdkOptions } from "@anthropic-ai/claude-agent-sdk";
import { HarnessDriver, type Hook } from "./base.js";
import { excludeFromGit, object, readOptional, writeAtomic } from "./shared.js";

const HOOK_REL = ".claude/settings.local.json";
const MARKER = "# qq-gate";
const GATE_MATCHER =
  "^(Bash|Write|Edit|MultiEdit)$" +
  "|^mcp__plugin_tinyfish_tinyfish__(run_deep_research(_async)?|run_web_automation(_async)?|create_dataset|populate_dataset|top_up_wallet)$" +
  "|^mcp__claude_ai_Claude_Data__share_(connector|live_queries)$" +
  "|^mcp__claude_ai_(Asana|Atlassian|Box|Canva|Gmail|Google_Calendar|Google_Docs|Google_Drive|Google_Sheets|Google_Slides|Higgsfield|HubSpot|Intercom|Linear|Notion|Slack|monday_com)__.*(send|post|reply|publish|share|invite|comment|message|upload|generate)";

const SDK_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

export interface ClaudeSdkConfig {
  model: string;
  effort?: string | null;
  cwd?: string;
  resume?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  permissionMode?: ClaudeSdkOptions["permissionMode"];
  settingSources?: ClaudeSdkOptions["settingSources"];
  persistSession?: boolean;
  executable?: string;
  abortController?: AbortController;
  env?: Record<string, string | undefined>;
}

/**
 * Builds an environment map for `@anthropic-ai/claude-agent-sdk` that preserves
 * local `claude` CLI login (subscription OAuth) and never requires `ANTHROPIC_API_KEY`.
 */
export function localClaudeCliEnv(
  baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv };
  if (typeof env.ANTHROPIC_API_KEY === "string" && env.ANTHROPIC_API_KEY.trim() === "") {
    delete env.ANTHROPIC_API_KEY;
  }
  return env;
}

export class Claude extends HarnessDriver {
  harness(): string { return "claude"; }
  herdrKind(): string { return "claude"; }
  override errorShape(): "claude" { return "claude"; }
  override trustsFolderDialog(): boolean { return true; }

  normalizeModel(model: string): string {
    return model.startsWith("claude-") ? model : `claude-${model.replaceAll(".", "-")}`;
  }

  launchArgs(model: string, effort?: string | null): string[] {
    const id = this.normalizeModel(model);
    return ["--model", id, ...(effort == null ? [] : ["--effort", effort])];
  }

  /**
   * Builds `@anthropic-ai/claude-agent-sdk` query options using the local `claude` CLI
   * authentication (subscription login) without requiring `ANTHROPIC_API_KEY`.
   */
  sdkOptions(config: ClaudeSdkConfig): ClaudeSdkOptions {
    const opts: ClaudeSdkOptions = {
      model: this.normalizeModel(config.model),
      env: localClaudeCliEnv(config.env),
    };
    if (config.effort && SDK_EFFORT_LEVELS.has(config.effort)) {
      opts.effort = config.effort as ClaudeSdkOptions["effort"];
    }
    if (config.cwd !== undefined) opts.cwd = config.cwd;
    if (config.resume !== undefined) opts.resume = config.resume;
    if (config.allowedTools !== undefined) opts.allowedTools = config.allowedTools;
    if (config.disallowedTools !== undefined) opts.disallowedTools = config.disallowedTools;
    if (config.permissionMode !== undefined) opts.permissionMode = config.permissionMode;
    if (config.settingSources !== undefined) opts.settingSources = config.settingSources;
    if (config.persistSession !== undefined) opts.persistSession = config.persistSession;
    if (config.executable !== undefined) opts.pathToClaudeCodeExecutable = config.executable;
    if (config.abortController !== undefined) opts.abortController = config.abortController;
    return opts;
  }

  override resumeArgs(session: string): string[] { return ["--resume", session]; }
  override installHook(worktree: string, gate: string): Hook {
    const path = join(worktree, HOOK_REL);
    const existing = readOptional(path);
    const root = object(existing === undefined ? {} : JSON.parse(existing));
    if (!root) throw new Error("settings not an object");
    const hooks = object(Object.hasOwn(root, "hooks") ? root.hooks : (root.hooks = {}));
    if (!hooks) throw new Error("hooks not an object");
    const list = Object.hasOwn(hooks, "PreToolUse") ? hooks.PreToolUse : [];
    if (!Array.isArray(list)) throw new Error("PreToolUse not a list");
    const command = "'" + gate.replaceAll("'", () => "'\\''") + `' gate || exit 2 ${MARKER}`;
    const entry = { matcher: GATE_MATCHER, hooks: [{ type: "command", command }] };
    function ours(value: unknown): boolean {
      const inner = object(value)?.hooks;
      return Array.isArray(inner) && inner.some((item: unknown) => {
        const cmd = object(item)?.command;
        return typeof cmd === "string" && cmd.endsWith(MARKER);
      });
    }
    const first = list.findIndex(ours);
    hooks.PreToolUse = first < 0 ? [...list, entry] :
      list.flatMap((item: unknown, index) => index === first ? [entry] : ours(item) ? [] : [item]);
    const text = JSON.stringify(root, null, 2) + "\n";
    excludeFromGit(worktree, HOOK_REL);
    if (existing !== text) writeAtomic(path, text);
    return { path };
  }
}
