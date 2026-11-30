import { join } from "node:path";
import { today } from "./journal.js";
import { compute, fillOf, renderBlock } from "./situation.js";
import { redact, Scope } from "./threat.js";
import { chars, lines, readText, trim } from "./text.js";

export const STANDING_BUDGET = 8000;
export const STANDING_HEADER = "# Standing context";

const INDEX = "projects/INDEX.md";
const SECTIONS = [
  ["persona", "identity.md"],
  ["owner", "USER.md"],
  ["rules", "memory/rules.md"],
  ["projects", INDEX],
] as const;

export function renderStanding(root: string, nowMs = Date.now(), date = today()): string {
  const sections = SECTIONS.flatMap(([title, path]) => {
    const body = readText(join(root, path));
    if (body === undefined || !trim(body) ||
        (path === "USER.md" && lines(body).map(trim).find(Boolean) === "# <Owner name>")) return [];
    const fill = fillOf(path, body);
    return [{
      path,
      render: "## " + title + " — " + path + (fill ? " " + fill.header() : "") +
        "\n" + redact(trim(body), Scope.Context) + "\n",
    }];
  });
  if (!sections.length) return "";
  const now = renderBlock(compute(root, nowMs, date));
  const head = STANDING_HEADER +
    " (rendered at session start from the files named in each header; these outrank the global persona)\n\n";
  const parts = sections.map((section) => section.render);
  if (chars(head) + parts.reduce((n, p) => n + chars(p) + 1, 0) + chars(now) > STANDING_BUDGET) {
    const i = sections.findIndex((section) => section.path === INDEX);
    if (i !== -1) parts[i] = "## projects — " + INDEX + "\nread " + INDEX + "\n";
  }
  let out = head + parts.join("\n");
  const n = chars(out) + 1 + chars(now);
  if (n > STANDING_BUDGET) {
    out += "\n(standing block " + n + " chars, over the " + STANDING_BUDGET +
      " budget: shorten identity.md, USER.md or memory/rules.md)\n";
  }
  return out + "\n" + now;
}
