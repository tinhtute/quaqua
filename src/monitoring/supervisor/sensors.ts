export interface LoopRow {
  name: string;
  guides: readonly string[];
  computational: readonly string[];
  inferential: readonly string[];
}

export const LOOPS = [
  {
    name: "inner", guides: ["brief", "role skill set", "worker rules", "protocol (Lead only)"],
    computational: ["report file", "required checks of the protocol", "candidate-sha binding", "fence and topology refusals"],
    inferential: ["cross-harness review"],
  },
  {
    name: "outer 1", guides: ["risk split"],
    computational: ["farm test and gate failure source", "duplicate check by failure signature"],
    inferential: ["CoS verdict on a low-risk proposal"],
  },
  {
    name: "outer 2", guides: ["rubrics seeded from the 17 anti-patterns"],
    computational: ["auditor", "static-analysis check", "architecture check", "repeated-rule counter"],
    inferential: ["conversation scoring", "supervisor agent question to the Lead"],
  },
  {
    name: "outer 3", guides: ["idea inbox"], computational: ["inbox parse and duplicate check"],
    inferential: ["CoS triage", "anh iu decision on high risk"],
  },
] as const satisfies readonly LoopRow[];

export function order(row: LoopRow): ["computational" | "inferential", string][] {
  return [...row.computational.map(n => ["computational", n] as const),
    ...row.inferential.map(n => ["inferential", n] as const)].map(([k, n]) => [k, n]);
}
