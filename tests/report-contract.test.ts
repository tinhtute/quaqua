import fs from "node:fs";
import { describe, expect, it } from "bun:test";
import { composePromptBody, reportWellFormed } from "../src/orchestration/task/prompt.js";
import { disputes, OUTCOME_VALUES, parseVerdict, reportSkeleton, verdictAsk } from "../src/orchestration/task/report_contract.js";

const sha = "0123abc4567def890123abc4567def890123abcd";
describe("report contract", () => {
  it.each([
    `Outcome: COMPLETE\nVerified: unit-test-verified ${sha}\n\n## Playbook\n1: done\n\n## Blockers\nnone\n\n## Lessons\nnone\n`,
    "Outcome: COMPLETE\n\n## Findings\n- [major] x\n\n## Blockers\nnone\n\nVerdict: 6 findings\n",
    "Outcome: COMPLETE\n\n## Findings\n- [minor] y\n\nVerdict: 2 findings\n",
    "Outcome: COMPLETE\n\n## Blockers\nnone\n\n## Lessons\nnone\n",
    `Outcome: COMPLETE\nVerified: unit-test-verified ${sha}\n`,
    "## Findings\nnone\n  verdict: clean\n",
  ])("accepts machine-readable fields: %j", (report) => expect(reportWellFormed(report)).toBe(true));

  it.each([
    "DISPUTED\n## Lessons\nnone\n",
  ])("accepts a bare outcome word on line 1: %j", (report) => expect(reportWellFormed(report)).toBe(true));

  it("rejects empty, prose-only and the two legacy unstructured reports", () => {
    const fixtures = new URL("./fixtures/real-reports/", import.meta.url);
    for (const report of ["", "I looked at it and it seems fine.\n", "## Lessons\nnone", "MAYBE\n## Lessons\nnone\n",
      ...["sude-dropomp.md", "sude-harnessdyn.md"].map((name) => fs.readFileSync(new URL(name, fixtures), "utf8"))]) {
      expect(reportWellFormed(report)).toBe(false);
    }
  });

  it("renders the same verdict and outcome fields the validator reads", () => {
    expect(verdictAsk()).toContain("'Verdict: clean'");
    expect(verdictAsk()).toContain("'Verdict: <N> findings'");
    expect(parseVerdict("Verdict: clean")).toBe(0);
    expect(parseVerdict("Verdict: clean\n verdict: 4 findings")).toBe(4);
    expect(() => parseVerdict("Verdict: clean\nVerdict: maybe")).toThrow("unparseable verdict line 'Verdict: maybe'");
    expect(() => parseVerdict("")).toThrow("review report has no");
    const listed = reportSkeleton().split("\n")[0]!.slice("Outcome:".length).split("   (")[0]!.split("|").map((v) => v.trim());
    expect(listed).toEqual(OUTCOME_VALUES);
    const body = composePromptBody("w1", "do X");
    expect(body).toMatch(/^do X\. /);
    expect(body).toContain("runs/w1.md");
    expect(body).toContain("\n## Lessons\n");
    const report = body.slice(body.indexOf("\nOutcome: ") + 1).split("\n").map((l) => l.split("   (")[0])
      .join("\n").replace(OUTCOME_VALUES.join(" | "), "COMPLETE");
    expect(report).toMatch(/^Outcome: COMPLETE/);
    expect(reportWellFormed(report)).toBe(true);
  });

  it.each([
    ["## Findings\n(none)\n\n## Challenge\nNone. The brief's premises hold.\n\nVerdict: clean", false],
    ["## Challenge\nNone. Premises hold: commit exists on quaqua/sude-e2e1-b and is the HEAD of the review worktree.\n\nVerdict: clean", false],
    ["## Challenge\n\n## Lessons\nx", false],
    ["## Challenge\n**N/A**\n## Lessons\nx", false],
    ["no section at all", false],
    ["## Challenge\nNone of the premises hold: no such commit.\nVerdict: clean", true],
    ["## Challenge\nThe SHA is wrong.\n", true],
    ["## Challenge\nNone.\n\n## Challenge (again)\nThe branch is missing.", true],
    ["## Challenge\n- premise 1 is false", true],
    ["## Challenge\n### Premise 1\nThe SHA is wrong.\n", true],
    ["## Challenge\n#123 is not on this branch.\n", true],
    ["## Challenge\n## Lessons\n### x\nwrong", false],
    ["## Challenge\n# T\nwrong", false],
    ["## Challenge\n##\nwrong", false],
    ["## Challenge\nNone. But the SHA is wrong.\n", true],
    ["## Challenge\nNone. The branch doesn't exist.\n", true],
  ])("detects a dispute in %j", (text, result) => expect(disputes(text)).toBe(result));
});
