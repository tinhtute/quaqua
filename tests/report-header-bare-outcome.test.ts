import { describe, expect, it } from "bun:test";
import { reportAsk } from "../src/orchestration/task/report_contract.js";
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

  it("asks for the exact line-1 form in the prompt the engine sends a worker", () => {
    const body = composePromptBody("w1", "do X");
    expect(body).toContain("must read exactly `Outcome: <word>`");
    expect(body).toContain("never the word alone");
    expect(body).toContain("\nOutcome: COMPLETE | NO_CHANGES | BLOCKED | DISPUTED | REOPEN_REQUEST | DEPENDENCY_REQUEST");
    expect(body.split("\n").find((line) => line.startsWith("Outcome:"))).toContain("(first line, column 1)");
    expect(reportAsk("w1")).toContain("runs/w1.md");
  });
});
