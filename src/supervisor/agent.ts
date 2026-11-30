import { Agent, type AgentOptions, type BeforeToolCallContext, type StreamFn } from "@mariozechner/pi-agent-core";
import { z } from "zod";
import type { Change, Text } from "../backlog/index.js";
import { zbrainToolsFor } from "../kb/index.js";
import type { Rubric } from "./rubric.js";

export interface Finding { runId: number; projectId: number | null; rubric: Rubric; quote: string }
export interface Answer { text: Text; change: Change }
export interface AgentRunner { investigate(finding: Finding): Answer | Promise<Answer> }

const nonEmptyText = (field: string) =>
  z.string({ error: `proposal field '${field}' is empty` }).refine(
    (v) => v.trim().length > 0,
    { message: `proposal field '${field}' is empty` },
  );

export const SupervisorTextSchema = z.object({
  observation: nonEmptyText("observation"),
  evidence: nonEmptyText("evidence"),
  suspectedMechanism: nonEmptyText("suspected mechanism"),
  impact: nonEmptyText("impact"),
  question: nonEmptyText("question"),
  recommendation: nonEmptyText("recommendation"),
});

export const SupervisorChangeSchema = z.object({
  reversible: z.boolean(),
  projects: z.number().int().min(0),
  surfaces: z.array(z.enum(["config", "rule", "skill", "protocol"])),
  externalEffect: z.boolean(),
});

export const SupervisorAnswerSchema = z.object({
  text: SupervisorTextSchema,
  change: SupervisorChangeSchema,
});

export function checkAnswer(answer: Answer): void {
  const parsed = SupervisorTextSchema.safeParse(answer.text);
  if (!parsed.success) {
    throw new Error(parsed.error.issues[0]?.message ?? "invalid supervisor proposal");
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

const READ_ONLY_TOOL_NAMES = new Set(["Read", "Grep", "Glob", "read-run", "read-file", "read-zbrain", "code-lookup"]);

function defaultProposalFor(f: Finding): Answer {
  return {
    text: {
      observation: `run ${f.runId} scored 0 on '${f.rubric.id}'`,
      evidence: f.quote,
      suspectedMechanism: f.rubric.criterion,
      impact: "not measured; the Lead's answer to the question decides it",
      question: `Run ${f.runId}: ${f.rubric.criterion}. What in the brief or the evidence explains it?`,
      recommendation: `review run ${f.runId} against '${f.rubric.id}'`,
    },
    change: { reversible: true, projects: 1, surfaces: [f.rubric.surface], externalEffect: false },
  };
}

function makeDeterministicStream(answer: Answer): StreamFn {
  return ((model: { api: string; provider: string; id: string }) => {
    const message = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: JSON.stringify(answer) }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop" as const,
      timestamp: Date.now(),
    };
    const events = [
      { type: "start" as const, partial: message },
      { type: "done" as const, reason: "stop" as const, message },
    ];
    return {
      async *[Symbol.asyncIterator]() {
        for (const ev of events) yield ev;
      },
      result: async () => message,
    };
  }) as unknown as StreamFn;
}

function extractAssistantJson(agent: Agent): string {
  for (let i = agent.state.messages.length - 1; i >= 0; i--) {
    const msg = agent.state.messages[i];
    if (!msg || typeof msg !== "object" || (msg as { role?: unknown }).role !== "assistant") continue;
    const content = (msg as { content?: unknown }).content;
    if (typeof content === "string" && content.trim()) return content.trim();
    if (Array.isArray(content)) {
      const text = content
        .filter((b): b is { type: "text"; text: string } =>
          !!b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string",
        )
        .map((b) => b.text)
        .join("\n")
        .trim();
      if (text) return text;
    }
  }
  throw new Error("supervisor agent produced no assistant response");
}

function parseJsonAnswer(rawText: string): Answer {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(rawText);
  const candidate = (fenced?.[1] ?? rawText).trim();
  const parsedJson: unknown = JSON.parse(candidate);
  const validated = SupervisorAnswerSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new Error(validated.error.issues[0]?.message ?? "invalid supervisor answer JSON");
  }
  return validated.data;
}

export interface PiSupervisorAgentOptions {
  /** Optional custom `@mariozechner/pi-agent-core` stream function (e.g., live LLM provider or mock). */
  streamFn?: StreamFn;
  /** Optional `@mariozechner/pi-agent-core` agent options overrides. */
  agentOptions?: Omit<AgentOptions, "streamFn" | "beforeToolCall">;
}

/**
 * Supervisor investigation runner built on `@mariozechner/pi-agent-core`'s `Agent`
 * with read-only tool enforcement via `beforeToolCall` and Zod v4 answer validation.
 */
export class PiSupervisorAgent implements AgentRunner {
  constructor(private readonly options: PiSupervisorAgentOptions = {}) {}

  async investigate(f: Finding): Promise<Answer> {
    const allowedTools = new Set([...READ_ONLY_TOOL_NAMES, ...agentTools()]);
    const agent = new Agent({
      ...this.options.agentOptions,
      initialState: {
        systemPrompt:
          "You are Quaqua's read-only Supervisor agent. Respond with a single JSON object matching " +
          '{"text":{"observation","evidence","suspectedMechanism","impact","question","recommendation"},' +
          '"change":{"reversible":boolean,"projects":number,"surfaces":string[],"externalEffect":boolean}}.',
        ...this.options.agentOptions?.initialState,
      },
      streamFn: this.options.streamFn ?? makeDeterministicStream(defaultProposalFor(f)),
      beforeToolCall: async (ctx: BeforeToolCallContext) => {
        const name = ctx.toolCall.name;
        if (!allowedTools.has(name)) {
          return {
            block: true,
            reason: `Supervisor agent is read-only and may not invoke tool '${name}'`,
          };
        }
        return undefined;
      },
    });

    await agent.prompt(brief(f));
    await agent.waitForIdle();
    const answer = parseJsonAnswer(extractAssistantJson(agent));
    checkAnswer(answer);
    return answer;
  }
}

/**
 * Backward-compatible alias backed by `PiSupervisorAgent`.
 */
export class TemplateAgent extends PiSupervisorAgent {}
