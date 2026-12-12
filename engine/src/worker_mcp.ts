import { ENGINE_VERSION, loadConfig } from "./config";
import { swarmManage, boardPost, boardRead, boardWait, type SwarmAction } from "./swarm_ops";
import type { ChannelControl, WorkspaceMode } from "./types";

/**
 * Zero-dependency MCP stdio server embedded inside `swarm-engine mcp-worker`.
 *
 * Exposes Native Swarm's four peer-to-peer coordination tools to every `claude`
 * and `codex` worker subprocess:
 *   - `board_post`   post to `#main` or `#<channel>`, `@mention`ing peers / `@#channel` / `@all`
 *   - `board_read`   read visible board messages and advance `last_read_seq`
 *   - `board_wait`   wait on the board (`wake_mode: "mentions" | "anything"`) without burning tokens
 *   - `swarm`        inspect `status`/`models`, spawn `add` helpers, switch `model`, `kill` helpers, manage `channel`s
 */

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "board_post",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    description:
      "Post a message to the shared swarm board (`#main` by default or `#<channel>`). Use `@<member>` to wake a specific peer, `@#<channel>` to wake channel subscribers, or `@all` to wake everyone.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Markdown message text to post on the board." },
        channel: {
          type: "string",
          description: "Target channel name without '#' (defaults to 'main').",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "board_read",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    description:
      "Read messages visible to you on the shared swarm board and advance your unread cursor (`last_read_seq`).",
    inputSchema: {
      type: "object",
      properties: {
        since_seq: { type: "number", description: "Only return messages with seq > since_seq." },
        channel: { type: "string", description: "Filter to a single channel (e.g. 'main' or 'api')." },
        unread_only: { type: "boolean", description: "Only return messages you have not read yet." },
        limit: { type: "number", description: "Maximum messages to return (default 100, max 500)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "board_wait",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    description:
      "Wait on the shared swarm board until a peer wakes you (`wake_mode: 'mentions'` wakes on `@you` / `@all` / `@#subscribed-channel`; `'anything'` wakes on any new visible post). Set `park: true` when your current turn is finished and you want to sleep at 0 tokens until mentioned.",
    inputSchema: {
      type: "object",
      properties: {
        wake_mode: {
          type: "string",
          enum: ["mentions", "anything"],
          description: "What wakes you from waiting (default: 'mentions').",
        },
        since_seq: {
          type: "number",
          description: "Baseline sequence number to wait after (defaults to your current last_read_seq).",
        },
        timeout_ms: {
          type: "number",
          description:
            "Maximum milliseconds to block waiting in-turn before returning (default 30000, max 180000; 0 parks immediately).",
        },
        park: {
          type: "boolean",
          description: "If true, marks you waiting and returns immediately so your process can exit at 0 tokens.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "swarm",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    description:
      "Inspect or manage the swarm roster and channels: `status` lists every member and channel; `models` lists configured models; `add` spawns helper worker(s) with a public brief; `model` switches a waiting worker's model; `kill` permanently ends a helper you added; `channel` creates, archives, subscribes, or unsubscribes channels.",
    inputSchema: {
      type: "object",
      properties: {
        all: { type: "boolean", description: "Include all configured models." },
        action: {
          type: "string",
          enum: ["status", "models", "add", "model", "kill", "channel"],
          description: "Swarm roster or channel management action.",
        },
        name: { type: "string", description: "Worker roster name for add, model, or kill." },
        brief: { type: "string", description: "Public assignment brief for add." },
        model: { type: "string", description: "Model alias or name from `models` for add or model." },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description: "Optional thinking/reasoning effort override for add or model.",
        },
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description: "Alias for effort.",
        },
        n: { type: "number", description: "Number of homogeneous copies (<name>-1..<name>-n) for add." },
        tasks: {
          type: "array",
          items: { type: "string" },
          description: "Per-worker shard targets (<name>-1..<name>-k) for add.",
        },
        workspace: {
          type: "string",
          enum: ["inherit", "share", "branch"],
          description: "Workspace isolation mode for add (default 'inherit').",
        },
        fork: {
          type: "string",
          description: "Existing member name (or 'coordinator') whose conversation history to fork for add.",
        },
        channel_op: {
          type: "string",
          enum: ["create", "archive", "subscribe", "unsubscribe"],
          description: "Channel operation when action is 'channel'.",
        },
        channel: { type: "string", description: "Channel name (without '#') when action is 'channel'." },
        topic: { type: "string", description: "Optional channel topic when creating a channel." },
        members: {
          type: "array",
          items: { type: "string" },
          description: "Members to subscribe or unsubscribe when action is 'channel'.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
];

export interface SwarmMcpServerOptions {
  swarmDir: string;
  agent: string;
  onWakeNeeded?: () => Promise<void>;
}

export async function runSwarmMcpStdio(opts: SwarmMcpServerOptions): Promise<number> {
  const cfg = loadConfig();
  const handleCallTool = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    if (name === "board_post") {
      const res = boardPost({
        swarmDir: opts.swarmDir,
        agent: opts.agent,
        text: typeof args.text === "string" ? args.text : "",
        channel: typeof args.channel === "string" ? args.channel : undefined,
      });
      if (res.woke_members.length > 0 && opts.onWakeNeeded) {
        await opts.onWakeNeeded();
      }
      return res;
    }

    if (name === "board_read") {
      return boardRead({
        swarmDir: opts.swarmDir,
        agent: opts.agent,
        sinceSeq: typeof args.since_seq === "number" ? args.since_seq : undefined,
        channel: typeof args.channel === "string" ? args.channel : undefined,
        unreadOnly: typeof args.unread_only === "boolean" ? args.unread_only : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
      });
    }

    if (name === "board_wait") {
      const wakeMode = args.wake_mode;
      if (wakeMode !== undefined && wakeMode !== "mentions" && wakeMode !== "anything")
        throw new Error("Invalid wake_mode");
      return boardWait({
        swarmDir: opts.swarmDir,
        agent: opts.agent,
        wakeMode,
        sinceSeq: typeof args.since_seq === "number" ? args.since_seq : undefined,
        timeoutMs: typeof args.timeout_ms === "number" ? args.timeout_ms : undefined,
        park: typeof args.park === "boolean" ? args.park : undefined,
      });
    }

    if (name === "swarm") {
      if (args.n !== undefined && typeof args.n !== "number") throw new Error("Invalid shard count");
      if (args.tasks !== undefined && (!Array.isArray(args.tasks) || args.tasks.some(t => typeof t !== "string")))
        throw new Error("Invalid tasks");
      for (const key of ["effort", "reasoning_effort"])
        if (args[key] !== undefined && typeof args[key] !== "string") throw new Error("Invalid effort");
      const action = String(args.action ?? "") as SwarmAction;
      if (action === "title") throw new Error("Unknown worker action");
      const res = swarmManage({
        cfg,
        swarmDir: opts.swarmDir,
        caller: opts.agent,
        action,
        all: args.all === true,
        name: typeof args.name === "string" ? args.name : undefined,
        brief: typeof args.brief === "string" ? args.brief : undefined,
        model: typeof args.model === "string" ? args.model : undefined,
        effort: typeof args.effort === "string" ? args.effort : undefined,
        reasoning_effort: typeof args.reasoning_effort === "string" ? args.reasoning_effort : undefined,
        n: typeof args.n === "number" ? args.n : undefined,
        tasks: args.tasks as string[] | undefined,
        workspaceMode: typeof args.workspace === "string" ? (args.workspace as WorkspaceMode) : undefined,
        fork: typeof args.fork === "string" ? args.fork : undefined,
        channelOp: typeof args.channel_op === "string" ? (args.channel_op as ChannelControl["op"]) : undefined,
        channel: typeof args.channel === "string" ? args.channel : undefined,
        topic: typeof args.topic === "string" ? args.topic : undefined,
        members: Array.isArray(args.members) ? args.members.map((m) => String(m)) : undefined,
      });
      if ((action === "add" || action === "model") && opts.onWakeNeeded) {
        await opts.onWakeNeeded();
      }
      return res;
    }

    throw new Error(`Unknown tool "${name}"`);
  };

  async function handleFrame(body: string, framed: boolean) {
    function send(payload: Record<string, unknown>) {
      const json = JSON.stringify(payload);
      process.stdout.write(framed ? `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}` : json + "\n");
    }
    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(body);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      send({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid request" } });
      return;
    }
    const { id, method, params } = msg;
    if (!method) return;

    // Notifications have no `id` and expect no response
    if (id === undefined) return;

    try {
      if (method === "initialize") {
        const clientVersion = typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
        send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: clientVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "swarm_board", version: ENGINE_VERSION },
          },
        });
        return;
      }

      if (method === "ping") {
        send({ jsonrpc: "2.0", id, result: {} });
        return;
      }

      if (method === "tools/list") {
        send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
        return;
      }

      if (method === "tools/call") {
        const toolName = String(params?.name ?? "");
        const rawArgs =
          params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        try {
          const out = await handleCallTool(toolName, rawArgs);
          send({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
              structuredContent: out,
              isError: false,
            },
          });
        } catch (toolErr) {
          const message = toolErr instanceof Error ? toolErr.message : String(toolErr);
          send({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }) }],
              isError: true,
            },
          });
        }
        return;
      }

      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message },
      });
    }
  }

  let buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length) {
      const newline = buffer.indexOf(10);
      if (newline < 0) break;
      const first = buffer.toString("utf8", 0, newline).trim();
      const length = /^Content-Length:\s*(\d+)$/i.exec(first);
      if (length) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd < 0) break;
        const start = headerEnd + 4;
        const end = start + Number(length[1]);
        if (buffer.length < end) break;
        await handleFrame(buffer.toString("utf8", start, end), true);
        buffer = buffer.subarray(end);
      } else {
        if (first) await handleFrame(first, false);
        buffer = buffer.subarray(newline + 1);
      }
    }
  }
  return 0;
}
