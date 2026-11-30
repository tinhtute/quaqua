import type { DatabaseSync } from "../../core/db/sqlite.js";
import { checkMail, refuse } from "../../governance/authority/policy.js";
import type { Install } from "../../cli/index.js";
import type { DaemonCtx, DaemonHost } from "../../core/contracts/index.js";
import type { LiveHook, Supervisor } from "../../daemon/supervisor.js";
import { internalError } from "../../daemon/types.js";
import { BAD_REQUEST, RpcError, type JsonValue, type RpcRequest } from "../../core/rpc/index.js";
import { command } from "./cli.js";
import { mirror } from "./inbox_md.js";

export { mail, contentKey } from "./cli.js";
export const DAEMON = "daemon";
export type AgentState = "stalled" | "blocked" | "done" | "exited";

const WORKER_PREFIX = "worker:";
const MAX_PAGE = 100;

type MailCtx = DaemonCtx & { readonly supervisor?: Pick<Supervisor, "isRunning" | "signal"> };

function arg(args: RpcRequest["args"], key: string): JsonValue | undefined {
  return args && typeof args === "object" && !Array.isArray(args) ? args[key] : undefined;
}

function text(args: RpcRequest["args"], key: string): string | undefined {
  const value = arg(args, key);
  return typeof value === "string" ? value : undefined;
}

function required(args: RpcRequest["args"], key: string): string {
  const value = text(args, key);
  if (!value) throw new RpcError(BAD_REQUEST, `missing string argument '${key}'`);
  return value;
}

function storage<T>(run: () => T): T {
  try {
    return run();
  } catch (err) {
    throw internalError(err);
  }
}

function transaction<T>(db: DatabaseSync, run: () => T): T {
  return storage(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw err;
    }
  });
}

function owner(ctx: DaemonCtx, req: RpcRequest, op: string): string {
  const caller = req.caller;
  if (caller == null) throw new RpcError(BAD_REQUEST, "no mailbox: a caller is needed");
  const to = text(req.args, "to");
  if (to && to !== caller) {
    storage(() => refuse(ctx.db, caller, op, to, "a mailbox is read and acked by its owner only"));
    throw new RpcError("refused", `${caller} -> ${to}: ${op} reaches only the caller's own mailbox`);
  }
  return caller;
}

export async function send(ctx: MailCtx, req: RpcRequest): Promise<JsonValue> {
  const to = required(req.args, "to");
  const body = required(req.args, "body");
  if ([...body].length > 4096) throw new RpcError(BAD_REQUEST, "body over 4096 characters");
  const from = req.caller;
  if (from == null) throw new RpcError(BAD_REQUEST, "mail needs a caller to name the sender");
  const decision = storage(() => checkMail(ctx.db, from, to));
  if (decision.kind === "refused") {
    throw new RpcError("refused", `${from} -> ${to}: ${decision.refusal.reason}`);
  }
  return deliver(ctx, from, to, text(req.args, "kind") ?? "note", body, text(req.args, "dedupe_key"));
}

type Delivery = { id: number; created: boolean; signalled: boolean };

export function daemonMail(
  ctx: MailCtx, to: string, kind: string, body: string, key?: string,
): Promise<Delivery> {
  return deliver(ctx, DAEMON, to, kind, body, key);
}

async function deliver(
  ctx: MailCtx, from: string, to: string, kind: string, body: string, key?: string,
): Promise<Delivery> {
  const db = ctx.db;
  const now = Date.now();
  const row = transaction(db, () => {
    const inserted = db.prepare(`
      INSERT INTO mail (sender, recipient, kind, body, dedupe_key, created_ms)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(sender, dedupe_key) DO NOTHING
    `).run(from, to, kind, body, key ?? null, now);
    if (inserted.changes === 1) {
      const id = Number(inserted.lastInsertRowid);
      db.prepare(`INSERT INTO events (workflow_id, seq, ts_ms, kind, payload_json)
                  VALUES (?, 1, ?, 'mail_sent', ?)`)
        .run(`mail:${id}`, now, JSON.stringify({ id, from, to, kind }));
      return { id, created: true, conflict: false, timestamp: now };
    }
    const existing = db.prepare(`
      SELECT id, recipient, kind, body, created_ms FROM mail WHERE sender = ? AND dedupe_key = ?
    `).get(from, key ?? null)!;
    return {
      id: Number(existing.id),
      created: false,
      conflict: existing.recipient !== to || existing.kind !== kind || existing.body !== body,
      timestamp: Number(existing.created_ms),
    };
  });
  const { id, created } = row;
  if (row.conflict) throw new RpcError("conflict", `dedupe_key already used for a different mail (id ${id})`);
  storage(() => mirror(ctx.runsDir, id, from, to, kind, body, row.timestamp));
  let signalled = false;
  if (created) {
    for (const workflow of [`${WORKER_PREFIX}${to}`, to]) {
      if (ctx.supervisor?.isRunning(workflow)) {
        try {
          ctx.supervisor.signal(workflow, "mail", "mail", { id, from, kind });
          signalled = true;
        } catch {
          // Mail remains in the inbox.
        }
      }
    }
    if (kind === "escalate" || kind === "blocked") {
      await notifyOrTrace(ctx, from, `${kind} mail to ${to}`, `quaqua mail: ${kind}`, `${from} -> ${to}: ${kind}`);
    }
    if (!signalled) await wakeIdle(ctx, to, from, kind);
  }
  return { id, created, signalled };
}

