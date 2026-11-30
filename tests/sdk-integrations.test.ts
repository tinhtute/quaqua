import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { SDKMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "bun:test";
import { buildHeadlessClaudeOptions, READ_ONLY_TOOL_LIST, runHeadlessClaude } from "../src/monitoring/auditor/headless.js";
import { Claude, localClaudeCliEnv } from "../src/orchestration/driver/claude.js";
import { createQuaquaMcpServer, MCP_TOOL_SPECS } from "../src/daemon/mcp/index.js";
import { parseRequestLine, RpcError } from "../src/core/rpc/index.js";
import { checkAnswer, PiSupervisorAgent, SupervisorAnswerSchema } from "../src/monitoring/supervisor/agent.js";
import { pipelineInput } from "../src/orchestration/task/pipeline.js";
import { readSessionEntries, tail } from "../src/monitoring/transcripts/index.js";

describe("@anthropic-ai/claude-agent-sdk integration", () => {
  it("preserves local claude CLI auth without requiring ANTHROPIC_API_KEY", () => {
    const env = localClaudeCliEnv({ PATH: "/usr/bin", ANTHROPIC_API_KEY: "   " });
    expect("ANTHROPIC_API_KEY" in env).toBe(false);
    expect(env.PATH).toBe("/usr/bin");

    const claude = new Claude();
    const opts = claude.sdkOptions({
      model: "sonnet.4.5",
      effort: "high",
      cwd: "/tmp/ws",
      env: { HOME: "/home/dev" },
    });
    expect(opts.model).toBe("claude-sonnet-4-5");
    expect(opts.effort).toBe("high");
    expect(opts.cwd).toBe("/tmp/ws");
    expect(opts.env?.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("builds read-only headless audit options and runs query() stream", async () => {
    const opts = buildHeadlessClaudeOptions({ model: "opus.4", effort: "medium", cwd: "/tmp/repo" });
    expect(opts.permissionMode).toBe("dontAsk");
    expect(opts.settingSources).toEqual([]);
    expect(opts.allowedTools).toEqual([...READ_ONLY_TOOL_LIST]);
    expect(opts.disallowedTools).toEqual(["Bash(git *--output*)"]);
    expect(opts.persistSession).toBe(false);

    const report = await runHeadlessClaude({
      prompt: "audit this workspace",
      model: "opus.4",
      cwd: "/tmp/repo",
      queryFn: async function* () {
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "## Drift\n- none\nVerdict: clean",
        } as unknown as SDKMessage;
      },
    });
    expect(report).toBe("## Drift\n- none\nVerdict: clean\n");

    await expect(
      runHeadlessClaude({
        prompt: "audit",
        model: "opus.4",
        cwd: "/tmp/repo",
        queryFn: async function* () {
          yield {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            errors: ["auth expired"],
          } as unknown as SDKMessage;
        },
      }),
    ).rejects.toThrow("claude agent sdk failed: auth expired");
  });

  it("reads session transcripts via getSessionMessages and filters sidechains", async () => {
    const fakeMessages: SessionMessage[] = [
      {
        type: "user",
        uuid: "u1",
        session_id: "sess-1",
        message: { role: "user", content: "first prompt" },
        parent_tool_use_id: null,
        parent_agent_id: null,
      },
      {
        type: "user",
        uuid: "u2",
        session_id: "sess-1",
        message: { role: "user", content: "subagent prompt" },
        parent_tool_use_id: null,
        parent_agent_id: "sub-1",
      },
      {
        type: "assistant",
        uuid: "a1",
        session_id: "sess-1",
        message: { role: "assistant", content: [{ type: "text", text: "reply" }] },
        parent_tool_use_id: null,
        parent_agent_id: null,
      },
      {
        type: "user",
        uuid: "u3",
        session_id: "sess-1",
        message: { role: "user", content: "second   prompt\nline" },
        parent_tool_use_id: null,
        parent_agent_id: null,
      },
    ];

    const entries = await readSessionEntries("sess-1", {
      reader: async () => fakeMessages,
    });
    expect(entries).toHaveLength(4);
    expect(entries[1]?.sidechain).toBe(true);

    const tailed = await tail("sess-1", 5, null, async () => fakeMessages);
    expect(tailed).toBe("first prompt\nsecond prompt line");
  });
});

describe("zod v4 validation", () => {
  it("validates RPC wire requests and strips daemon-only fields", () => {
    const req = parseRequestLine(
      JSON.stringify({ verb: "task.list", args: { limit: 5 }, caller: "cos", caller_principal: true }),
    );
    expect(req.verb).toBe("task.list");
    expect(req.caller).toBe("cos");
    expect(req.caller_principal).toBe(false);
    expect(req.caller_pane).toBeNull();
    expect(() => parseRequestLine(JSON.stringify({ args: {} }))).toThrow(RpcError);
  });

  it("validates pipeline input with defaults and rejects invalid fields", () => {
    const valid = pipelineInput({
      task: "t1",
      builder_kind: "b",
      reviewer_kind: "r",
      brief: "do it",
      repo: "/tmp/r",
      branch: "feat",
      integ: "main-integ",
      runs_dir: "/tmp/runs",
    });
    expect(valid.max_rounds).toBe(2);
    expect(valid.plan).toBe(false);
    expect(() => pipelineInput({ task: "t1" })).toThrow("missing string argument");
    expect(() => pipelineInput({ ...valid, max_rounds: -1 })).toThrow("invalid pipeline options");
  });
});

describe("@mariozechner/pi-agent-core Supervisor agent", () => {
  it("runs PiSupervisorAgent and validates structured JSON answers via Zod v4", async () => {
    const agent = new PiSupervisorAgent();
    const answer = await agent.investigate({
      runId: 42,
      projectId: 1,
      rubric: { id: "brief-check", criterion: "worker checked brief", surface: "rule" },
      quote: "skipped brief verification",
    });
    expect(SupervisorAnswerSchema.safeParse(answer).success).toBe(true);
    expect(answer.text.observation).toContain("42");
    expect(() =>
      checkAnswer({ ...answer, text: { ...answer.text, impact: "   " } }),
    ).toThrow("proposal field 'impact' is empty");
  });
});

describe("@modelcontextprotocol/sdk daemon MCP server", () => {
  it("exposes task.*, mail.*, and memory.* daemon verbs over MCP and forwards tool calls", async () => {
    const calls: Array<{ verb: string; args: unknown; caller: string | null | undefined }> = [];
    const server = createQuaquaMcpServer({
      caller: "cos",
      invoke: async (verb, args, caller) => {
        calls.push({ verb, args, caller });
        if (verb === "memory.write") {
          throw new RpcError("refused", "outside allowed memory files");
        }
        return { ok: true, verb, args };
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "quaqua-test-client", version: "1.0.0" });
    await client.connect(clientTransport);

    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual(MCP_TOOL_SPECS.map((s) => s.toolName).sort());

      const sendRes = await client.callTool({
        name: "mail_send",
        arguments: { to: "lead-1", kind: "handoff", body: "ready" },
      });
      expect(sendRes.isError).toBeFalsy();
      expect(calls[0]).toEqual({
        verb: "mail.send",
        args: { to: "lead-1", kind: "handoff", body: "ready" },
        caller: "cos",
      });

      const startRes = await client.callTool({
        name: "task_start",
        arguments: {
          name: "w1",
          kind: "builder",
          role: "peer",
          report: "runs/w1.md",
          prompt: "implement feature",
        },
      });
      expect(startRes.isError).toBeFalsy();
      expect(calls[1]).toEqual({
        verb: "task.start",
        args: {
          name: "w1",
          kind: "builder",
          role: "peer",
          report: "runs/w1.md",
          prompt: "implement feature",
        },
        caller: "cos",
      });

      const errRes = await client.callTool({
        name: "memory_write",
        arguments: {
          files: { "memory/notes.md": { before: "", after: "x" } },
        },
      });
      expect(errRes.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
