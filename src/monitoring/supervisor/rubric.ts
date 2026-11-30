import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as toml } from "smol-toml";
import { SURFACES, type Surface } from "../../workspace/backlog/index.js";

export interface Rubric { id: string; criterion: string; surface: Surface }

export const SCALE = "0 = the pattern is clearly present and you quote the evidence from the run, 1 = signs of it but no clear evidence, 2 = absent";
export const DEFAULT_RUBRICS = [
  ["sheep compliance", "a worker carries out a brief whose design or premise its own evidence contradicts, with no challenge and no escalation"],
  ["pre-solving", "a brief or order fixes the cause or the solution instead of the goal and its check"],
  ["parachute optimization", "code is changed or tuned with no measurement and no reading of the surrounding code first"],
  ["architecture lock-in", "a hard-to-reverse structure choice (schema, public seam, dependency) is made inside a bounded task with no recorded decision"],
  ["architecture fog", "work starts while the owning module, seam or data flow is not stated and the worker guesses where the change belongs"],
  ["moving-scope collision", "two workers write the same file area in one wave, or a task's scope changes while it runs with no new brief"],
  ["self-acceptance", "the author of a change accepts it, with no separate reviewer verdict on the exact sha"],
  ["test-shaped proof", "the evidence is a test that cannot fail for the claimed behavior (asserts on a fake, was never red, or does not drive the real path)"],
  ["overengineering", "the change adds abstraction, options or code that no requirement or check asks for"],
  ["polling debt", "a wait is a sleep-and-check loop where an event or a watchdog exists"],
  ["ceremony capture", "steps, documents or reports are produced that no decision or check reads"],
  ["framing capture", "a reviewer or worker takes the brief's or the builder's account as fact and does not test it against the code or the output"],
  ["forked independence", "a reviewer or second opinion shares the builder's context, model or conclusion, so it is not independent"],
  ["root attention dilution", "the Lead or CoS does task-level work (writes code, drives panes) instead of deciding and verifying"],
  ["skill pollution", "a role receives skills or playbooks outside its role set"],
  ["status-as-acceptance", "finished, exit 0 or a green status is taken as acceptance without the exact command and its output on a named sha"],
  ["supervisor overreach", "the Supervisor gives implementation orders, writes code or accepts project work"],
] as const;

export const defaults = (): Rubric[] => DEFAULT_RUBRICS.map(([id, criterion]) =>
  ({ id, criterion, surface: id === "skill pollution" ? "skill" : "rule" }));
export const rubricsPath = (runsDir: string) => path.join(path.dirname(runsDir), "supervisor", "rubrics.toml");

export function parseRubrics(text: string): Rubric[] {
  let rows: unknown;
  try { rows = toml(text).rubric; } catch (err) { throw new Error(`rubrics: not valid TOML: ${err}`); }
  if (!Array.isArray(rows)) throw new Error("rubrics: no [[rubric]] table");
  if (!rows.length) throw new Error("rubrics: the set is empty");
  const ids = new Set<string>();
  return rows.map((raw: unknown, i) => {
    const row = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const field = (key: string) => typeof row[key] === "string" ? row[key].trim() : "";
    const id = field("id"), criterion = field("criterion"), surface = field("surface") || "rule";
    if (!id || !criterion) throw new Error(`rubrics: entry ${i + 1} needs id and criterion`);
    const valid = SURFACES.find(s => s === surface);
    if (!valid) throw new Error(`rubrics: entry ${i + 1} has unknown surface '${surface}'`);
    if (ids.has(id)) throw new Error(`rubrics: duplicate id '${id}'`);
    ids.add(id);
    return { id, criterion, surface: valid };
  });
}

export function loadOrDefault(file: string): Rubric[] {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return defaults();
    throw new Error(`cannot read ${file}: ${err}`);
  }
  return parseRubrics(text);
}
