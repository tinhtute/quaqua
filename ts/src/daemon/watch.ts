import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { HerdrClient } from "../herdr/index.js";
import type { Supervisor } from "./supervisor.js";
import type { FullDaemonCtx } from "./types.js";

export const REPORT_POLL_MS = 200;
const WAIT_TIMEOUT_MS = 30_000;
const BACKOFF_MS = 100;
const BACKOFF_MAX_MS = 5_000;
const STATUSES = ["idle", "working", "blocked", "done"] as const;

export const STALL_SEC = 600;
const SWEEP_MS = 2_000;
const SPAWN_GRACE_MS = 30_000;
export const EXIT_DEBOUNCE_SEC = 30.0;
const SWEEP_MIN_MS = 10;

export type AgentState = "stalled" | "blocked" | "done" | "exited";

export interface WatchHandle {
  readonly done: Promise<void>;
  isFinished(): boolean;
}

export interface WatchDeps {
  stateMail(ctx: FullDaemonCtx, name: string, role: string, state: AgentState, detail: string): void;
}

export function defaultStateMail(
  ctx: FullDaemonCtx,
  name: string,
  role: string,
  state: AgentState,
  detail: string,
): void {
  const body = `${role} ${name} is ${state}${detail}`;
  try {
    ctx.store.withConn((db) => {
      db.prepare(
        "INSERT INTO mail (sender, recipient, kind, body, created_ms) VALUES (?, ?, ?, ?, ?)",
      ).run("daemon", "cos", "state", body.slice(0, 4096), Date.now());
    });
  } catch {
    // best-effort mail
  }
  if (state !== "done") {
    const sound = state === "blocked" ? "request" : "info";
    void ctx.herdr
      .notificationShow(`quaqua: ${role} ${name} ${state}`, body.slice(0, 512), sound)
      .catch(() => {
        // best-effort desktop alert
      });
  }
}

export const DEFAULT_WATCH_DEPS: WatchDeps = {
  stateMail: defaultStateMail,
};

function agentStatus(body: string): string | null {
  try {
    const v = JSON.parse(body) as Record<string, unknown>;
    const result = v.result as Record<string, unknown> | undefined;
    const agent = result?.agent as Record<string, unknown> | undefined;
    return typeof agent?.agent_status === "string" ? agent.agent_status : null;
  } catch {
    return null;
  }
}

function nap(signal: AbortSignal, ms: number): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function makeHandle(runner: () => Promise<void>): WatchHandle {
  let finished = false;
  const done = runner().finally(() => {
    finished = true;
  });
  return {
    done,
    isFinished: () => finished,
  };
}

/** Emits `herdr`/`status` once for the current status and again on each change. */
export function watchAgent(
  herdr: HerdrClient,
  agent: string,
  workflow: string,
  sup: Supervisor,
  signal: AbortSignal,
): WatchHandle {
  return makeHandle(async () => {
    let last: string | null = null;
    let delay = BACKOFF_MS;
    while (!signal.aborted && sup.isRunning(workflow)) {
      let reply;
      try {
        if (last === null) {
          reply = await herdr.agentGet(agent);
        } else {
          const until = STATUSES.filter((s) => s !== last);
          reply = await herdr.agentWait(agent, until, WAIT_TIMEOUT_MS);
        }
      } catch {
        await nap(signal, delay);
        delay = Math.min(delay * 2, BACKOFF_MAX_MS);
        continue;
      }

      if (!reply.ok) {
        const code = reply.errorCode();
        if (code === "agent_not_found") {
          return;
        }
        if (code === "timeout") {
          await nap(signal, BACKOFF_MS);
        } else {
          await nap(signal, delay);
          delay = Math.min(delay * 2, BACKOFF_MAX_MS);
        }
        continue;
      }

      delay = BACKOFF_MS;
      const status = agentStatus(reply.body);
      if (status !== null && status !== last) {
        try {
          sup.signal(workflow, "herdr", "status", { agent, status });
        } catch {
          return;
        }
        last = status;
      } else {
        await nap(signal, BACKOFF_MS);
      }
    }
  });
}

/** Emits `report`/`appeared` once when `filePath` exists. */
export function watchReport(
  filePath: string,
  workflow: string,
  sup: Supervisor,
  signal: AbortSignal,
): WatchHandle {
  return makeHandle(async () => {
    while (!signal.aborted && sup.isRunning(workflow)) {
      try {
        const stat = fs.statSync(filePath);
        try {
          sup.signal(workflow, "report", "appeared", { path: filePath, bytes: stat.size });
        } catch {
          // workflow gone
        }
        return;
      } catch {
        // file not present yet
      }
      await nap(signal, REPORT_POLL_MS);
    }
  });
}

