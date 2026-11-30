import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function mirror(
  runsDir: string, id: number, from: string, to: string, kind: string, body: string, nowMs: number,
): void {
  if (to !== "cos" || !from.endsWith("-lead")) return;
  if (/[\\/]/u.test(from)) throw new Error("invalid Lead inbox filename");
  const path = join(runsDir, `${from}.inbox.md`);
  const marker = `<!-- msg_key: mail:${id} -->`;
  let existing = "";
  try {
    existing = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (existing.split("\n").some((line) => line.trim() === marker)) return;

  const lines = body.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const escaped = lines.map((line, i) => {
    if (i < lines.length - 1 || body.endsWith("\n")) line = line.replace(/\r$/, "");
    return /^(?:\\)*(?:## |<!--)/.test(line) ? `\\${line}` : line;
  }).join("\n");
  const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
  const date = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z");
  const label = kind.replace(/[\r\n]/g, " ");
  appendFileSync(path, `${prefix}## ${date} ${from} ${label}\n${marker}\n<!-- to: ${to} -->\n${escaped}\n`, {
    mode: 0o600,
  });
}
