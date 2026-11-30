import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { CliError, type CliEnv, type Install } from "../../cli/index.js";

export interface Step {
  id: number;
  text: string;
  citedPrinciples: string[];
}

export interface Playbook {
  name: string;
  when: string;
  orchestrator: string;
  steps: Step[];
  citedPrinciples: string[];
  workerText: string;
  sourcePath: string | null;
}

export function orchestratorBody(pb: Playbook): string {
  return pb.orchestrator.trim().replace(/^## Orchestrator/, "").trim();
}

export function extractPrincipleCitations(text: string): string[] {
  const citations = [...text.matchAll(/(?<![A-Za-z0-9-])principle-([A-Za-z0-9_-]+)/g)]
    .map(m => m[1]!.replace(/[-_]+$/, "")).filter(Boolean).map(name => `principle-${name}`);
  return [...new Set(citations)];
}

export function resolvePrinciplePath(name: string, principlesDir: string): string {
  return path.join(principlesDir, `${name.replace(/^principle-/, "")}.md`);
}

function isFile(file: string): boolean {
  return statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

function validate(text: string, dir: string): string[] {
  const citations = extractPrincipleCitations(text);
  for (const name of citations) {
    const file = resolvePrinciplePath(name, dir);
    if (!isFile(file)) throw new Error(`unknown principle '${name}': file '${file}' not found`);
  }
  return citations;
}

export function parsePlaybook(content: string, principlesDir: string): Playbook {
  const lines = content.split(/\r?\n/);
  const start = lines.findIndex(l => l.trim());
  const end = lines.findIndex((l, i) => i > start && l.trim() === "---");
  if (start < 0 || lines[start]?.trim() !== "---" || end < 0) throw new Error("missing frontmatter delimiter '---'");
  const fields: Record<string, string> = {};
  for (const line of lines.slice(start + 1, end)) {
    const m = /^(name|when):(.*)$/.exec(line.trim());
    if (m) fields[m[1]!] = m[2]!.trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  for (const key of ["name", "when"]) {
    if (!fields[key]) throw new Error(`missing '${key}:' in playbook frontmatter`);
  }

  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  let inFence = false;
  for (const line of lines.slice(end + 1)) {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) inFence = !inFence;
    if (!inFence && trimmed.startsWith("## ")) {
      const heading = trimmed.slice(3).trim().toLowerCase();
      current = sections.get(heading) ?? [];
      sections.set(heading, current);
    } else {
      current?.push(line);
    }
  }
  const orch = sections.get("orchestrator");
  const worker = sections.get("worker");
  if (!orch) throw new Error("missing '## Orchestrator' section");
  if (!worker) throw new Error("missing '## Worker' section");
  const body = orch.join("\n").trim();
  validate(body, principlesDir);
  const workerText = worker.join("\n").trim();
  const steps: Step[] = [];
  let id: number | null = null;
  let stepLines: string[] = [];
  const flush = () => {
    if (id === null) return;
    const text = stepLines.join("\n").trim();
    steps.push({ id, text, citedPrinciples: extractPrincipleCitations(text) });
  };
  for (const line of worker) {
    const m = /^(?:- )?(\d+)[.):](?:\s+(.*)|$)/.exec(line.trim());
    if (m && Number(m[1]) <= 0xffffffff) {
      flush();
      id = Number(m[1]);
      stepLines = [m[2]?.trim() ?? ""];
    } else if (id !== null) stepLines.push(line);
  }
  flush();
  const citedPrinciples = validate(workerText, principlesDir);
  const capped = citedPrinciples.filter(s => s !== "principle-prove-it-works").sort();
  if (capped.length > 3) {
    throw new Error(`Worker section cites ${capped.length} leaves besides principle-prove-it-works (max 3): ${capped.join(", ")}`);
  }
  return {
    name: fields.name!, when: fields.when!, orchestrator: body ? `## Orchestrator\n\n${body}` : "## Orchestrator",
    steps, citedPrinciples, workerText, sourcePath: null,
  };
}

function checkDirs(playbooksDir: string, principlesDir: string): void {
  for (const [kind, dir] of [["playbooks", playbooksDir], ["principles", principlesDir]] as const) {
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${kind} directory not found: '${dir}'`);
  }
}

export function loadPlaybook(file: string, principlesDir: string): Playbook {
  return { ...parsePlaybook(readFileSync(file, "utf8"), principlesDir), sourcePath: file };
}

export function loadPlaybooks(dir: string, principlesDir: string): Playbook[] {
  checkDirs(dir, principlesDir);
  return readdirSync(dir).sort().filter(n => !n.startsWith(".") && path.extname(n) === ".md")
    .map(n => path.join(dir, n)).filter(isFile).map(file => loadPlaybook(file, principlesDir))
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export function findPlaybook(name: string, dir: string, principlesDir: string): Playbook {
  checkDirs(dir, principlesDir);
  if (path.basename(name) === name) {
    const direct = path.join(dir, `${name}.md`);
    if (isFile(direct)) {
      const pb = loadPlaybook(direct, principlesDir);
      if (pb.name === name) return pb;
    }
  }
  const found = loadPlaybooks(dir, principlesDir).find(pb => pb.name === name);
  if (!found) throw new Error(`playbook '${name}' not found`);
  return found;
}

const HELP = "playbook list | show <name> [--dir D] [--principles-dir D]";

export function playbookCmd(env: CliEnv, args: readonly string[]): string {
  const usage = () => new CliError(2, `usage: quaqua ${HELP}`);
  const [sub, ...rest] = args;
  let dir: string | undefined;
  let principlesDir: string | undefined;
  let name: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    if (flag === "--dir" || flag === "--principles-dir") {
      const value = rest[++i];
      if (value === undefined) throw usage();
      if (flag === "--dir") dir = value;
      else principlesDir = value;
    } else if (!flag.startsWith("--") && name === undefined) name = flag;
    else throw usage();
  }
  const root = path.dirname(env.runsDir);
  dir ??= process.env.QUAQUA_PLAYBOOKS_DIR || path.join(root, "playbooks");
  principlesDir ??= process.env.QUAQUA_PRINCIPLES_DIR || path.join(root, "principles");
  try {
    if (sub === "list" && name === undefined) return loadPlaybooks(dir, principlesDir).map(p => `${p.name} — ${p.when}\n`).join("");
    if (sub === "show" && name !== undefined) return `${findPlaybook(name, dir, principlesDir).orchestrator.trim()}\n`;
  } catch (err) {
    throw new CliError(1, err instanceof Error ? err.message : String(err));
  }
  throw usage();
}

export const install: Install = registry => registry.register({ name: "playbook", help: HELP, run: playbookCmd });
