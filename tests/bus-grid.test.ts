import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { refusals } from "../src/governance/authority/policy.js";
import { ack, inbox, mail, send, stateMail, workflowLive } from "../src/workspace/bus/index.js";
import { Store } from "../src/daemon/store.js";
import { Supervisor } from "../src/daemon/supervisor.js";
import type { FullDaemonCtx } from "../src/daemon/types.js";
import { acquire, arrangeFiltered, HerdrPanes, reconcile, reconcileArgs, takeGridLock } from "../src/orchestration/grid/index.js";
import { FakeHerdr, Reply, Verb } from "../src/orchestration/herdr/index.js";
import { TestWorkspace } from "./testkit/index.js";

let ws: TestWorkspace;
let store: Store;
let ctx: FullDaemonCtx;
let herdr: FakeHerdr;

beforeEach(() => {
  ws = new TestWorkspace("t8-bus-grid");
  store = Store.open(ws.dbPath());
  herdr = new FakeHerdr();
  ctx = {
    runsDir: ws.runsDir(), socket: "", db: store.db, store, supervisor: new Supervisor(store, new Map()), herdr,
    requestShutdown() {}, watchAgent() {}, watchReport() {},
  };
});

afterEach(() => {
  store.close();
  ws.cleanup();
});

function seedMail(): void {
  ctx.db.exec(`
    INSERT INTO agent (name, role, started_ms) VALUES ('cos', 'cos', 0), ('demo-lead', 'lead', 0);
    INSERT INTO topology_edge VALUES ('lead', 'cos', 'report'), ('cos', 'lead', 'mail');
  `);
}