function readNumberSetting(db: DatabaseSync, key: string): number | null {
  try {
    const row = db.prepare("SELECT value_json FROM setting WHERE key = ?").get(key) as
      | { value_json: string }
      | undefined;
    if (!row) return null;
    const v = JSON.parse(row.value_json) as unknown;
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  } catch {
    return null;
  }
}

function stallAfterMs(ctx: FullDaemonCtx): number {
  const envVal = process.env.QQ_STALL_SEC;
  if (envVal !== undefined) {
    const parsed = Number.parseFloat(envVal);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed * 1000;
    }
  }
  const settingVal = ctx.store.withConn((db) => readNumberSetting(db, "notify.stall_sec"));
  return (settingVal ?? STALL_SEC) * 1000;
}

function exitDebounceMs(ctx: FullDaemonCtx): number {
  const settingVal = ctx.store.withConn((db) => readNumberSetting(db, "notify.exit_debounce_sec"));
  return (settingVal ?? EXIT_DEBOUNCE_SEC) * 1000;
}

function sweepEveryMs(ctx: FullDaemonCtx): number {
  const settingVal = ctx.store.withConn((db) => readNumberSetting(db, "notify.sweep_ms"));
  return Math.max(Math.floor(settingVal ?? SWEEP_MS), SWEEP_MIN_MS);
}

function openAgents(ctx: FullDaemonCtx): Array<{ name: string; role: string; started_ms: number }> {
  try {
    return ctx.store.withConn((db) => {
      const rows = db
        .prepare(
          "SELECT name, role, started_ms FROM agent WHERE ended_ms IS NULL AND role IN ('lead', 'peer')",
        )
        .all() as Array<{ name: string; role: string; started_ms: number }>;
      return rows.map((r) => ({
        name: r.name,
        role: r.role,
        started_ms: Number(r.started_ms),
      }));
    });
  } catch {
    return [];
  }
}

function isAgentOpen(ctx: FullDaemonCtx, name: string): boolean {
  try {
    return ctx.store.withConn((db) => {
      const row = db
        .prepare("SELECT 1 FROM agent WHERE name = ? AND ended_ms IS NULL")
        .get(name);
      return row !== undefined;
    });
  } catch {
    return false;
  }
}

interface Seen {
  status: string;
  sinceMs: number;
  stalled: boolean;
}

/**
 * Polls every open Lead and Peer in herdr and mails the CoS once per move into
 * stalled, blocked, done or exited.
 */
export function stateSweeper(
  ctx: FullDaemonCtx,
  signal: AbortSignal,
  deps: WatchDeps = DEFAULT_WATCH_DEPS,
): WatchHandle {
  return makeHandle(async () => {
    const seen = new Map<string, Seen>();
    const gone = new Set<string>();
    const missing = new Map<string, number>();

    while (!signal.aborted) {
      const stallMs = stallAfterMs(ctx);
      const everyMs = sweepEveryMs(ctx);
      const debounceMs = exitDebounceMs(ctx);
      const open = openAgents(ctx);
      const names = new Set(open.map((a) => a.name));

      for (const k of [...seen.keys()]) {
        if (!names.has(k)) seen.delete(k);
      }
      for (const k of [...gone]) {
        if (!names.has(k)) gone.delete(k);
      }
      for (const k of [...missing.keys()]) {
        if (!names.has(k)) missing.delete(k);
      }

      for (const { name, role, started_ms } of open) {
        if (signal.aborted) return;
        let reply;
        try {
          reply = await ctx.herdr.agentGet(name);
        } catch {
          continue;
        }
        if (!reply.ok) {
          if (reply.errorCode() !== "agent_not_found" || gone.has(name)) {
            continue;
          }
          const fresh = !seen.has(name) && Math.max(0, Date.now() - started_ms) < SPAWN_GRACE_MS;
          if (fresh) continue;

          const now = Date.now();
          let since = missing.get(name);
          if (since === undefined) {
            since = now;
            missing.set(name, since);
          }
          if (now - since >= debounceMs && isAgentOpen(ctx, name)) {
            missing.delete(name);
            gone.add(name);
            seen.delete(name);
            deps.stateMail(ctx, name, role, "exited", "");
          }
          continue;
        }

        const status = agentStatus(reply.body);
        if (status === null) continue;
        gone.delete(name);
        missing.delete(name);

        const prev = seen.get(name);
        if (prev && prev.status === status) {
          if (status === "working" && !prev.stalled && Date.now() - prev.sinceMs >= stallMs) {
            prev.stalled = true;
            const detail = ` (no status change for ${Math.floor(stallMs / 1000)}s)`;
            deps.stateMail(ctx, name, role, "stalled", detail);
          }
        } else {
          seen.set(name, { status, sinceMs: Date.now(), stalled: false });
          if (status === "blocked") {
            deps.stateMail(ctx, name, role, "blocked", "");
          } else if (status === "done") {
            deps.stateMail(ctx, name, role, "done", "");
          }
        }
      }

      await nap(signal, everyMs);
    }
  });
}
