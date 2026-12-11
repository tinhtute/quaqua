import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "../../core/db/sqlite.js";
import { pathToFileURL } from "node:url";
import { DB_FILE, liveDbOpenRefused } from "../../core/db/path.js";
import { outcomeWord } from "../../orchestration/task/report_contract.js";

const DAY_SECS = 86_400;
const dateDays = ([year, month, day]: readonly number[]) => Date.UTC(year!, month! - 1, day!) / (DAY_SECS * 1_000);
const lines = (s: string) => s.split(/\r?\n/);
const read = (file: string): string | undefined => {
  try { return readFileSync(file, "utf8"); } catch { return undefined; }
};
const stat = (file: string) => {
  try { return statSync(file); } catch { return undefined; }
};
const entries = (dir: string) => {
  try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; }
};
const docs = (dir: string) => entries(dir).filter(e => e.name.endsWith(".md") && stat(path.join(dir, e.name))?.isFile())
  .map(e => path.join(dir, e.name));
const ruleDocs = (dir: string): string[] => entries(dir).flatMap(e => {
  const file = path.join(dir, e.name);
  return e.isDirectory() ? ruleDocs(file) : e.isFile() && e.name.endsWith(".md") ? [file] : [];
});

function parseDate(s: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number(s.slice(0, 4)) < 1970) return undefined;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== s ? undefined : ms / 86_400_000;
}

const git = (repo: string, args: string[]) => spawnSync("git", ["-C", repo, ...args], { timeout: 5_000 }).status === 0;
const noDispute = new Set(["none", "n/a", "nothing", "no challenge", "no challenges", "no dispute", "nothing disputed"]);
const contrast = new Set(["but", "however", "except", "although", "though", "yet", "wrong", "missing", "not", "no",
  "false", "fails", "failed", "mismatch"]);

/**
 * A report an accept cites declares BLOCKED or DISPUTED — in either header shape the contract reads
 * (the `outcomeWord` line 1, bare or field) and, because this is a flag and not the gate, still when
 * the field is indented or lower-cased.
 */
function blockedOutcome(text: string): "BLOCKED" | "DISPUTED" | undefined {
  const word = outcomeWord(text)?.split(/\s+/u)[0]?.toUpperCase();
  if (word === "BLOCKED" || word === "DISPUTED") return word;
  const loose = /^\s*Outcome:\s*(blocked|disputed)\b/im.exec(text)?.[1]?.toUpperCase();
  return loose === "BLOCKED" || loose === "DISPUTED" ? loose : undefined;
}

