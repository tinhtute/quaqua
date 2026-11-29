import type { Change, Text } from "../backlog/index.js";
import { zbrainToolsFor } from "../kb/index.js";
import type { Rubric } from "./rubric.js";

export interface Finding { runId: number; projectId: number | null; rubric: Rubric; quote: string }
export interface Answer { text: Text; change: Change }
export interface AgentRunner { investigate(finding: Finding): Answer | Promise<Answer> }

export function checkAnswer({ text }: Answer): void {
  const fields = { observation: text.observation, evidence: text.evidence, "suspected mechanism": text.suspectedMechanism,
    impact: text.impact, question: text.question, recommendation: text.recommendation };
  for (const [field, value] of Object.entries(fields)) {
    if (!value?.trim()) throw new Error(`proposal field '${field}' is empty`);
  }
}

export type AgentAction = "read-run" | "read-file" | "read-zbrain" | "code-lookup" | "question-lead" | "file-proposal" |
  "write-file" | "edit-code" | "send-order" | "accept" | "spawn" | "merge" | "push" | "write-zbrain";
export class AgentRefusal extends Error {}

export function permit(action: AgentAction): void {
  switch (action) {
    case "read-run": case "read-file": case "read-zbrain": case "code-lookup": case "question-lead": case "file-proposal":
      return;
    case "write-file": case "edit-code": case "write-zbrain":
      throw new AgentRefusal("the Supervisor agent is read-only: it writes no code and no file");
    case "send-order": case "spawn": case "merge": case "push":
      throw new AgentRefusal("the Supervisor agent gives no order and runs no orchestration call");
    case "accept":
      throw new AgentRefusal("the Supervisor agent accepts nothing: acceptance is the Lead's, the CoS's and anh iu's");
    default: {
      const unknown: never = action;
      throw new AgentRefusal(`unrecognized Supervisor action '${unknown}'`);
    }
  }
}

export const agentTools = () => ["Read", "Grep", "Glob", ...zbrainToolsFor("supervisor-agent")];

export function brief(f: Finding): string {
  return `Run ${f.runId} scored 0 on '${f.rubric.id}': ${f.rubric.criterion}.\nEvidence quoted by the scorer: ${f.quote}\n\n` +
    "Read the run, put one evidence-backed question to the Lead, then answer with the six fields: " +
    "observation, evidence, suspected mechanism, impact, question, recommendation. " +
    "You are read-only: write no code, give no order, accept nothing.";
}

export class TemplateAgent implements AgentRunner {
  investigate(f: Finding): Answer {
    const answer: Answer = {
      text: {
        observation: `run ${f.runId} scored 0 on '${f.rubric.id}'`,
        evidence: f.quote, suspectedMechanism: f.rubric.criterion,
        impact: "not measured; the Lead's answer to the question decides it",
        question: `Run ${f.runId}: ${f.rubric.criterion}. What in the brief or the evidence explains it?`,
        recommendation: `review run ${f.runId} against '${f.rubric.id}'`,
      },
      change: { reversible: true, projects: 1, surfaces: [f.rubric.surface], externalEffect: false },
    };
    checkAnswer(answer);
    return answer;
  }
}
