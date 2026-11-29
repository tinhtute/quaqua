import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { file, transaction, type NewProposal } from "../backlog/index.js";
import { CliError, rpcCall, type Install } from "../cli/index.js";
import type { Source, SourceItem } from "../daemon/schedule.js";

export const PULL = "source.pull";
export const FAILURE_SOURCE = "farm-failures";
export const IDEA_SOURCE = "idea-inbox";

export function fileOnce(db: DatabaseSync, name: string, item: SourceItem, nowMs: number): number | null {
  return transaction(db, () => {
    if (db.prepare("SELECT 1 FROM source_cursor WHERE source = ? AND key = ?").get(name, item.key)) return null;
    const id = item.proposal ? file(db, item.proposal, nowMs) : Number(db.prepare(
      "INSERT INTO proposal (loop, risk, observation, evidence, recommendation, surface, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(item.loop, item.risk, item.observation, item.evidence ?? null, item.recommendation ?? null,
      item.surface ?? null, nowMs).lastInsertRowid);
    db.prepare("INSERT INTO source_cursor (source, key, proposal_id, ts_ms) VALUES (?, ?, ?, ?)").run(name, item.key, id, nowMs);
    return id;
  });
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function sourceItem(key: string, proposal: NewProposal): SourceItem {
  return {
    key, proposal, loop: proposal.loop, risk: proposal.projectId == null ? "high" : "low",
    observation: proposal.text.observation ?? "",
    evidence: proposal.text.evidence ?? null, recommendation: proposal.text.recommendation ?? null,
  };
}

export class FailureSource implements Source {
  name(): string { return FAILURE_SOURCE; }
  pull(db: DatabaseSync): SourceItem[] {
    if (!tableExists(db, "events")) return [];
    const input = tableExists(db, "snapshots") ?
      "(SELECT s.state_json FROM snapshots s WHERE s.workflow_id = e.workflow_id ORDER BY s.seq DESC LIMIT 1)" : "NULL";
    const project = `COALESCE(json_extract(${input}, '$.input.project_id'), w.project_id, t.project_id)`;
    const task = `COALESCE(json_extract(${input}, '$.input.task_id'), w.task_id)`;
    const rows = db.prepare(
      `SELECT e.workflow_id AS workflow, e.seq, json_extract(e.payload_json, '$.reason') AS reason,
       ${project} AS project, ${task} AS task FROM events e LEFT JOIN workflow w ON w.id = e.workflow_id
       LEFT JOIN task t ON t.id = ${task} WHERE e.kind = 'pause_for_approval'
       AND json_extract(e.payload_json, '$.reason') LIKE 'blocked 4: %' ORDER BY e.workflow_id, e.seq`,
    ).all() as { workflow: string; seq: number; reason: string; project: number | null; task: number | null }[];
    const items = new Map<string, SourceItem>();
    for (const row of rows) {
      const detail = row.reason.replace(/^blocked 4: /, "");
      const word = ["check_failed", "base_broken"].find(w => detail.startsWith(w));
      if (!word) continue;
      const key = `${row.workflow}:${word}`;
      if (items.has(key)) continue;
      items.set(key, sourceItem(key, {
        loop: 1, projectId: row.project,
        change: { reversible: true, projects: 1, surfaces: [], externalEffect: false },
        text: {
          observation: `the gate of workflow ${row.workflow} failed: ${word}`,
          evidence: `journal event ${row.workflow}#${row.seq}, task ${row.task ?? "none"}: ${detail}`,
          recommendation: "find the cause of the failure and fix it",
        },
      }));
    }
    return [...items.values()];
  }
}

export class IdeaInbox implements Source {
  readonly dir: string;
  constructor(workspace: string) { this.dir = path.join(workspace, "inbox", "ideas"); }
  name(): string { return IDEA_SOURCE; }
  pull(): SourceItem[] {
    let names: string[];
    try {
      names = readdirSync(this.dir, { withFileTypes: true })
        .filter(e => e.isFile() && !e.name.startsWith(".") && e.name.endsWith(".md")).map(e => e.name).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return names.flatMap(name => {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
        .decode(readFileSync(path.join(this.dir, name)));
      const body = [...text].slice(0, 20_000).join("");
      if (!body.trim()) return [];
      const title = body.split(/\r?\n/).map(l => l.trim().replace(/^#+/, "").trim()).find(Boolean) ?? "";
      return [sourceItem(name, {
        loop: 3, projectId: null,
        change: { reversible: true, projects: 0, surfaces: [], externalEffect: false },
        text: { observation: body, evidence: `inbox/ideas/${name}`, question: `build: ${title}?` },
      })];
    });
  }
}

export const shippedSources = (workspace: string): Source[] => [new FailureSource(), new IdeaInbox(workspace)];

export async function pullNow(db: DatabaseSync, sources: readonly Source[], nowMs: number): Promise<number[]> {
  const filed: number[] = [];
  let first: Error | undefined;
  for (const src of sources) {
    const capture = (err: unknown) => { first ??= new Error(`source ${src.name()}: ${err instanceof Error ? err.message : String(err)}`); };
    try {
      for (const item of await src.pull(db)) {
        try {
          const id = fileOnce(db, src.name(), item, nowMs);
          if (id !== null) filed.push(id);
        } catch (err) { capture(err); }
      }
    } catch (err) { capture(err); }
  }
  if (first) throw first;
  return filed;
}

export const install: Install = (registry, daemon) => {
  registry.register({
    name: "source", help: "source pull: pull every source now and file its new proposals once",
    run: async (env, args) => {
      if (args.length !== 1 || args[0] !== "pull") throw new CliError(2, "usage: quaqua source pull");
      const result = await rpcCall(env, PULL, {});
      const ids = result && typeof result === "object" && !Array.isArray(result) && Array.isArray(result.filed) ?
        result.filed.filter(Number.isSafeInteger) : [];
      return `filed ${ids.length} proposals${ids.length ? `: ${ids.join(" ")}` : ""}`;
    },
  });
  daemon?.registerVerb(PULL, async ({ db, runsDir }) => ({
    filed: await pullNow(db, shippedSources(path.dirname(runsDir)), Date.now()),
  }));
};