describe("mail", () => {
  it("journals once, repairs the Markdown copy on retry, and refuses different content for the same key", async () => {
    seedMail();
    const req = {
      verb: "mail.send", caller: "demo-lead",
      args: { to: "cos", body: "## body\n<!-- msg_key: fake -->", dedupe_key: "same" },
    };
    const first = await send(ctx, req) as { id: number; created: boolean };
    expect(first).toMatchObject({ created: true, signalled: false });
    expect(ctx.db.prepare("SELECT COUNT(*) AS count FROM events WHERE kind = 'mail_sent'").get()?.count).toBe(1);
    const mirror = join(ctx.runsDir, "demo-lead.inbox.md");
    expect(readFileSync(mirror, "utf8")).toContain("\\## body\n\\<!-- msg_key: fake -->");
    writeFileSync(mirror, "");
    expect(await send(ctx, req)).toMatchObject({ id: first.id, created: false });
    await send(ctx, req);
    expect(readFileSync(mirror, "utf8").match(/<!-- msg_key: mail:/g)).toHaveLength(1);
    await expect(send(ctx, { ...req, args: { ...req.args, body: "different" } })).rejects.toMatchObject({ code: "conflict" });
  });

  it("rolls back the mail row if its journal event cannot be inserted", async () => {
    seedMail();
    ctx.db.exec(`CREATE TRIGGER fail_mail BEFORE INSERT ON events WHEN NEW.kind = 'mail_sent'
      BEGIN SELECT RAISE(ABORT, 'journal down'); END;`);
    await expect(send(ctx, { verb: "mail.send", caller: "cos", args: { to: "demo-lead", body: "x" } }))
      .rejects.toMatchObject({ code: "internal" });
    expect(ctx.db.prepare("SELECT * FROM mail").all()).toEqual([]);
  });

  it("doesn't deliver an unauthorized edge or acknowledge someone else's mailbox", async () => {
    seedMail();
    await expect(send(ctx, { verb: "mail.send", caller: "ghost", args: { to: "cos", body: "x" } }))
      .rejects.toMatchObject({ code: "refused" });
    expect(() => ack(ctx, { verb: "mail.ack", caller: "demo-lead", args: { to: "cos", upto: 1 } })).toThrow(/own mailbox/);
    expect(refusals(ctx.db).map((r) => r.edge)).toEqual(["mail", "mail.ack"]);
    expect(ctx.db.prepare("SELECT * FROM mail").all()).toEqual([]);
  });

  it("peeks, advances a bounded page, and clamps an oversized ack to existing mail", async () => {
    seedMail();
    const put = (body: string) => send(ctx, { verb: "mail.send", caller: "cos", args: { to: "demo-lead", body } });
    const mailbox = { verb: "mail.inbox", caller: "demo-lead" };
    const first = await put("one") as { id: number };
    const second = await put("two") as { id: number };
    expect(inbox(ctx, { ...mailbox, args: { limit: 1 } })).toMatchObject({ mail: [{ body: "one" }] });
    expect(inbox(ctx, { ...mailbox, args: { limit: 1, advance: true } })).toMatchObject({ mail: [{ body: "one" }] });
    expect(inbox(ctx, mailbox)).toMatchObject({ mail: [{ body: "two" }] });
    expect(ack(ctx, { ...mailbox, verb: "mail.ack", args: { upto: 9000 } })).toEqual({ to: "demo-lead", cursor: second.id });
    expect(ack(ctx, { ...mailbox, verb: "mail.ack", args: { upto: first.id } })).toEqual({ to: "demo-lead", cursor: second.id });
    await put("three");
    expect(inbox(ctx, mailbox)).toMatchObject({ mail: [{ body: "three" }] });
  });

  it("signals live recipients, replays pending mail, and wakes an idle agent only without a workflow", async () => {
    seedMail();
    const put = (body: string) => send(ctx, { verb: "mail.send", caller: "cos", args: { to: "demo-lead", body } });
    await herdr.agentStart("demo-lead", "claude", herdr.seedPane("demo"), 100);
    herdr.setReply(Verb.Get, Reply.ok(JSON.stringify({ result: { agent: { agent_status: "idle" } } })));
    const first = await put("one") as { id: number; signalled: boolean };
    expect(first.signalled).toBe(false);
    expect(herdr.prompts()).toEqual([["demo-lead", "quaqua: new note mail from cos; read your inbox"]]);
    const signal = vi.spyOn(ctx.supervisor, "signal").mockImplementation(() => {});
    workflowLive(ctx.supervisor, store, "worker:demo-lead");
    expect(signal).toHaveBeenLastCalledWith("worker:demo-lead", "mail", "mail", {
      id: first.id, from: "cos", kind: "note", pending: 1,
    });
    vi.spyOn(ctx.supervisor, "isRunning").mockImplementation((id) => id === "worker:demo-lead");
    expect(await put("two")).toMatchObject({ signalled: true });
    expect(herdr.prompts()).toHaveLength(1);
  });

  it("records state transitions and traces failed notifications without notifying twice", async () => {
    herdr.setReply(Verb.NotificationShow, Reply.ok('{"result":{"shown":false}}'));
    await stateMail(ctx, "peer-1", "peer", "blocked", "");
    await stateMail(ctx, "peer-1", "peer", "done", "");
    const rows = ctx.db.prepare("SELECT body FROM mail ORDER BY id").all().map((r) => r.body);
    expect(rows).toEqual([
      "peer-1 (peer) blocked", 'notification for peer-1 blocked failed: not shown: {"result":{"shown":false}}',
      "peer-1 (peer) done",
    ]);
  });

  it("parses stdin, deterministic dedupe keys, explicit IDs, and refuses forged senders", async () => {
    const rpc = vi.fn<typeof import("../src/cli/index.js").rpcCall>().mockResolvedValue({ id: 1, created: false });
    const argv = ["send", "--to", "cos", "--kind", "note", "--body-file", "-"];
    const input = async () => "tiếng Việt";
    const env = { runsDir: ws.runsDir() };
    expect(await mail(env, argv, input, rpc)).toBe("mail id=1 duplicate");
    await mail(env, argv, input, rpc);
    expect(rpc.mock.calls[0]).toEqual(rpc.mock.calls[1]);
    await mail(env, [...argv, "--client-id", "explicit", "--body", "override"], input, rpc);
    expect(rpc.mock.calls[2]?.[2]).toMatchObject({ dedupe_key: "explicit", body: "override" });
    await expect(mail(env, [...argv, "--from", "cos"], input, rpc)).rejects.toMatchObject({ code: 2 });
  });
});

