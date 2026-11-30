import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CliError, VERSION, type CliEnv, type Install } from "../cli/index.js";
import { call as rpcSocketCall, createRequest, responseIntoResult, socketPath, type JsonValue } from "../rpc/index.js";

export type DaemonRpcInvoker = (
  verb: string,
  args: JsonValue,
  caller?: string | null,
) => Promise<JsonValue>;

export interface QuaquaMcpServerOptions {
  /** Workspace runs directory containing `qq.sock`. Used when `invoke` is not provided. */
  runsDir?: string;
  /** Optional caller name forwarded on RPC requests (daemon peer auth still governs authority). */
  caller?: string | null;
  /** Optional custom RPC invoker (e.g., in-process daemon dispatch in tests). */
  invoke?: DaemonRpcInvoker;
  /** Optional server name override. */
  name?: string;
  /** Optional server version override. */
  version?: string;
}

export interface McpVerbToolSpec {
  readonly toolName: string;
  readonly verb: string;
  readonly description: string;
  readonly inputSchema: Record<string, z.ZodType>;
}

const jsonArgsField = z.record(z.string(), z.unknown()).optional();

/**
 * Daemon `task.*`, `mail.*`, and `memory.*` verbs exposed as MCP tools.
 */
export const MCP_TOOL_SPECS: readonly McpVerbToolSpec[] = [
  {
    toolName: "task_create",
    verb: "task.create",
    description: "Create a task in the Quaqua daemon (forwards to RPC verb `task.create`).",
    inputSchema: {
      title: z.string().optional(),
      brief: z.string().optional(),
      project: z.string().optional(),
      parent: z.number().int().optional(),
      args: jsonArgsField,
    },
  },
  {
    toolName: "task_start",
    verb: "task.start",
    description: "Start a worker flow for a task in the Quaqua daemon (forwards to RPC verb `task.start`).",
    inputSchema: {
      task: z.string().optional(),
      kind: z.string().optional(),
      repo: z.string().optional(),
      branch: z.string().optional(),
      args: jsonArgsField,
    },
  },
  {
    toolName: "task_list",
    verb: "task.list",
    description: "List tasks tracked by the Quaqua daemon (forwards to RPC verb `task.list`).",
    inputSchema: {
      project: z.string().optional(),
      status: z.string().optional(),
      limit: z.number().int().min(1).optional(),
      args: jsonArgsField,
    },
  },
  {
    toolName: "task_get",
    verb: "task.get",
    description: "Fetch a single task from the Quaqua daemon by id (forwards to RPC verb `task.get`).",
    inputSchema: {
      id: z.number().int().optional(),
      args: jsonArgsField,
    },
  },
  {
    toolName: "mail_send",
    verb: "mail.send",
    description: "Send a bus mail message via the Quaqua daemon (forwards to RPC verb `mail.send`).",
    inputSchema: {
      to: z.string(),
      kind: z.string().optional(),
      body: z.string(),
      args: jsonArgsField,
    },
  },
  {
    toolName: "mail_inbox",
    verb: "mail.inbox",
    description: "Read unread inbox messages for the caller (forwards to RPC verb `mail.inbox`).",
    inputSchema: {
      recipient: z.string().optional(),
      limit: z.number().int().min(1).optional(),
      args: jsonArgsField,
    },
  },
  {
    toolName: "mail_ack",
    verb: "mail.ack",
    description: "Acknowledge one or more mail message IDs (forwards to RPC verb `mail.ack`).",
    inputSchema: {
      ids: z.array(z.number().int()).optional(),
      id: z.number().int().optional(),
      recipient: z.string().optional(),
      args: jsonArgsField,
    },
  },
  {
    toolName: "mail_list",
    verb: "mail.list",
    description: "List mail messages in the Quaqua daemon (forwards to RPC verb `mail.list`).",
    inputSchema: {
      recipient: z.string().optional(),
      limit: z.number().int().min(1).optional(),
      args: jsonArgsField,
    },
  },
  {
    toolName: "mail_get",
    verb: "mail.get",
    description: "Fetch a single mail message by id (forwards to RPC verb `mail.get`).",
    inputSchema: {
      id: z.number().int().optional(),
      args: jsonArgsField,
    },
  },
  {
    toolName: "memory_write",
    verb: "memory.write",
    description: "Write an allowed workspace memory file via the Quaqua daemon (forwards to RPC verb `memory.write`).",
    inputSchema: {
      file: z.string().optional(),
      content: z.string().optional(),
      reason: z.string().optional(),
      args: jsonArgsField,
    },
  },
];