export function disputes(text: string): boolean {
  const rows = lines(text);
  return rows.some((heading, index) => {
    if (!heading.trimStart().startsWith("## Challenge")) return false;
    let end = index + 1;
    while (end < rows.length && !/^#{1,2}(?:\s|$)/.test(rows[end]!.trimStart())) end++;
    const body = rows.slice(index + 1, end).join("\n").trim();
    if (!body) return false;
    const sep = body.search(/[.!\n]/);
    const first = (sep < 0 ? body : body.slice(0, sep)).replace(/^[^\p{L}\p{N}/]+|[^\p{L}\p{N}/]+$/gu, "").toLowerCase();
    return !noDispute.has(first) || (sep >= 0 && body.slice(sep + 1).toLowerCase()
      .split(/[^\p{L}\p{N}']+/u).some(w => contrast.has(w) || w.endsWith("n't")));
  });
}

function pipelineChecks(root: string, runsDir: string, runs: Map<string, string>, today: number, mentions: (...needles: string[]) => boolean): string[] {
  const flags: string[] = [];
  let oldSkipped = 0;
  const oldUnhandled: string[] = [];
  const deadRepos = new Map<string, { first: string; count: number; why: string }>();
  for (const [name, content] of runs) {
    if (!name.startsWith("pipeline-")) continue;
    const base = name.slice(0, -3);
    const report = lines(content);
    const lastStatus = report.findLast(l => l.startsWith("- status: "));
    if (!lastStatus) continue;
    const status = /^- status: ([a-z-]+)/.exec(lastStatus)?.[1];
    const opened = report.find(l => l.startsWith("- started: "))?.slice(11, 21);
    const started = opened === undefined ? undefined : parseDate(opened);
    const modified = stat(path.join(runsDir, name))?.mtimeMs;
    const days = [started, modified === undefined ? undefined : Math.floor(modified / 86_400_000)]
      .filter((d): d is number => d !== undefined);
    const blocked = status === "disputed" || status === "blocked";
    if (days.length && days.every(d => today - d > 14)) {
      oldSkipped++;
      if (blocked && !mentions(base)) oldUnhandled.push(base);
      continue;
    }
    if (blocked && !mentions(base)) flags.push(`- runs/${name}: status ${status} but no memory/YYYY-MM-DD.md line names ${base}`);
    if (status !== "clean") continue;
    const sha = /commit (\S+)/.exec(lastStatus)?.[1];
    let repo = report.find(l => l.startsWith("- task: ") && l.includes(" · repo: "))?.split(" · repo: ", 2)[1]?.trim() || root;
    if (process.env.HOME && (repo === "~" || repo.startsWith("~/"))) repo = path.join(process.env.HOME, repo.slice(2));
    const repoIsDir = stat(repo)?.isDirectory();
    if (!repoIsDir || !git(repo, ["rev-parse", "--git-dir"])) {
      const prev = deadRepos.get(repo);
      if (prev) prev.count++;
      else deadRepos.set(repo, { first: name, count: 1, why: repoIsDir ? "not a git repo" : "missing" });
    } else if (!sha || sha === "none" || sha === "?" || !git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${sha}^{commit}`])) {
      flags.push(`- runs/${name}: status clean but commit '${sha || "none"}' does not resolve in recorded repo ${repo}`);
    }
    const review = report.findLast(l => /review round \d+:/.test(l));
    if (review && !review.includes("Verdict:")) {
      const file = /\(([^()]+\.md)\)[^()]*$/.exec(review)?.[1] ??
        /:\s*(\S+) spawned on /.exec(review)?.[1]?.concat(".md");
      const verdict = file && path.basename(file) === file && lines(runs.get(file) ?? read(path.join(runsDir, file)) ?? "")
        .some(l => l.trimStart().startsWith("Verdict:"));
      if (!verdict) flags.push(`- runs/${name}: status clean, review ran, but no 'Verdict:' on the last review-round line or in the reviewer runs file it names`);
    }
  }
  for (const repo of [...deadRepos.keys()].sort()) {
    const { first, count, why } = deadRepos.get(repo)!;
    flags.push(count === 1 ? `- runs/${first}: status clean but recorded repo '${repo}' is ${why}` :
      `- runs/${first} (${count} runs, first listed): status clean but recorded repo '${repo}' is ${why}; their commits cannot be checked`);
  }
  if (oldUnhandled.length) {
    const detail = oldUnhandled.length <= 5 ? `: ${oldUnhandled.join(", ")}` : "";
    flags.push(`- runs/pipeline-*.md: ${oldSkipped} pipeline runs older than 14 days are not checked; ${oldUnhandled.length} of them blocked/disputed with no memory line naming them${detail}`);
  }
  return flags;
}

function mailChecks(root: string, runsDir: string, nowSecs: number): string[] {
  const citationPath = (file: string) => file.startsWith("runs/")
    ? path.join(runsDir, file.slice("runs/".length))
    : path.join(root, file);
  const dbPath = path.join(runsDir, DB_FILE);
  if (liveDbOpenRefused(dbPath) || !stat(dbPath)?.isFile()) return [];
  const uri = pathToFileURL(dbPath);
  if (!existsSync(`${dbPath}-wal`)) uri.searchParams.set("immutable", "1");
  const flags: string[] = [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(uri, { readOnly: true });
    type Mail = { id: number; created_ms: number; sender: string; kind: string; body: string };
    const rows = db.prepare("SELECT id, created_ms, sender, kind, body FROM mail WHERE recipient = 'cos' ORDER BY id").all() as Mail[];
    const bySender = new Map<string, Mail[]>();
    for (const entry of rows) {
      if (!bySender.has(entry.sender)) bySender.set(entry.sender, []);
      bySender.get(entry.sender)!.push(entry);
    }
    for (const sender of [...bySender.keys()].sort()) {
      const group = bySender.get(sender)!;
      for (const entry of group) {
        const cited = [...new Set([...entry.body.matchAll(/(?<![\w/.-])(?:runs|raw)\/[\w/.-]+?\.md/g)].map(m => m[0]))]
          .filter(f => !f.endsWith(".rules.md") && !f.split("/").includes("..")).sort();
        if (entry.kind !== "accept" && entry.kind !== "handoff") continue;
        for (const file of cited) {
          if (!stat(citationPath(file))?.isFile()) {
            flags.push(`- mail #${entry.id} (${sender}): ${entry.kind} cites '${file}' that does not exist`);
          }
        }
        if (entry.kind !== "accept") continue;
        for (const file of cited.filter(f => f.startsWith("runs/"))) {
          const outcome = blockedOutcome(read(citationPath(file)) ?? "");
          if (outcome) flags.push(`- mail #${entry.id} (${sender}): accept cites '${file}' with Outcome: ${outcome}`);
        }
      }
      if (nowSecs - Math.max(0, Math.floor(group.at(-1)!.created_ms / 1_000)) < DAY_SECS) continue;
      try {
        const workers = db.prepare("SELECT w.name FROM agent w JOIN agent l ON w.spawner_id = l.id " +
          "WHERE l.name = ? AND l.role = 'lead' AND w.ended_ms IS NULL ORDER BY w.name").all(sender).map(r => r.name);
        if (workers.length) flags.push(`- lead ${sender}: last entry is older than 24h (lost momentum) while owning live worker '${workers.join(", ")}'`);
      } catch { /* an unseeded schema has no worker timeline */ }
    }
  } catch { /* missing or unreadable mail is silent */ }
  finally { db?.close(); }
  return flags;
}

export function runDeterministicPrechecks(root: string, runsDir?: string): string[] {
  const now = new Date();
  return runDeterministicPrechecksAt(root, [now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate()],
    Math.floor(now.getTime() / 1_000), runsDir);
}

export function runDeterministicPrechecksAt(root: string, today: readonly [number, number, number], nowSecs: number,
  runsDir = path.join(root, "runs")): string[] {
  const todayDays = dateDays(today);
  const rulesDir = path.join(root, "rules");
  const memDir = path.join(root, "memory");
  const memRules = path.join(memDir, "rules.md");
  const memory = docs(memDir).map(f => read(f) ?? "");
  const mentions = (...needles: string[]) => memory.some(c => needles.some(n => c.includes(n)));
  const runs = new Map<string, string>();
  for (const file of docs(runsDir).sort()) {
    const name = path.basename(file);
    const content = read(file);
    if (content !== undefined) runs.set(name, content);
  }
  const flags = pipelineChecks(root, runsDir, runs, todayDays, mentions);
  const copied = [...runs].filter(([name]) => name.startsWith("pipeline-"));
  for (const [name, content] of runs) {
    if (name.endsWith(".rules.md") || !disputes(content) ||
      copied.some(([file, text]) => file !== name && text.includes(`(from ${name})`))) continue;
    const base = name.slice(0, -3);
    const short = base.replace(/\.(?:plan|build|fix\d+)$/, "");
    if (!mentions(base, short)) flags.push(`- runs/${name}: '## Challenge' unresolved — no memory/YYYY-MM-DD.md line names ${base}${short !== base ? ` or ${short}` : ""}`);
  }
  const docFiles = [...docs(root), ...docs(path.join(root, "projects")),
    ...entries(rulesDir).filter(e => stat(path.join(rulesDir, e.name))?.isDirectory()).flatMap(e => docs(path.join(rulesDir, e.name)))];
  if (stat(memRules)?.isFile()) docFiles.push(memRules);
  for (const file of docFiles.sort()) {
    const n = (read(file)?.match(/\n/g) ?? []).length;
    if (n > 100) flags.push(`- ${path.relative(root, file)}: ${n} lines (>100) — doc-rot risk, trim or split`);
  }
  const ruleFiles = ruleDocs(rulesDir);
  const ruleText = ruleFiles.map(f => read(f) ?? "");
  for (const file of [...ruleFiles, memRules].sort()) {
    lines(read(file) ?? "").forEach((line, i) => {
      const trimmed = line.trimEnd();
      const start = trimmed.lastIndexOf("[expires:");
      if (start < 0 || !trimmed.endsWith("]")) return;
      const day = parseDate(trimmed.slice(start + "[expires:".length, -1).trim());
      const finding = day === undefined ? "malformed expiry" : day < todayDays ? "expired rule" : null;
      if (finding) flags.push(`- ${finding}: ${path.relative(root, file)}:${i + 1}: ${line}`);
    });
  }
  let unpromoted = 0;
  for (const [name, content] of runs) {
    const mtime = stat(path.join(runsDir, name))?.mtimeMs;
    if (name.endsWith(".rules.md") || mtime === undefined || nowSecs - Math.floor(mtime / 1_000) >= 7 * DAY_SECS) continue;
    let lesson = false;
    for (const line of lines(content).map(l => l.trim())) {
      if (line.startsWith("## Lessons")) { lesson = true; continue; }
      if (!lesson) continue;
      if (line.startsWith("## ") || line.startsWith("Verdict:")) break;
      const item = line.replace(/^-+/, "").trim().toLowerCase();
      if (item && item !== "none" && item !== "none.") {
        if (!ruleText.some(t => t.includes(`runs/${name}`))) unpromoted++;
        break;
      }
    }
  }
  if (unpromoted) flags.push(`- runs/*.md: ${unpromoted === 1 ? "1 run has" : `${unpromoted} runs have`} unpromoted '## Lessons' from the last 7 days (CoS promotes at most one per cleanup; not listed per file)`);
  const counts = new Map<string, number>();
  for (const file of docs(memDir)) {
    const day = parseDate(path.basename(file, ".md"));
    if (day === undefined || day > todayDays || todayDays - day >= 14) continue;
    for (const line of lines(read(file) ?? "")) {
      const cause = /^- \[case\] [^:]*:(.+)$/.exec(line.trim())?.[1]?.trim().toLowerCase();
      if (cause) counts.set(cause, (counts.get(cause) ?? 0) + 1);
    }
  }
  const lower = ruleText.map(t => t.toLowerCase());
  for (const cause of [...counts.keys()].sort()) {
    const n = counts.get(cause)!;
    if (n >= 2 && !lower.some(t => t.includes(cause))) flags.push(`- recurring failure (${n}x/14d, no rule): ${cause}`);
  }
  return [...flags, ...mailChecks(root, runsDir, nowSecs)];
}
