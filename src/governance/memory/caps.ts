import { dirname, join, sep } from "node:path";
import { cosFence, preToolOutput } from "./fence.js";
import { addedLines, scan, Scope } from "./threat.js";
import { chars, field, isDir, isFile, lines, parse, readText, str, take, trim } from "./text.js";

export const RULES_CAP = 2200;
export const USER_CAP = 1375;
export const LINE_CAP = 200;

export interface Target {
  rel: string;
  cap: number;
}

export const TARGETS: readonly Target[] = [
  { rel: "memory/rules.md", cap: RULES_CAP },
  { rel: "USER.md", cap: USER_CAP },
];

export type Problem =
  | { kind: "over_cap"; chars: number; cap: number; oldest: string[] }
  | { kind: "secret"; name: string }
  | { kind: "threat"; id: string };

export class Violation {
  constructor(readonly file: string, readonly problem: Problem) {}

  line(): string {
    const p = this.problem;
    switch (p.kind) {
      case "over_cap": {
        const oldest = p.oldest.length ? '; oldest lines: ' + p.oldest.map((l) => '"' + l + '"').join(" | ") : "";
        return this.file + ": " + p.chars + " chars > " + p.cap + " cap — merge or drop entries" + oldest;
      }
      case "secret": return this.file + ": contains a " + p.name;
      case "threat": return this.file + ": matches threat pattern " + p.id;
    }
  }
}

function oldestLines(text: string): string[] {
  let inComment = false;
  const out: string[] = [];
  for (const line of lines(text).map(trim)) {
    if (inComment || line.startsWith("<!--")) {
      inComment = !line.includes("-->");
      continue;
    }
    if (!line.startsWith("- ")) continue;
    out.push(take(line, 80));
    if (out.length === 3) break;
  }
  return out;
}

export function checkText(rel: string, text: string): Violation[] {
  const out: Violation[] = [];
  const target = TARGETS.find((t) => t.rel === rel);
  if (target) {
    const count = chars(text);
    if (count > target.cap) {
      out.push(new Violation(rel, { kind: "over_cap", chars: count, cap: target.cap, oldest: oldestLines(text) }));
    }
  }
  return out.concat(scanSecrets(text).map((name) => new Violation(rel, { kind: "secret", name })));
}

export function checkWorkspace(root: string): Violation[] {
  return TARGETS.flatMap(({ rel }) => {
    const text = readText(join(root, rel));
    return text === undefined ? [] : checkText(rel, text);
  });
}

export function screenLine(text: string): string {
  const name = scanSecrets(text)[0];
  if (name) throw new Error("contains a " + name);
  return take(text, LINE_CAP);
}

function isWorkspace(path: string): boolean {
  return isFile(join(path, "AGENTS.md")) || isDir(join(path, ".quaqua"));
}

function workspaceTarget(path: string, rel: string): boolean {
  const parts = path.split(sep).filter((s, i) => s && (s !== "." || i === 0));
  const tail = rel.split("/");
  if (tail.some((part, i) => part !== parts[parts.length - tail.length + i])) return false;
  let ws = parts.slice(0, -tail.length).join(sep);
  if (path.startsWith(sep)) ws = sep + ws;
  return isWorkspace(ws);
}

function workspaceRoot(cwd: string): string {
  for (let path = cwd; ; path = dirname(path)) {
    if (isWorkspace(path)) return path;
    if (dirname(path) === path) return cwd;
  }
}

function applyEdit(text: string, input: unknown): string | undefined {
  const old = str(input, "old_string");
  const next = str(input, "new_string");
  if (old === undefined || next === undefined) return;
  if (!old) return next;
  if (!text.includes(old)) return;
  return field(input, "replace_all") === true ? text.replaceAll(old, () => next) : text.replace(old, () => next);
}

function simulate(tool: string, input: unknown, text: string): string | undefined {
  switch (tool) {
    case "Write": return str(input, "content");
    case "Edit": return applyEdit(text, input);
    case "MultiEdit": {
      const edits = field(input, "edits");
      if (!Array.isArray(edits)) return;
      for (const edit of edits) {
        const next = applyEdit(text, edit);
        if (next === undefined) return;
        text = next;
      }
      return text;
    }
  }
}

