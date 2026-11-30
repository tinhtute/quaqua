import { join } from "node:path";
import { DatabaseSync } from "../../core/db/sqlite.js";
import { TARGETS } from "./caps.js";
import { chars, isDir, lines, names, readText, take } from "./text.js";

export const NOW_CAP = 600;
export const NOW_HEADER = "## Now (computed)";

export interface Agent {
  name: string;
  role: string;
  upSec: number;
}

export class Fill {
  constructor(readonly rel: string, readonly used: number, readonly cap: number) {}

  pct(): number {
    return Math.floor(this.used * 100 / this.cap);
  }

  header(): string {
    return "[" + this.pct() + "% · " + this.used + "/" + this.cap + " chars]";
  }
}

export function fillOf(rel: string, text: string): Fill | undefined {
  const target = TARGETS.find((t) => t.rel === rel);
  return target && new Fill(rel, chars(text), target.cap);
}

export interface Situation {
  audits: string[];
  today?: [rel: string, count: number | undefined];
  unread: number;
  agents: Agent[];
  pending: string[];
  fills: Fill[];
}

function namesIn(dir: string): [string, boolean][] {
  return names(dir).map((name) => [name, isDir(join(dir, name))]);
}

function unhandledAudits(root: string): string[] {
  const handled = namesIn(join(root, "memory"))
    .filter(([name, dir]) => !dir && name.endsWith(".md"))
    .flatMap(([name]) => lines(readText(join(root, "memory", name)) ?? ""))
    .filter((line) => line.replace(/^\p{White_Space}+/u, "").startsWith("- [audit]"));
  return namesIn(join(root, "reports"))
    .filter(([name, dir]) => !dir && name.startsWith("audit-") && name.endsWith(".md"))
    .map(([name]) => name)
    .filter((name) => !handled.some((line) => line.includes(name + ":")));
}

function query<T>(root: string, load: (db: DatabaseSync) => T, fallback: T): T {
  try {
    const db = new DatabaseSync(join(root, "runs/qq.db"), { readOnly: true });
    try {
      return load(db);
    } finally {
      db.close();
    }
  } catch {
    return fallback;
  }
}

function liveAgents(root: string, nowMs: number): Agent[] {
  return query<Agent[]>(root, (db) => {
    const stmt = db.prepare("SELECT name, role, started_ms FROM agent " +
      "WHERE ended_ms IS NULL AND role <> 'cos' ORDER BY id");
    stmt.setReadBigInts(true);
    return stmt.all().flatMap(({ name, role, started_ms }) =>
      typeof name === "string" && typeof role === "string" && typeof started_ms === "bigint"
        ? [{ name, role, upSec: Math.floor(Math.max(0, nowMs - Math.max(0, Number(started_ms))) / 1000) }]
        : [],
    );
  }, []);
}

function unreadMail(root: string): number {
  return query(root, (db) => {
    const row = db.prepare("SELECT COUNT(*) AS n FROM mail WHERE recipient = 'cos' AND id > " +
      "COALESCE((SELECT mail_id FROM mail_cursor WHERE recipient = 'cos'), 0)").get();
    return typeof row?.n === "number" ? row.n : 0;
  }, 0);
}

export function compute(root: string, nowMs: number, today: string): Situation {
  const day = today ? "memory/" + today + ".md" : undefined;
  const text = day && readText(join(root, day));
  return {
    audits: unhandledAudits(root),
    today: day ? [day, text === undefined ? undefined : lines(text).length] : undefined,
    unread: unreadMail(root),
    agents: liveAgents(root, nowMs),
    pending: namesIn(join(root, ".quaqua/pending")).map(([name, dir]) => dir ? name + "/" : name),
    fills: TARGETS.flatMap(({ rel, cap }) => {
      const body = readText(join(root, rel));
      return body === undefined ? [] : [new Fill(rel, chars(body), cap)];
    }),
  };
}

function duration(sec: number): string {
  if (sec >= 86_400) return Math.floor(sec / 86_400) + "d";
  if (sec >= 3_600) return Math.floor(sec / 3_600) + "h";
  return Math.floor(sec / 60) + "m";
}

export function renderBlock(s: Situation): string {
  const items: string[] = [];
  const newest = s.audits.at(-1);
  if (newest) {
    const older = s.audits.length - 1;
    items.push("audit " + newest + " unhandled" + (older ? " (+" + older + " older unhandled)" : "") +
      " → read it, act, log `- [audit] " + newest + ": <outcome>` in today's memory");
  }
  if (s.unread) items.push("inbox " + s.unread + " unread → `quaqua inbox`");
  if (s.today) {
    const [rel, count] = s.today;
    items.push(count === undefined
      ? rel + " missing → create it with the first outcome line"
      : rel + " " + count + " lines → append `- [slug] <worker> <outcome>` per outcome");
  }
  for (const path of s.pending) {
    items.push(".quaqua/pending/" + path + " → diff against the live file, keep one, delete the pending copy");
  }
  for (const f of s.fills) {
    if (f.pct() > 90) {
      items.push("TO-DO: " + f.rel + " " + f.header() +
        " → consolidate with memory_batch now, before the next memory_add is refused");
    } else if (f.pct() >= 80) {
      items.push(f.rel + " " + f.header() + " → consolidate with memory_batch");
    }
  }
  for (const a of s.agents) {
    items.push(a.role + " " + a.name + " up " + duration(a.upSec) +
      " → `quaqua status`; prompt or clean up if stalled");
  }
  if (!items.length) items.push("nothing waiting on you");
  let out = NOW_HEADER + "\n";
  const more = (n: number) => "+" + n + " more not shown\n";
  for (const [i, item] of items.entries()) {
    const left = items.length - i - 1;
    const line = "- " + item + "\n";
    if (chars(out) + chars(line) + (left ? chars(more(left)) : 0) > NOW_CAP) {
      const tail = more(left + 1);
      return take(out, NOW_CAP - chars(tail)) + tail;
    }
    out += line;
  }
  return out;
}
