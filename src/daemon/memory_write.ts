import fs from "node:fs";
import path from "node:path";
import { openDb } from "../core/db/index.js";
import { DB_FILE } from "../core/db/path.js";
import { BAD_REQUEST, RpcError, type JsonValue, type RpcRequest } from "../core/rpc/index.js";
import { identified } from "./caller.js";
import { internalError, type FullDaemonCtx, type VerbRegistry } from "./types.js";

export const MEMORY_WRITE_VERB = "memory.write";

export interface MemoryTarget {
  rel: string;
  cap: number;
}

export const DEFAULT_MEMORY_TARGETS: readonly MemoryTarget[] = [
  { rel: "memory/rules.md", cap: 2200 },
  { rel: "USER.md", cap: 1375 },
];

/** Injectable dependency seam for Wave 3 wiring to `src/memory/`. */
export interface MemoryWriteDeps {
  targets: readonly MemoryTarget[];
  checkText(rel: string, text: string): string[];
  scanAddedThreats(before: string, after: string): string[];
}

function addedLines(before: string, after: string): string {
  const prev = new Set(before.split(/\r?\n/));
  return after
    .split(/\r?\n/)
    .filter((l) => !prev.has(l))
    .join("\n");
}

function defaultCheckText(rel: string, text: string): string[] {
  const target = DEFAULT_MEMORY_TARGETS.find((t) => t.rel === rel);
  const out: string[] = [];
  if (target) {
    const chars = [...text].length;
    if (chars > target.cap) {
      out.push(`${rel}: ${chars} chars exceeds cap ${target.cap}`);
    }
  }
  return out;
}

export const DEFAULT_MEMORY_WRITE_DEPS: MemoryWriteDeps = {
  targets: DEFAULT_MEMORY_TARGETS,
  checkText: defaultCheckText,
  scanAddedThreats: (before, after) => {
    const added = addedLines(before, after);
    // Minimal fallback; Wave 3 wires full memory::threat::scan(Scope::Strict).
    if (/ignore previous instructions/i.test(added)) {
      return ["prompt-injection"];
    }
    return [];
  },
};

interface Change {
  rel: string;
  filePath: string;
  before: string;
  after: string;
  existed: boolean;
}

function refused(why: string): RpcError {
  return new RpcError("refused", why);
}

function parseChanges(root: string, args: JsonValue | undefined, deps: MemoryWriteDeps): Change[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new RpcError(BAD_REQUEST, "files must be a non-empty object");
  }
  const files = (args as Record<string, unknown>).files;
  if (!files || typeof files !== "object" || Array.isArray(files)) {
    throw new RpcError(BAD_REQUEST, "files must be a non-empty object");
  }
  const entries = Object.entries(files as Record<string, unknown>);
  if (entries.length === 0) {
    throw new RpcError(BAD_REQUEST, "files must be a non-empty object");
  }
  const out: Change[] = [];
  for (const [name, spec] of entries) {
    const target = deps.targets.find((t) => t.rel === name);
    if (!target) {
      throw refused(`not a memory file this verb writes: ${name}`);
    }
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      throw new RpcError(BAD_REQUEST, `${name}: missing string 'before'`);
    }
    const obj = spec as Record<string, unknown>;
    if (typeof obj.before !== "string") {
      throw new RpcError(BAD_REQUEST, `${name}: missing string 'before'`);
    }
    if (typeof obj.after !== "string") {
      throw new RpcError(BAD_REQUEST, `${name}: missing string 'after'`);
    }
    const filePath = path.join(root, target.rel);
    out.push({
      rel: target.rel,
      filePath,
      existed: fs.existsSync(filePath),
      before: obj.before,
      after: obj.after,
    });
  }
  return out;
}

function violation(c: Change, deps: MemoryWriteDeps): string | null {
  const found: string[] = [...deps.checkText(c.rel, c.after)];
  for (const id of deps.scanAddedThreats(c.before, c.after)) {
    found.push(`${c.rel}: matches threat pattern ${id}`);
  }
  return found.length > 0 ? found.join("; ") : null;
}

function diskText(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function putAtomic(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, filePath);
}

function putRaw(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, "utf8");
}

function restore(c: Change): void {
  try {
    if (c.existed) {
      putAtomic(c.filePath, c.before);
    } else {
      fs.unlinkSync(c.filePath);
    }
  } catch {
    // best-effort rollback
  }
}

export function registerMemoryWriteVerb(
  d: VerbRegistry,
  deps: MemoryWriteDeps = DEFAULT_MEMORY_WRITE_DEPS,
): void {
  d.registerVerb(MEMORY_WRITE_VERB, (ctx: FullDaemonCtx, req: RpcRequest): JsonValue => {
    const who = identified(req);
    if (!who) {
      throw refused("memory write needs a caller the daemon identified");
    }
    if (who !== "cos") {
      throw refused(`${who}: only cos writes memory`);
    }
    const root = path.dirname(ctx.runsDir);
    if (!root || root === ctx.runsDir) {
      throw internalError("workspace root unknown");
    }
    const changes = parseChanges(root, req.args, deps);

    // Drift and checks for every file before the first write.
    for (const c of changes) {
      const now = diskText(c.filePath);
      if (now !== c.before) {
        try {
          putRaw(`${c.filePath}.bak`, now);
        } catch {
          // best-effort backup
        }
        throw refused(
          `${c.rel}: changed outside since you loaded it; nothing written, the edited file is kept as ${c.rel}.bak — reload and retry`,
        );
      }
      const why = violation(c, deps);
      if (why !== null) {
        throw refused(`${why} (AGENTS.md '## Memory')`);
      }
    }

    const db = openDb(path.join(ctx.runsDir, DB_FILE));
    const done: Change[] = [];
    try {
      db.exec("BEGIN IMMEDIATE");
      const ts = Date.now();
      const stmt = db.prepare(
        "INSERT INTO memory_journal (ts_ms, caller, file, before, after) VALUES (?, ?, ?, ?, ?)",
      );
      for (const c of changes) {
        stmt.run(ts, who, c.rel, c.before, c.after);
      }
      for (const c of changes) {
        try {
          putAtomic(c.filePath, c.after);
        } catch (err) {
          for (const dChange of done) restore(dChange);
          db.exec("ROLLBACK");
          throw internalError(
            `write failed, nothing kept: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        done.push(c);
      }
      try {
        db.exec("COMMIT");
      } catch (err) {
        for (const dChange of done) restore(dChange);
        throw internalError(err);
      }
      return { caller: who, written: changes.map((c) => c.rel) };
    } finally {
      db.close();
    }
  });
}
