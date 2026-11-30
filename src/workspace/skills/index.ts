import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Role } from "../../governance/authority/policy.js";
import type { Install } from "../../cli/index.js";
import type { Driver } from "../../governance/config/store.js";
import { workspaceAsset } from "../../governance/init/assets.js";

export const install: Install = () => {};

const ORCHESTRATION = ".claude/skills/herdr-orchestration";
const COS_LEAD = [
  `${ORCHESTRATION}/SKILL.md`,
  ...["operations", "recovery", "judgment"].map(s => `${ORCHESTRATION}/references/${s}.md`),
  ...["multi-phase-plan", "shipping", "babysit", "session-pickup", "pause-safely", "worktree-cleanup", "eval", "trace-forensics"]
    .map(s => `playbooks/${s}.md`),
];
const PEER = ["feature", "bug-fix", "refactoring", "perf-issue", "investigation", "prototype", "hillclimb",
  "visual-parity", "runtime-forensics", "figure-it-out"].map(s => `playbooks/${s}.md`);

export interface Skill { path: string; text: string }

export function setFor(role: Role): Skill[] {
  const files = role === "cos" || role === "lead" ? COS_LEAD : role === "peer" ? PEER : [];
  return files.map(file => ({ path: file, text: workspaceAsset(file).toString("utf8") }));
}

export type Delivery =
  | { kind: "nothing" }
  | { kind: "files"; files: string[] }
  | { kind: "rules-file"; path: string }
  | { kind: "prompt"; text: string };

export interface SkillDriver {
  driver(): Driver;
  herdrKind(): string;
}

export function writeAtomic(file: string, text: string | Uint8Array): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function excludeFromGit(worktree: string, patterns: Set<string>): void {
  const rel = execFileSync("git", ["-C", worktree, "rev-parse", "--git-path", "info/exclude"], { encoding: "utf8" }).trim();
  const file = path.resolve(worktree, rel);
  let current = "";
  try {
    current = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const existing = new Set(current.split(/\r?\n/));
  const missing = [...patterns].filter(s => !existing.has(s));
  if (missing.length) writeAtomic(file, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
}

function claudeTarget(skill: Skill): Skill {
  const match = /^playbooks\/(.+)\.md$/.exec(skill.path);
  if (!match) return skill;
  const name = `playbook-${match[1]}`;
  const section = /^---\n([\s\S]*?)\n---\n([\s\S]*)/.exec(skill.text);
  const when = section?.[1]?.split("\n").find(l => l.startsWith("when:"))?.slice(5).trim() ?? "";
  const body = (section?.[2] ?? skill.text).replace(/^\n+/, "");
  return { path: `.claude/skills/${name}/SKILL.md`, text: `---\nname: ${name}\ndescription: ${when}\n---\n${body}` };
}

export function inject(driver: SkillDriver, role: Role, worktree: string): Delivery {
  const skills = setFor(role);
  if (!skills.length) return { kind: "nothing" };
  const joined = () => skills.map(s => `<!-- skill: ${s.path} -->\n${s.text.trimEnd()}\n`).join("");
  if (driver.driver() === "generic") return { kind: "prompt", text: joined() };
  if (driver.herdrKind() !== "claude") {
    const file = ".qq/role-skills.md";
    excludeFromGit(worktree, new Set([`/${file}`]));
    writeAtomic(path.join(worktree, file), joined());
    return { kind: "rules-file", path: file };
  }
  const targets = skills.map(claudeTarget);
  excludeFromGit(worktree, new Set(targets.map(t => `/${path.posix.dirname(t.path)}/`)));
  for (const t of targets) writeAtomic(path.join(worktree, t.path), t.text);
  return { kind: "files", files: targets.map(t => t.path) };
}
