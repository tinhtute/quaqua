import path from "node:path";

export const EXPIRY_DAYS = 14;
export const storePath = (root: string) => path.join(root, "reports", "auditor-acks.tsv");

export function findingId(line: string): string {
  const stable = line.replace(/(?<=:)\d+(?=:)|(?<![A-Za-z0-9_./#-])\d+(?= [A-Za-z]|x\/)/g, "");
  let hash = 0x811c9dc5;
  for (const b of Buffer.from(stable)) hash = Math.imul(hash ^ b, 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function isReportOnly(line: string): boolean {
  return !line.startsWith("- mail #") && !["herdr", "live worker", "lost momentum"].some(s => line.includes(s));
}

type Row = { seen: number; acked: boolean };
function parse(store: string): Map<string, Row> {
  const rows = new Map<string, Row>();
  for (const line of store.split(/\r?\n/)) {
    const [id, date, state] = line.split("\t");
    if (id !== undefined && date && /^\d+$/.test(date) && !rows.has(id)) {
      rows.set(id, { seen: Number(date), acked: state === "ack" });
    }
  }
  return rows;
}
const render = (rows: Map<string, Row>) => [...rows].map(([id, row]) => `${id}\t${row.seen}\t${row.acked ? "ack" : "seen"}\n`).join("");

export function apply(flags: readonly string[], store: string, nowSecs: number): [string[], string] {
  const old = parse(store);
  const current = new Map<string, Row>();
  const kept = flags.filter(flag => {
    if (!isReportOnly(flag)) return true;
    const id = findingId(flag);
    const row = old.get(id) ?? { seen: nowSecs, acked: false };
    current.set(id, row);
    return !row.acked && nowSecs - row.seen <= EXPIRY_DAYS * 86_400;
  });
  return [kept, render(current)];
}

export function ack(store: string, id: string): string | null {
  const rows = parse(store);
  const row = rows.get(id);
  if (!row) return null;
  row.acked = true;
  return render(rows);
}
