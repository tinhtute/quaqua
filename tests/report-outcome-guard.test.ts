import { describe, expect, it } from "bun:test";
import * as contract from "../src/orchestration/task/report_contract.js";
import { OUTCOME_VALUES, reportSkeleton } from "../src/orchestration/task/report_contract.js";
import { decide, Exit, reportWellFormed } from "../src/orchestration/task/prompt.js";

// Reached through the module namespace so the dbf6ea54 baseline fails on the assertions below
// instead of failing to load the file.
type Refusal = (input: { name: string; report: string; text: string }) => string;
const refusal = (contract as Record<string, unknown>)["reportRefusal"] as Refusal | undefined;

const NAME = "sude-outcome";
const REPORT = "/tmp/qq-runs/sude-outcome.md";
const CONFORMING = `Outcome: COMPLETE
## Changes
one guard
## Verify
bun test tests/report-outcome-guard.test.ts
## Risks
none
## Lessons
none
`;
const BARE = "DISPUTED — the brief's premise is wrong\n## Changes\nsee above\n## Risks\nnone\n## Lessons\nnone\n";
const observation = { elapsedSec: 2, budgetSec: 600, sinceChangeSec: 0, idleSec: 0 };

describe("report outcome guard", () => {
  it("accepts a conforming report and names the rule when line 1 is neither form", () => {
    // Direction 1: a conforming report still finishes the run.
    expect(reportWellFormed(CONFORMING)).toBe(true);
    expect(decide({ ...observation, report: CONFORMING })).toBe(Exit.ReportReady);
    expect(reportWellFormed("Outcome: BLOCKED\n## Lessons\nnone\n")).toBe(true);
    // A review report that ends with a Verdict: line is unchanged.
    expect(reportWellFormed("## Findings\nnone\n\nVerdict: clean")).toBe(true);
    expect(reportWellFormed("## Findings\n- [major] x\n\nVerdict: 2 findings")).toBe(true);

    // Direction 2: a first line that is not a bare outcome word and carries more than the word is
    // refused, not accepted.
    expect(reportWellFormed(BARE)).toBe(false);
    expect(decide({ ...observation, report: BARE })).toBe(Exit.MalformedReport);
    expect(decide({ ...observation, report: BARE })).not.toBe(Exit.ReportReady);
    expect(reportWellFormed("Outcome: MAYBE\n## Lessons\nnone\n")).toBe(false);

    // A bare outcome word alone on line 1 is the header, so the run finishes without a hand rewrite.
    expect(reportWellFormed("COMPLETE\n## Lessons\nnone\n")).toBe(true);
    expect(decide({ ...observation, report: "COMPLETE\n## Lessons\nnone\n" })).toBe(Exit.ReportReady);

    // The caller's diagnostic names the report path, the broken rule and the next action.
    expect(refusal).toBeDefined();
    const message = (refusal as Refusal)({ name: NAME, report: REPORT, text: BARE });
    expect(message).toContain(REPORT);
    expect(message).toContain(reportSkeleton().split("\n")[0]!);
    expect(message).toContain(`worker prompt ${NAME} --resume`);
    expect(message).toContain("DISPUTED");
    expect(OUTCOME_VALUES).toContain("DISPUTED");
  });
});