function capDecision(doc: unknown): ReturnType<typeof preToolOutput> | undefined {
  const tool = str(doc, "tool_name");
  const input = field(doc, "tool_input");
  const path = str(input, "file_path");
  if (tool === undefined || path === undefined) return;
  const target = TARGETS.find(({ rel }) => workspaceTarget(path, rel));
  const rel = target?.rel ?? ["identity.md", "projects/INDEX.md"].find((name) => workspaceTarget(path, name));
  if (!rel) return;
  const current = readText(path) ?? "";
  const next = simulate(tool, input, current);
  if (next === undefined) return;
  const violations = target ? checkText(rel, next) : [];
  for (const id of scan(addedLines(current, next), Scope.Strict)) {
    violations.push(new Violation(rel, { kind: "threat", id }));
  }
  if (violations.length) {
    return preToolOutput("deny", violations.map((v) => v.line()).join("; ") + " (AGENTS.md '## Memory')");
  }
}

export function preDecision(input: string): ReturnType<typeof preToolOutput> | undefined {
  const doc = parse(input);
  return capDecision(doc) ?? cosFence(doc);
}

export function batchDecision(input: string) {
  const doc = parse(input);
  const calls = field(doc, "tool_calls");
  if (!Array.isArray(calls) || !calls.some((c) =>
    ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"].some((name) => str(c, "tool_name") === name))) return;
  const violations = checkWorkspace(workspaceRoot(str(doc, "cwd") ?? "."));
  if (!violations.length) return;
  const additionalContext = take(
    "memory cap violated (AGENTS.md '## Memory') — fix it before the next turn: " +
      violations.map((v) => v.line()).join("; "),
    9000,
  );
  return { hookSpecificOutput: { hookEventName: "PostToolBatch", additionalContext } };
}

const TOKEN_PREFIXES = [
  ["sk-ant-", 20, "Anthropic API key"], ["github_pat_", 20, "GitHub token"],
  ["ghp_", 20, "GitHub token"], ["gho_", 20, "GitHub token"], ["ghu_", 20, "GitHub token"],
  ["ghs_", 20, "GitHub token"], ["ghr_", 20, "GitHub token"],
  ["xoxb-", 10, "Slack token"], ["xoxp-", 10, "Slack token"], ["xoxa-", 10, "Slack token"],
  ["AIza", 30, "Google API key"], ["sk-", 20, "API key"],
] as const;
const SECRET_KEYS = [
  "api_key", "api-key", "apikey", "access_key", "access_token", "auth_token", "secret_key",
  "secret-key", "private_key", "password", "passwd", "token", "secret",
];
const WORD = /[\p{Alphabetic}\p{N}_-]$/u;
const TOKEN = /^[A-Za-z0-9_+/=-]+/u;

function tokenLength(text: string): number {
  return text.match(TOKEN)?.[0].length ?? 0;
}

export function scanSecrets(text: string): string[] {
  const found = new Set<string>();
  if (lines(text).some((line) => line.includes("PRIVATE KEY-----") && line.includes("-----BEGIN"))) {
    found.add("private key");
  }
  let prev = "";
  let i = 0;
  for (const c of text) {
    if (!WORD.test(prev)) {
      const rest = text.slice(i);
      const match = TOKEN_PREFIXES.find(([prefix]) => rest.startsWith(prefix));
      if (match && tokenLength(rest.slice(match[0].length)) >= match[1]) found.add(match[2]);
      if (/^(akia|asia)/iu.test(rest) && tokenLength(rest.slice(4)) >= 16) found.add("AWS access key");
      if (/^bearer /iu.test(rest) && tokenLength(rest.slice(7).replace(/^\p{White_Space}+/u, "")) >= 20) {
        found.add("bearer token");
      }
    }
    prev = c;
    i += c.length;
  }
  const lower = text.toLowerCase();
  for (const key of SECRET_KEYS) {
    for (let at = lower.indexOf(key); at >= 0; at = lower.indexOf(key, at + key.length)) {
      if (WORD.test(lower.slice(0, at))) continue;
      const after = lower.slice(at + key.length).match(/^[ \t]*[:=][ \t]*["'\x60]*/u);
      if (after && tokenLength(lower.slice(at + key.length + after[0].length)) >= 16) {
        found.add("credential value");
      }
    }
  }
  return [...found];
}
