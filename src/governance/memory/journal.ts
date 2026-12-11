import {
  closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync,
  readSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { OUTCOME_FIELD, outcomeSource } from "../../orchestration/task/report_contract.js";
import { LINE_CAP, screenLine } from "./caps.js";
import { samePath } from "./fence.js";
import { chars, isDir, lines, names, readText, take, trim } from "./text.js";

export interface Journaled {
  line?: string;
  raw?: string;
  skipped?: string;
}

function workspaceOf(runs: string): string | undefined {
  const root = dirname(runs);
  return runs !== root && isDir(join(root, "memory")) ? root : undefined;
}

export function today(date = new Date()): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part, i) => String(part).padStart(i === 0 ? 4 : 2, "0")).join("-");
}

function slugOf(root: string, repo: string): string {
  const fallback = basename(repo) || "repo";
  const hits = lines(readText(join(root, "projects/INDEX.md")) ?? "").flatMap((line) => {
    const [slug, path, , state] = trim(line).replace(/^\|+|\|+$/gu, "").split("|").map(trim);
    if (slug === undefined || path === undefined || slug.startsWith("_")) return [];
    const want = path.startsWith("~/") && process.env.HOME ? join(process.env.HOME, path.slice(2)) : path;
    return samePath(want, repo) ? [{ slug, active: state?.startsWith("active") }] : [];
  });
  const active = hits.filter((hit) => hit.active);
  if (hits.length === 1) return hits[0]!.slug;
  return active.length === 1 ? active[0]!.slug : fallback;
}

/**
 * The outcome a cleanup line records, read the way the gate and the outcome judge read it — a bare
 * word on line 1 counts the same as the `Outcome:` field, so an accepted report never lands in
 * memory as "no Outcome line". A report whose field is not a recognised word still records what it
 * wrote, because the cleanup line is a note and not the gate.
 */
function outcomeOf(report: string): string | undefined {
  const line = outcomeSource(report) ?? lines(report).find((l) => l.startsWith(OUTCOME_FIELD));
  if (line === undefined) return undefined;
  const tail = trim(line.startsWith(OUTCOME_FIELD) ? line.slice(OUTCOME_FIELD.length) : line);
  return tail && take(tail, 80) || undefined;
}

function appendOnce(root: string, date: string, line: string, cite?: string): boolean {
  const dir = join(root, "memory");
  const file = join(dir, date + ".md");
  const seen = (path: string): boolean => {
    try {
      return lines(readFileSync(path, "utf8")).some((l) =>
        l.replace(/\p{White_Space}+$/u, "") === line && (cite === undefined || l.includes(cite)));
    } catch {
      return false;
    }
  };
  if (cite ? names(dir).some((name) => extname(name) === ".md" && seen(join(dir, name))) : seen(file)) {
    return false;
  }
  try {
    const fd = openSync(file, "a+");
    try {
      const last = Buffer.alloc(1, 0x0a);
      const { size } = fstatSync(fd);
      if (size > 0) readSync(fd, last, 0, 1, size - 1);
      const buf = Buffer.from((last[0] === 0x0a ? "" : "\n") + line + "\n");
      let written = 0;
      while (written < buf.length) {
        const count = writeSync(fd, buf, written, buf.length - written);
        if (!count) return false;
        written += count;
      }
      return true;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

function rawCopy(root: string, date: string, slug: string, task: string, report: string): string | undefined {
  const raw = join(root, "raw");
  try {
    mkdirSync(raw, { recursive: true });
  } catch {
    return;
  }
  const tail = "-" + slug + "-" + task;
  for (const name of names(raw)) {
    if (!name.endsWith(".md")) continue;
    const stem = name.slice(0, -3);
    const base = stem.replace(/[0-9]+$/u, "").replace(/-+$/u, "");
    if ([stem, base].some((s) => Buffer.byteLength(s) >= Buffer.byteLength(tail) + 10 && s.endsWith(tail)) &&
        readText(join(raw, name)) === report) return name;
  }
  for (let i = 1; ; i++) {
    const name = date + tail + (i === 1 ? "" : "-" + i) + ".md";
    const dest = join(raw, name);
    if (existsSync(dest)) continue;
    const tmp = join(raw, "." + name + "." + process.pid + ".tmp");
    try {
      writeFileSync(tmp, report);
      linkSync(tmp, dest);
      return name;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return;
    } finally {
      try { unlinkSync(tmp); } catch { /* best effort */ }
    }
  }
}

function citeLine(slug: string, name: string, outcome: string | undefined, sha: string, file: string): string {
  const head = "- [" + slug + "] " + name + " cleanup:";
  const tail = sha + " · raw/" + file;
  const room = Math.max(0, LINE_CAP - chars(head) - chars(tail) - 2);
  const text = outcome && take(outcome, room);
  return head + (text ? " " + text : "") + " " + tail;
}

export function cleanup(runs: string, repo: string, name: string, sha: string, date: string): Journaled {
  const root = workspaceOf(runs);
  if (root === undefined) return { skipped: "no workspace memory/ beside " + runs };
  const slug = slugOf(root, repo);
  const report = readText(join(runs, name + ".md"));
  const raw = report === undefined ? undefined : rawCopy(root, date, slug, name.slice(name.indexOf("-") + 1), report);
  const prefix = "- [" + slug + "] " + name + " cleanup:";
  let line = raw ? citeLine(slug, name, outcomeOf(report!) ?? "no Outcome line", sha, raw)
    : prefix + (report === undefined ? " no report " : " report not copied (raw/ write failed) ") + sha;
  try {
    line = screenLine(line);
  } catch {
    line = raw ? citeLine(slug, name, undefined, sha, raw)
      : prefix + " report withheld (screen refused it) " + sha;
  }
  return { line: appendOnce(root, date, line, raw && "raw/" + raw) ? line : undefined, raw };
}

const CAUSES: Readonly<Record<number, string>> = {
  3: "stalled (no change or idle past the limit)",
  4: "budget exceeded",
  5: "blocked on a prompt",
  7: "provider error",
  8: "core died",
};

export function watchdogCase(runs: string, name: string, code: number): string | undefined {
  const root = workspaceOf(runs);
  const cause = CAUSES[code];
  if (root === undefined || cause === undefined) return;
  const line = "- [case] " + name + " exit " + code + ": " + cause;
  return appendOnce(root, today(), line) ? line : undefined;
}