function buildRpcArgs(input: Record<string, unknown>): JsonValue {
  const { args, ...rest } = input;
  const merged: Record<string, unknown> =
    args && typeof args === "object" && !Array.isArray(args)
      ? { ...(args as Record<string, unknown>) }
      : {};
  for (const [k, v] of Object.entries(rest)) {
    if (v !== undefined) merged[k] = v;
  }
  return merged as JsonValue;
}

function defaultInvoker(runsDir: string): DaemonRpcInvoker {
  const sock = socketPath(runsDir);
  return async (verb, args, caller) => {
    const req = createRequest(verb, args);
    if (caller !== undefined) req.caller = caller;
    const res = await rpcSocketCall(sock, req);
    return responseIntoResult(res);
  };
}

/**
 * Creates a `@modelcontextprotocol/sdk` `McpServer` exposing Quaqua daemon
 * `task.*`, `mail.*`, and `memory.*` RPC verbs as MCP tools.
 */
export function createQuaquaMcpServer(options: QuaquaMcpServerOptions): McpServer {
  const invoke = options.invoke ?? (options.runsDir ? defaultInvoker(options.runsDir) : null);
  if (!invoke) {
    throw new Error("createQuaquaMcpServer requires either `invoke` or `runsDir`");
  }

  const server = new McpServer({
    name: options.name ?? "quaqua",
    version: options.version ?? VERSION,
  });

  for (const spec of MCP_TOOL_SPECS) {
    server.registerTool(
      spec.toolName,
      {
        description: spec.description,
        inputSchema: spec.inputSchema,
      },
      async (rawInput: Record<string, unknown>) => {
        try {
          const payload = buildRpcArgs(rawInput ?? {});
          const result = await invoke(spec.verb, payload, options.caller);
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return {
            isError: true,
            content: [{ type: "text" as const, text: message }],
          };
        }
      },
    );
  }

  return server;
}

/**
 * Starts the Quaqua MCP server over stdio (`StdioServerTransport`).
 */
export async function serveQuaquaMcpStdio(options: QuaquaMcpServerOptions): Promise<McpServer> {
  const server = createQuaquaMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

export const MCP_USAGE = "usage: quaqua mcp [serve] [--caller <name>]";

export async function mcpCmd(env: CliEnv, args: readonly string[]): Promise<string> {
  if (args[0] === "--help" || args[0] === "-h") return MCP_USAGE;
  let caller: string | undefined;
  let i = args[0] === "serve" ? 1 : 0;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--caller") {
      caller = args[++i];
      if (!caller) throw new CliError(2, `--caller requires a value\n${MCP_USAGE}`);
    } else if (arg.startsWith("--caller=")) {
      caller = arg.slice("--caller=".length);
    } else {
      throw new CliError(2, `unknown mcp argument '${arg}'\n${MCP_USAGE}`);
    }
  }
  await serveQuaquaMcpStdio({ runsDir: env.runsDir, caller });
  // Keep stdio server alive until stdin closes.
  await new Promise<void>((resolve) => {
    process.stdin.once("end", resolve);
    process.stdin.once("close", resolve);
  });
  return "";
}

export const installMcp: Install = (registry) => {
  registry.register({
    name: "mcp",
    help: "mcp [serve] [--caller <name>]: expose daemon task.*, mail.*, memory.* verbs as an MCP server over stdio",
    run: mcpCmd,
  });
};
