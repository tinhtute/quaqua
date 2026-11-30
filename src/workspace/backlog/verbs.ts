import { refuse } from "../../governance/authority/policy.js";
import { CliError, rpcCall, type Install } from "../../cli/index.js";
import { identified, isCos } from "../../daemon/caller.js";
import { BAD_REQUEST, RpcError, type JsonValue } from "../../core/rpc/index.js";
import { BacklogError, decide, taskFromProposal } from "./index.js";

export const LIST = "backlog.list";
export const DECIDE = "backlog.decide";
const flags = { "--note": "note", "--title": "title", "--kind": "kind", "--disposition": "disposition" } as const;
const statuses = ["open", "approved", "rejected"];
const dispositions = ["engineer", "architect", "reviewer", "scout"];
const usage = "usage: quaqua backlog list [open|approved|rejected] | decide <id> approve|reject [--note TEXT] [--title TEXT] [--kind K] [--disposition D]";
const object = (v: JsonValue | undefined): Record<string, JsonValue> => v && typeof v === "object" && !Array.isArray(v) ? v : {};
const bad = (message: string): RpcError => new RpcError(BAD_REQUEST, message);

export const install: Install = (registry, daemon) => {
  registry.register({
    name: "backlog", help: usage.slice("usage: quaqua ".length),
    run: async (env, args) => {
      if (args[0] === "list" && args.length <= 2) {
        const { proposals } = object(await rpcCall(env, LIST, args[1] === undefined ? {} : { status: args[1] }));
        return ["id\tloop\tkind\trisk\tsurface\tstatus\ttask",
          ...(Array.isArray(proposals) ? proposals : []).map((p) =>
            ["id", "loop", "kind", "risk", "surface", "status", "task_id"].map(k => object(p)[k] ?? "-").join("\t")),
        ].join("\n");
      }
      if (args[0] !== "decide" || !args[1] || !/^[+-]?\d+$/.test(args[1]) || !args[2]) {
        throw new CliError(2, usage);
      }
      const id = Number(args[1]);
      if (!Number.isSafeInteger(id)) throw new CliError(2, usage);
      const body: Record<string, JsonValue> = { id, verdict: args[2] };
      for (let i = 3; i < args.length; i += 2) {
        const flag = args[i] as keyof typeof flags;
        const value = args[i + 1];
        if (!Object.hasOwn(flags, flag) || value === undefined) throw new CliError(2, usage);
        body[flags[flag]] = value;
      }
      const { status, task_id: taskId } = object(await rpcCall(env, DECIDE, body));
      return `proposal ${id} ${status ?? ""}${typeof taskId === "number" ? `, task ${taskId}` : ""}`;
    },
  });
  daemon?.registerVerb(LIST, ({ db }, req) => {
    const s = object(req.args).status;
    const status = typeof s === "string" ? s : null;
    if (status !== null && !statuses.includes(status)) throw bad("status must be open, approved or rejected");
    const proposals = db.prepare(
      "SELECT p.id, p.loop, t.kind, p.risk, p.status, t.id AS task_id, p.surface FROM proposal p " +
      "LEFT JOIN task t ON t.id = (SELECT MIN(id) FROM task WHERE proposal_id = p.id) " +
      "WHERE (? IS NULL OR p.status = ?) ORDER BY p.id",
    ).all(status, status) as JsonValue;
    return { proposals };
  });
  daemon?.registerVerb(DECIDE, ({ db }, req) => {
    if (!isCos(req)) {
      const who = identified(req) ?? "unknown";
      const why = "only the CoS records a backlog verdict";
      try { refuse(db, who, DECIDE, DECIDE, why); } catch { /* still refuse */ }
      throw new RpcError("refused", `${who} -> ${DECIDE}: ${why}`);
    }
    const a = object(req.args);
    const { id, verdict } = a;
    if (typeof id !== "number" || !Number.isSafeInteger(id)) throw bad("missing integer argument 'id'");
    if (verdict !== "approve" && verdict !== "reject") throw bad("verdict must be approve or reject");
    const s = (k: string) => typeof a[k] === "string" && a[k].trim() ? a[k] : null;
    const disposition = s("disposition") ?? "engineer";
    if (!dispositions.includes(disposition)) throw bad(`disposition must be one of ${JSON.stringify(dispositions)}`);
    const kind = s("kind");
    if (kind !== null && !db.prepare("SELECT 1 FROM kind WHERE name = ?").get(kind)) throw bad(`no kind '${kind}'`);
    const now = Date.now();
    try {
      const approve = verdict === "approve";
      decide(db, id, "cos", approve, s("note"), now);
      let taskId: number | null = null;
      if (approve) {
        const obs = db.prepare("SELECT observation FROM proposal WHERE id = ?").get(id)?.observation;
        const first = typeof obs === "string" ? obs.split("\n", 1)[0]?.trim() : null;
        const title = s("title") ?? (first ? [...first].slice(0, 120).join("") : `proposal ${id}`);
        taskId = taskFromProposal(db, id, title, disposition, kind, now);
      }
      return { id, status: approve ? "approved" : "rejected", task_id: taskId };
    } catch (err) {
      if (err instanceof BacklogError) throw new RpcError(err.kind === "missing" ? BAD_REQUEST : "refused", err.message);
      throw err;
    }
  });
};