async function wakeIdle(ctx: DaemonCtx, to: string, from: string, kind: string): Promise<void> {
  if (to === "cos") return;
  try {
    const reply = await ctx.herdr.agentGet(to);
    if (!reply.ok) return;
    const status: unknown = JSON.parse(reply.body)?.result?.agent?.agent_status;
    if (status === "idle" || status === "done") {
      const line = `quaqua: new ${kind} mail from ${from}; read your inbox`.replace(/[\r\n]/g, " ");
      await ctx.herdr.agentPrompt(to, line);
    }
  } catch {
    // Wakeups are best effort.
  }
}

const nonempty = (message: string) => message.trim() ? message : "no output";

async function notifyOrTrace(
  ctx: MailCtx, agent: string, state: string, title: string, body: string,
): Promise<void> {
  let why: string;
  try {
    const reply = await ctx.herdr.notificationShow(title, body, "request");
    why = nonempty(reply.body);
    if (reply.ok) {
      try {
        if (JSON.parse(reply.body)?.result?.shown === true) return;
        why = `not shown: ${why}`;
      } catch {
        why = `unreadable reply: ${why}`;
      }
    }
  } catch (err) {
    why = nonempty(err instanceof Error ? err.message : String(err));
  }
  const bounded = [...why.trim().replace(/\s+/gu, " ")].slice(0, 200).join("");
  await daemonMail(ctx, "cos", "state", `notification for ${agent} ${state} failed: ${bounded}`).catch(() => {});
}

export async function stateMail(
  ctx: MailCtx, agent: string, role: string, state: AgentState, detail: string,
): Promise<void> {
  const line = `${agent} (${role}) ${state}${detail}`;
  const result = await daemonMail(ctx, "cos", "state", line).catch(() => undefined);
  if (result?.created && state !== "done") {
    await notifyOrTrace(ctx, agent, state, `quaqua: ${agent} ${state}`, line);
  }
}

function cursorOf(db: DatabaseSync, who: string): number {
  return Number(db.prepare("SELECT mail_id FROM mail_cursor WHERE recipient = ?").get(who)?.mail_id ?? 0);
}

function advance(db: DatabaseSync, who: string, upto: number): void {
  db.prepare(`
    INSERT INTO mail_cursor (recipient, mail_id) VALUES (?, ?)
    ON CONFLICT(recipient) DO UPDATE SET mail_id = MAX(mail_id, excluded.mail_id)
  `).run(who, upto);
}

export function inbox(ctx: DaemonCtx, req: RpcRequest): JsonValue {
  const to = owner(ctx, req, "mail.inbox");
  const limitArg = arg(req.args, "limit");
  const limit = typeof limitArg === "number" && Number.isSafeInteger(limitArg)
    ? Math.min(MAX_PAGE, Math.max(1, limitArg)) : MAX_PAGE;
  const db = ctx.db;
  const mail = transaction(db, () => {
    const rows = db.prepare(`
      SELECT id, sender AS "from", kind, body, created_ms FROM mail
      WHERE recipient = ? AND id > ? ORDER BY id LIMIT ?
    `).all(to, cursorOf(db, to), limit);
    const last = rows.at(-1);
    if (arg(req.args, "advance") === true && last) advance(db, to, Number(last.id));
    return rows as { id: number; from: string; kind: string; body: string; created_ms: number }[];
  });
  return { to, mail };
}

export function ack(ctx: DaemonCtx, req: RpcRequest): JsonValue {
  const to = owner(ctx, req, "mail.ack");
  const upto = arg(req.args, "upto");
  if (typeof upto !== "number" || !Number.isSafeInteger(upto)) {
    throw new RpcError(BAD_REQUEST, "missing integer argument 'upto'");
  }
  const db = ctx.db;
  const cursor = transaction(db, () => {
    const newest = db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM mail WHERE recipient = ?").get(to);
    advance(db, to, Math.min(upto, Number(newest?.id ?? 0)));
    return cursorOf(db, to);
  });
  return { to, cursor };
}

export const workflowLive: LiveHook = (supervisor, store, workflow) => {
  const names = workflow.startsWith(WORKER_PREFIX) ? [workflow.slice(WORKER_PREFIX.length), workflow] : [workflow];
  for (const who of names) {
    try {
      const db = store.db;
      const row = db.prepare(`
        SELECT id, sender, kind, COUNT(*) OVER () AS pending FROM mail
        WHERE recipient = ? AND id > ? ORDER BY id DESC LIMIT 1
      `).get(who, cursorOf(db, who));
      if (row) supervisor.signal(workflow, "mail", "mail", {
        id: Number(row.id), from: String(row.sender), kind: String(row.kind), pending: Number(row.pending),
      });
    } catch {
      // A later restart can signal mail that has not been acked.
    }
  }
};

export function register(daemon: Pick<DaemonHost, "registerVerb"> & { onWorkflowLive?(hook: LiveHook): void }): void {
  daemon.onWorkflowLive?.(workflowLive);
  daemon.registerVerb("mail.send", send);
  daemon.registerVerb("mail.inbox", inbox);
  daemon.registerVerb("mail.ack", ack);
}

export const INSTALL: Install = (registry, daemon) => {
  registry.register(command);
  if (daemon) register(daemon);
};
