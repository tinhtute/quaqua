export const VERDICT_FIELD = "Verdict:";
export const OUTCOME_FIELD = "Outcome:";
export const LESSONS_HEADING = "Lessons";
export const OUTCOME_VALUES = [
  "COMPLETE", "NO_CHANGES", "BLOCKED", "DISPUTED", "REOPEN_REQUEST", "DEPENDENCY_REQUEST",
] as const;
export const VERDICT_CLEAN = "clean";
export const VERDICT_FINDINGS = "findings";
export const CHALLENGE_HEADING = "## Challenge";

export function verdictAsk(): string {
  return `End with exactly one line: '${VERDICT_FIELD} ${VERDICT_CLEAN}' or '${VERDICT_FIELD} <N> ${VERDICT_FINDINGS}'`;
}

export function reportSkeleton(): string {
  return `${OUTCOME_FIELD} ${OUTCOME_VALUES.join(" | ")}   (first line, column 1)
## Changes
<what changed>
## Verify
<test command + result>
## Risks
<risks, or none>
## ${LESSONS_HEADING}
<at most 2 lines, or none>   (last heading)`;
}

export function reportAsk(name: string): string {
  return `When done, write a report shaped exactly like this skeleton to a temp file and rename it to ~/quaqua/runs/${name}.md (publish it atomically, never a partial file); reply only the path. `
    + "Line 1 is the header and must read exactly `Outcome: <word>` — the field name `Outcome:` at column 1, a colon, then one word from the list, never the word alone.\n"
    + `${reportSkeleton()}`;
}

export function verdictLine(text: string): string | undefined {
  return text.split(/\r?\n/).map((line) => line.trim()).findLast(
    (line) => line.startsWith(VERDICT_FIELD) || line.startsWith(VERDICT_FIELD.toLowerCase()),
  );
}

const NO_DISPUTE = new Set(["none", "n/a", "nothing", "no challenge", "no challenges", "no dispute", "nothing disputed"]);
const CONTRAST = new Set([
  "but", "however", "except", "although", "though", "yet", "wrong", "missing", "not", "no",
  "false", "fails", "failed", "mismatch",
]);

function isTopHeading(line: string): boolean {
  return /^#{1,2}(?:\s|$)/u.test(line.trimStart());
}

export function disputes(text: string): boolean {
  const lines = text.split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    if (!line.trimStart().startsWith(CHALLENGE_HEADING)) continue;
    let end = i + 1;
    while (end < lines.length && !isTopHeading(lines[end]!)) end++;
    const body = lines.slice(i + 1, end).join("\n").trim();
    if (!body) continue;
    const split = body.search(/[.!\n]/u);
    const first = (split < 0 ? body : body.slice(0, split))
      .replace(/^[^\p{L}\p{N}/]+|[^\p{L}\p{N}/]+$/gu, "").toLowerCase();
    const tail = split < 0 ? "" : body.slice(split + 1);
    if (!NO_DISPUTE.has(first) || tail.toLowerCase().split(/[^\p{L}\p{N}']+/u)
      .some((word) => CONTRAST.has(word) || word.endsWith("n't"))) return true;
  }
  return false;
}

const OUTCOME_WORDS: ReadonlySet<string> = new Set(OUTCOME_VALUES);

/**
 * A field tail the contract accepts, as written: an outcome word, or the spaced NO_CHANGES the
 * outcome judge already normalised (`Outcome: no changes`, any case). Any other value is undefined.
 */
function outcomeValue(tail: string): string | undefined {
  const value = tail.trim();
  if (OUTCOME_WORDS.has(value.split(/\s+/u)[0] ?? "")) return value;
  return value.split(/\s+/u).join("_").toUpperCase() === "NO_CHANGES" ? value : undefined;
}

/**
 * The line that declares a report's outcome, in either accepted shape: line 1 being exactly one word
 * from OUTCOME_VALUES at column 1 — a worker who writes the bare word (`COMPLETE`) instead of the
 * field form — or the first `Outcome: <word>` field at column 1. Line 1 keeps its leading space and
 * BOM (`   BLOCKED`, `\uFEFFCOMPLETE`) and only its trailing space is trimmed, so the bare word is
 * column 1 or nothing; a later field still declares the outcome when line 1 declares none.
 */
export function outcomeSource(text: string): string | undefined {
  const all = text.split(/\r?\n/);
  const bare = (all[0] ?? "").trimEnd();
  if (OUTCOME_WORDS.has(bare)) return bare;
  return all.find((line) => line.startsWith(OUTCOME_FIELD)
    && outcomeValue(line.slice(OUTCOME_FIELD.length)) !== undefined);
}

/**
 * The outcome a report declares, read from {@link outcomeSource}: line 1's bare word, or the field's
 * tail as written (so `Outcome: no   changes` reaches the judge that normalises it). Undefined when
 * neither shape carries a value the contract accepts.
 */
export function outcomeWord(text: string): string | undefined {
  const line = outcomeSource(text);
  if (line === undefined) return undefined;
  return line.startsWith(OUTCOME_FIELD) ? outcomeValue(line.slice(OUTCOME_FIELD.length)) : line;
}

export function wellFormed(text: string): boolean {
  return verdictLine(text) !== undefined || outcomeWord(text) !== undefined;
}

const clip = (text: string): string => text.length > 80 ? `${text.slice(0, 79)}…` : text;

/** The diagnostic a refused report reaches its caller with: the path, the rule it broke, the next action. */
export function reportRefusal(input: { name: string; report: string; text: string }): string {
  const first = input.text.split(/\r?\n/).find((line) => line.trim() !== "")?.trim();
  const found = first === undefined ? "an empty file" : `first line '${clip(first)}'`;
  return `report ${input.report} has ${found}, not the required Outcome line; `
    + `rule (report skeleton, first line at column 1): '${reportSkeleton().split("\n")[0]!}'; `
    + `next: rewrite line 1 of ${input.report} in that form, then re-read it with `
    + `\`worker prompt ${input.name} --resume\` — a refused report is not a finished run`;
}

export function parseVerdict(text: string): number {
  const line = verdictLine(text);
  if (line === undefined) {
    throw new Error(`review report has no '${VERDICT_FIELD} ${VERDICT_CLEAN} | <N> ${VERDICT_FINDINGS}' line`);
  }
  const rest = line.slice(VERDICT_FIELD.length).trim();
  if (rest.toLowerCase() === VERDICT_CLEAN) return 0;
  const words = rest.split(/\s+/u);
  if (words.length === 2 && /^\+?[0-9]+$/u.test(words[0]!)) {
    const count = Number(words[0]);
    const noun = words[1]!.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
    if (count <= 0xffff_ffff && (noun === VERDICT_FINDINGS || noun === VERDICT_FINDINGS.slice(0, -1))) return count;
  }
  throw new Error(`unparseable verdict line '${line}'`);
}
