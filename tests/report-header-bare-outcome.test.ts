import { describe, expect, it } from "bun:test";
import { outcomeWord, reportAsk } from "../src/orchestration/task/report_contract.js";
import { composePromptBody, decide, Exit, reportWellFormed } from "../src/orchestration/task/prompt.js";
import { judgeWorkerReport, outcomeOf } from "../src/orchestration/task/worker_flow.js";

// The four line-1 shapes four pi workers wrote on 2026-11-19 in the mina repo: a bare outcome word
// instead of the `Outcome: <word>` header. Each was refused with exit 6 and the CoS rewrote line 1
// by hand and resumed the worker, though the bodies were otherwise well formed.
const BODY = `## Changes
one guard in report_contract.ts
## Verify
bun test tests
## Risks
none
## Lessons
none
`;
const sha = "0123abc4567def890123abc4567def890123abcd";
const REFUSED_TODAY = [
  ["COMPLETE", "sude-mina-a"],
  ["COMPLETE", "sude-mina-b"],
  ["COMPLETE", "sude-mina-c"],
  ["DEPENDENCY_REQUEST", "sude-mina-d"],
] as const;
const observation = { elapsedSec: 2, budgetSec: 600, sinceChangeSec: 0, idleSec: 0 };

describe("report header: a bare outcome word on line 1", () => {
  it.each(REFUSED_TODAY)("accepts %s as %s's header", (word) => {
    const text = `${word}\n${BODY}`;
    expect(text.split("\n")[0]).toBe(word);
    expect(reportWellFormed(text)).toBe(true);
    expect(decide({ ...observation, report: text })).toBe(Exit.ReportReady);
  });

  it("still refuses a wrong word, an unknown word, and a first line with more than the word", () => {
    for (const text of [
      "MAYBE\n## Lessons\nnone\n",
      "DONE\n## Lessons\nnone\n",
      "COMPLETE — all tests pass\n## Lessons\nnone\n",
      "COMPL: COMPLETE\n## Lessons\nnone\n",
      "## Lessons\nnone\n",
      "",
    ]) expect(reportWellFormed(text)).toBe(false);
    expect(judgeWorkerReport("COMPLETED\n## Lessons\nnone\n").kind).toBe("Fail");
    expect(decide({ ...observation, report: "MAYBE\n## Lessons\nnone\n" })).toBe(Exit.MalformedReport);
  });

  it("routes the accepted bare word through the same outcome judge as the field form", () => {
    const verified = `Verified: unit-test-verified ${sha}`;
    const bare = judgeWorkerReport(`COMPLETE\n${verified}\n${BODY}`);
    const field = judgeWorkerReport(`Outcome: COMPLETE\n${verified}\n${BODY}`);
    expect(bare).toEqual(field);
    expect((bare as { output: { outcome: string } }).output.outcome).toBe("verified");
    expect(outcomeOf((judgeWorkerReport(`DEPENDENCY_REQUEST\n${BODY}`) as { code: number }).code))
      .toBe("dependency_request");
  });

  it("reads line 1 at column 1 only, and still reads it through CRLF", () => {
    // The rule is column 1: a leading space, a BOM or an indented field is not the header.
    expect(reportWellFormed("COMPLETE\r\n## Lessons\r\nnone\r\n")).toBe(true);
    expect(reportWellFormed("COMPLETE   \n## Lessons\nnone\n")).toBe(true);
    expect(reportWellFormed("   COMPLETE\n## Lessons\nnone\n")).toBe(false);
    expect(reportWellFormed("\uFEFFCOMPLETE\n## Lessons\nnone\n")).toBe(false);
    expect(reportWellFormed("   Outcome: COMPLETE\n## Lessons\nnone\n")).toBe(false);
    expect(outcomeWord("\uFEFFCOMPLETE\n## Lessons\nnone\n")).toBeUndefined();
    expect(outcomeWord("   COMPLETE\n## Lessons\nnone\n")).toBeUndefined();
    expect(decide({ ...observation, report: "   COMPLETE\n## Lessons\nnone\n" })).toBe(Exit.MalformedReport);
  });

  it("keeps the NO_CHANGES field the judge already spelled with a space", () => {
    // This commit widened the field branch too: `Outcome: no changes` used to be refused by the
    // gate while the outcome judge read it as no_changes. Both now read it, in any case.
    for (const text of ["Outcome: no changes\n## Lessons\nnone\n", "Outcome: No   Changes\n## Lessons\nnone\n"]) {
      expect(reportWellFormed(text)).toBe(true);
      expect(judgeWorkerReport(text)).toMatchObject({ kind: "Complete", output: { outcome: "no_changes" } });
    }
    expect(reportWellFormed("Outcome: done\n## Lessons\nnone\n")).toBe(false);
  });

  it("pins the order rule: line 1 beats a later field, and the first valid field beats an invalid one", () => {
    const verified = `Verified: unit-test-verified ${sha}`;
    // A bare line 1 wins, so a worker cannot overwrite its own header with a later field.
    expect(outcomeWord(`BLOCKED\nOutcome: COMPLETE\n${verified}\n`)).toBe("BLOCKED");
    expect(judgeWorkerReport(`BLOCKED\nOutcome: COMPLETE\n${verified}\n`)).toMatchObject({ kind: "Fail", code: 14 });
    // An invalid field is skipped rather than read: this probe used to reach code 13, now 14.
    expect(outcomeWord("Outcome: MAYBE\nOutcome: BLOCKED\n")).toBe("BLOCKED");
    expect(judgeWorkerReport("Outcome: MAYBE\nOutcome: BLOCKED\n## Lessons\nnone\n"))
      .toMatchObject({ kind: "Fail", code: 14 });
    expect(judgeWorkerReport("Outcome: MAYBE\n## Lessons\nnone\n")).toMatchObject({ kind: "Fail", code: 13 });
  });

  it("asks for the exact line-1 form in the prompt the engine sends a worker", () => {
    const body = composePromptBody("w1", "do X");
    expect(body).toContain("must read exactly `Outcome: <word>`");
    expect(body).toContain("never the word alone");
    expect(body).toContain("\nOutcome: COMPLETE | NO_CHANGES | BLOCKED | DISPUTED | REOPEN_REQUEST | DEPENDENCY_REQUEST");
    expect(body.split("\n").find((line) => line.startsWith("Outcome:"))).toContain("(first line, column 1)");
    expect(reportAsk("w1")).toContain("runs/w1.md");
  });
});