describe("grid", () => {
  it("serializes concurrent claims, fills a four-pane grid, and opens overflow", async () => {
    const ops = new HerdrPanes(herdr);
    const scope = { farm: "mine", owner: "demo-lead" };
    const ids = await Promise.all(Array.from({ length: 5 }, () => acquire(ops, "demo", scope, ws.runsDir())));
    expect(new Set(ids).size).toBe(5);
    const panes = await ops.panes();
    expect(panes.map((p) => p.tab)).toEqual([
      "demo-workers", "demo-workers", "demo-workers", "demo-workers", "demo-workers-2",
    ]);
    expect(panes.every((p) => p.role === "worker" && p.owner === scope.owner)).toBe(true);
    expect(herdr.getSplits()).toEqual([[ids[0], "right"], [ids[1], "down"], [ids[0], "down"]]);
  });

  it("drops an exclusive lock after release and accepts Herdr's empty mutation reply", async () => {
    const lock = await takeGridLock(ws.runsDir());
    try {
      await expect(takeGridLock(ws.runsDir(), undefined, 0)).rejects.toThrow("grid lock busy");
    } finally {
      lock.release();
    }
    (await takeGridLock(ws.runsDir(), undefined, 0)).release();
    herdr.setReply(Verb.PaneReportMetadata, Reply.ok(""));
    await expect(new HerdrPanes(herdr).claim("pane", {})).resolves.toBeUndefined();
  });

  it("only closes recorded, ended, in-scope panes; both filters narrow", async () => {
    const done = herdr.seedPane("workers");
    const active = herdr.seedPane("workers");
    const foreign = herdr.seedPane("workers", undefined, [["grid_farm", "other"]]);
    const unknown = herdr.seedPane("workers");
    const add = ctx.db.prepare("INSERT INTO agent (name, role, started_ms, ended_ms, pane_id) VALUES (?, 'peer', 0, ?, ?)");
    add.run("done", 1, done);
    add.run("old", 1, active);
    add.run("live", null, active);
    add.run("foreign", 1, foreign);
    const ops = new HerdrPanes(herdr);
    expect(await reconcile(ops, ctx.db, { farm: "mine" }, { only: ["done"], tab: "workers-2" })).toEqual([]);
    expect(await reconcile(ops, ctx.db, { farm: "mine" }, { only: ["done", "foreign"], tab: "workers" }))
      .toEqual([{ kind: "close", id: done }]);
    expect((await ops.panes()).map((p) => p.id)).toEqual([active, foreign, unknown]);
    expect(reconcileArgs(["--only=a, b", "--only", "c", "--tab=x=y"])).toEqual({ only: ["a", "b", "c"], tab: "x=y" });
    expect(() => reconcileArgs(["--tab="])).toThrow("non-empty");
  });

  it("moves leads before workers, defers working panes, and persists changed live pane IDs", async () => {
    const lead = herdr.seedPane("holding", undefined, [
      ["grid_role", "lead"], ["grid_tab", "lead"], ["grid_group", "demo"],
    ]);
    const worker = herdr.seedPane("holding", undefined, [
      ["grid_role", "worker"], ["grid_tab", "workers"], ["grid_owner", "demo-lead"],
    ]);
    const deferred = herdr.seedPane("holding", undefined, [
      ["grid_role", "worker"], ["grid_tab", "workers"], ["grid_owner", "demo-lead"],
    ]);
    const add = ctx.db.prepare("INSERT INTO agent (name, role, started_ms, pane_id) VALUES (?, ?, 0, ?)");
    add.run("demo-lead", "lead", lead);
    add.run("demo-peer", "peer", worker);
    add.run("demo-busy", "peer", deferred);
    const ops = new HerdrPanes(herdr);
    const panes = ops.panes.bind(ops);
    const move = ops.movePane.bind(ops);
    const moved = new Set<string>();
    vi.spyOn(ops, "movePane").mockImplementation(async (id, dest) => {
      await move(id, dest);
      moved.add(id);
      return `${id}-moved`;
    });
    vi.spyOn(ops, "panes").mockImplementation(async () => (await panes()).map((pane) => ({
      ...pane,
      id: moved.has(pane.id) ? `${pane.id}-moved` : pane.id,
      status: pane.id === deferred ? "working" : pane.status,
    })));
    const result = await arrangeFiltered(ops, ctx.db, {});
    expect(result.moved.map(([before]) => before)).toEqual([lead, worker]);
    expect(result.deferred).toEqual([deferred]);
    expect(result.unplaced).toEqual([]);
    const changes = new Map(result.moved);
    expect(changes.get(lead)).not.toBe(lead);
    expect(ctx.db.prepare("SELECT pane_id FROM agent WHERE name = 'demo-lead'").get()?.pane_id).toBe(changes.get(lead));
  });
});
