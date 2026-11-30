import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { compare, isFile, names, parse, readText, validSessionId } from "./text.js";

const REREAD = ["AGENTS.md", "memory/rules.md", "projects/INDEX.md"];

export function tracked(root: string): string[] {
  return ["team.toml", "AGENTS.md"].filter((file) => isFile(join(root, file))).concat(
    names(join(root, ".claude/rules")).filter((file) => file.endsWith(".md"))
      .map((file) => ".claude/rules/" + file),
  );
}

export function snapshot(root: string): Record<string, string> {
  const entries = tracked(root).sort(compare).flatMap((rel) => {
    try {
      return [[rel, createHash("md5").update(readFileSync(join(root, rel))).digest("hex")] as const];
    } catch {
      return [];
    }
  });
  return Object.fromEntries(entries);
}

export function baselinePath(root: string, sessionId: string): string | undefined {
  return validSessionId(sessionId) ? join(root, "runs/.sessions", sessionId + ".json") : undefined;
}

function writeBaseline(path: string, snap: Record<string, string>): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path + ".tmp", JSON.stringify(snap));
    renameSync(path + ".tmp", path);
  } catch {
    return;
  }
}

export function recordSession(root: string, sessionId: string, source: string): string | undefined {
  const path = baselinePath(root, sessionId);
  if (!path) return;
  if (source !== "resume" || !isFile(path)) writeBaseline(path, snapshot(root));
  if (source === "compact") return compactHint(root, false);
}

export function compactHint(root: string, block: boolean): string {
  const files = REREAD.filter((f) => (!block || f === "AGENTS.md") && isFile(join(root, f)));
  const audit = names(join(root, "reports")).findLast((n) => n.startsWith("audit-") && n.endsWith(".md"));
  if (audit) files.push("reports/" + audit);
  return "Context was compacted: instructions are now a summary. Re-read before acting:\n" +
    files.map((file) => "- " + join(root, file)).join("\n");
}

export function drift(root: string, sessionId: string): string[] {
  const path = baselinePath(root, sessionId);
  if (!path) return [];
  const data = parse(readText(path) ?? "");
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  const old = new Map(Object.entries(data));
  if ([...old.values()].some((v) => typeof v !== "string")) return [];
  const now = snapshot(root);
  const changed = [
    ...Object.keys(now).filter((key) => old.get(key) !== now[key]),
    ...[...old.keys()].filter((key) => !Object.hasOwn(now, key)),
  ].sort(compare);
  if (changed.length) writeBaseline(path, now);
  return changed;
}

export function isDispatch(segments: readonly (readonly string[])[]): boolean {
  return segments.some((seg) => {
    const i = seg.findIndex((w) => w === "quaqua" || w.endsWith("/quaqua"));
    return i !== -1 && (seg[i + 1] === "worker" || seg[i + 1] === "lead");
  });
}

export function driftMessage(changed: readonly string[]): string {
  return "Rule files changed since this session started: " + changed.join(", ") +
    ". Re-read them before this spawn/prompt; your loaded rules may be stale (issue #72).";
}
