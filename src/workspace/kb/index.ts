import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Install } from "../../cli/index.js";

export const install: Install = () => {};
export type Caller = "cos" | "supervisor-job" | "supervisor-agent" | "lead" | "peer";

export function callerFromRole(role: string): Caller {
  switch (role.replaceAll("_", "-")) {
    case "cos": return "cos";
    case "supervisor-job": return "supervisor-job";
    case "supervisor":
    case "supervisor-agent": return "supervisor-agent";
    case "lead": return "lead";
    default: return "peer";
  }
}

const ZBRAIN_PREFIX = "mcp__zbrain__";
export const ZBRAIN_READ_TOOLS: readonly string[] = ["memory_ask", "memory_status", "workspace_current", "campaign_next"];
export const ZBRAIN_WRITE_TOOLS = [
  "campaign_begin", "campaign_submit_draft", "claim_draft", "claim_lifecycle", "evidence_capture", "memory_reindex",
] as const;

export const mayWriteZbrain = (caller: Caller): boolean => caller === "cos" || caller === "supervisor-job";

export class Refusal extends Error {
  constructor(readonly caller: Caller, readonly tool: string) {
    super(`zbrain ${tool} refused for ${caller}: only the CoS and Supervisor jobs write to zbrain`);
  }
}

export function zbrainCheck(caller: Caller, tool: string): void {
  const name = tool.startsWith(ZBRAIN_PREFIX) ? tool.slice(ZBRAIN_PREFIX.length) : tool;
  if (!mayWriteZbrain(caller) && !ZBRAIN_READ_TOOLS.includes(name)) throw new Refusal(caller, name);
}

export function zbrainToolsFor(caller: Caller): string[] {
  return [...ZBRAIN_READ_TOOLS, ...(mayWriteZbrain(caller) ? ZBRAIN_WRITE_TOOLS : [])].map(n => ZBRAIN_PREFIX + n);
}

export const SERENA_MEMORY_TOOLS = [
  "read_memory", "list_memories", "write_memory", "edit_memory", "delete_memory", "rename_memory",
] as const;
export const SERENA_EDIT_TOOLS = [
  "create_text_file", "delete_lines", "insert_after_symbol", "insert_at_line", "insert_before_symbol",
  "replace_content", "replace_in_files", "replace_lines", "replace_symbol_body", "rename_symbol", "safe_delete_symbol",
] as const;
export const CODE_LOOKUP_TOOLS = [
  "search_for_pattern", "get_symbols_overview", "find_symbol", "find_referencing_symbols",
  "find_implementations", "find_declaration", "get_diagnostics_for_file", "initial_instructions",
] as const;
const SERENA_SOURCE = "git+https://github.com/oraios/serena@7f7d6245bf96b60fdf4e752a779917372fd1ee6e";
const yamlList = (items: readonly string[]) => items.map(i => `- ${JSON.stringify(i)}\n`).join("");

function canonical(file: string): string {
  try {
    return realpathSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const parent = path.dirname(file);
    if (parent === file) throw err;
    return path.join(canonical(parent), path.basename(file));
  }
}

function contains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function codeLookupConfig(project: string, home: string, languages: readonly string[]) {
  if (!languages.length) throw new Error("no language given");
  const projectPath = canonical(path.resolve(project));
  const homePath = canonical(path.resolve(home));
  if (contains(projectPath, homePath) || contains(homePath, projectPath)) {
    throw new Error("the Serena home must lie outside the project");
  }
  const folder = path.basename(projectPath);
  if (!folder) throw new Error("project has no folder name");
  const data = path.join(homePath, "data", folder);
  mkdirSync(data, { recursive: true });
  const serenaConfig = path.join(homePath, "serena_config.yml");
  writeFileSync(serenaConfig, `projects: []\nproject_serena_folder_location: ${JSON.stringify(path.join(homePath, "data", "$projectFolderName"))}\nweb_dashboard: false\nweb_dashboard_open_on_launch: false\ngui_log_window: false\n`);
  const projectYml = path.join(data, "project.yml");
  writeFileSync(projectYml, `project_name: ${JSON.stringify(folder)}\nread_only: true\nlanguage_servers:\n${yamlList(languages)}excluded_tools:\n${yamlList(SERENA_MEMORY_TOOLS)}`);
  const mcp = { mcpServers: { "code-lookup": {
    command: "uvx",
    args: ["--from", SERENA_SOURCE, "serena", "start-mcp-server", "--project", projectPath, "--context", "ide",
      "--agent-interface", "tools", "--enable-web-dashboard", "false", "--open-web-dashboard", "false"],
    env: { SERENA_HOME: homePath },
  } } };
  return { home: homePath, serenaConfig, projectYml, mcp };
}

export interface LookupLaunch {
  mcpJson: string;
  allow: string[];
}

const languages: Readonly<Record<string, string>> = {
  ".py": "python", ".rs": "rust", ".ts": "typescript", ".tsx": "typescript",
  ".js": "typescript", ".jsx": "typescript", ".go": "go",
};

export function detectLanguages(root: string): string[] {
  const result = spawnSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) return [];
  const counts = new Map<string, number>();
  for (const file of result.stdout.split("\0")) {
    const lang = languages[path.extname(file)];
    if (lang) counts.set(lang, (counts.get(lang) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 2).map(([lang]) => lang);
}

export function excludedTools(projectYml: string): string[] {
  const out: string[] = [];
  let enabled = false;
  for (const line of projectYml.split(/\r?\n/)) {
    if (line.startsWith("- ")) {
      if (enabled) out.push(line.slice(2).trim().replace(/^"+|"+$/g, ""));
    } else enabled = line.trimEnd() === "excluded_tools:";
  }
  return out;
}

export function enabledTools(projectYml: string): string[] {
  const excluded = excludedTools(projectYml);
  return CODE_LOOKUP_TOOLS.filter(t => !excluded.includes(t));
}

export function prepareCodeLookup(root: string, home: string): LookupLaunch | null {
  const found = detectLanguages(root);
  if (!found.length) return null;
  const cfg = codeLookupConfig(root, home, found);
  const mcpJson = path.join(cfg.home, "mcp.json");
  writeFileSync(mcpJson, JSON.stringify(cfg.mcp));
  return { mcpJson, allow: CODE_LOOKUP_TOOLS.map(t => `mcp__code-lookup__${t}`) };
}
