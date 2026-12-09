import { loadConfig } from "./config";
import { swarmManage, swarmPost, swarmRead, swarmWait, type SwarmAction } from "./swarm_ops";
import type { ChannelControl, WakeMode, WorkspaceMode } from "./types";

/**
 * Zero-dependency MCP stdio server embedded inside `triad-engine mcp-board`.
 *
 * Exposes Native Swarm's four peer-to-peer coordination tools to every `claude`
 * and `codex` worker subprocess:
 *   - `swarm_post`   post to `#main` or `#<channel>`, `@mention`ing peers / `@#channel` / `@all`
 *   - `swarm_read`   read visible board messages and advance `last_read_seq`
 *   - `swarm_wait`   wait on the board (`wake_mode: "mentions" | "anything"`) without burning tokens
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
    name: "swarm_post",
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
    name: "swarm_read",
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
    name: "swarm_wait",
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
          description: "Maximum milliseconds to block waiting in-turn before returning (default 30000, max 180000; 0 parks immediately).",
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
    description:
      "Inspect or manage the swarm roster and channels: `status` lists every member and channel; `models` lists configured models; `add` spawns helper worker(s) with a public brief; `model` switches a waiting worker's model; `kill` permanently ends a helper you added; `title` sets the swarm title (coordinator only); `channel` creates, archives, subscribes, or unsubscribes channels.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "models", "add", "model", "kill", "title", "channel"],
          description: "Swarm roster or channel management action.",
        },
        name: { type: "string", description: "Worker roster name for add, model, or kill." },
        brief: { type: "string", description: "Public assignment brief for add." },
        model: { type: "string", description: "Model alias or name from `models` for add or model." },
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
        title: { type: "string", description: "New swarm title (coordinator only)." },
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
  runDir: string;
  workspace?: string;
  agent: string;
  onWakeNeeded?: () => Promise<void>;
}

export async function runSwarmMcpStdio(opts: SwarmMcpServerOptions): Promise<number> {
  const cfg = loadConfig();
  let useContentLength = false;

  const send = (payload: Record<string, unknown>): void => {
    const body = JSON.stringify(payload);
    if (useContentLength) {
      const len = Buffer.byteLength(body, "utf8");
      process.stdout.write(`Content-Length: ${len}\r\n\r\n${body}`);
    } else {
      process.stdout.write(`${body}\n`);
    }
  };

  const handleCallTool = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    if (name === "swarm_post") {
      const res = swarmPost({
        runDir: opts.runDir,
        agent: opts.agent,
        text: String(args.text ?? ""),
        channel: typeof args.channel === "string" ? args.channel : undefined,
      });
      if (res.woke_members.length > 0 && opts.onWakeNeeded) {
        await opts.onWakeNeeded().catch(() => undefined);
      }
      return res;
    }

    if (name === "swarm_read") {
      return swarmRead({
        runDir: opts.runDir,
        agent: opts.agent,
        sinceSeq: typeof args.since_seq === "number" ? args.since_seq : undefined,
        channel: typeof args.channel === "string" ? args.channel : undefined,
        unreadOnly: typeof args.unread_only === "boolean" ? args.unread_only : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
      });
    }

    if (name === "swarm_wait") {
      return swarmWait({
        runDir: opts.runDir,
        agent: opts.agent,
        wakeMode: args.wake_mode === "anything" ? ("anything" as WakeMode) : ("mentions" as WakeMode),
        sinceSeq: typeof args.since_seq === "number" ? args.since_seq : undefined,
        timeoutMs: typeof args.timeout_ms === "number" ? args.timeout_ms : undefined,
        park: typeof args.park === "boolean" ? args.park : undefined,
      });
    }

    if (name === "swarm") {
      const action = String(args.action ?? "") as SwarmAction;
      const res = swarmManage({
        cfg,
        runDir: opts.runDir,
        workspace: opts.workspace,
        caller: opts.agent,
        action,
        name: typeof args.name === "string" ? args.name : undefined,
        brief: typeof args.brief === "string" ? args.brief : undefined,
        model: typeof args.model === "string" ? args.model : undefined,
        n: typeof args.n === "number" ? args.n : undefined,
        tasks: Array.isArray(args.tasks) ? args.tasks.map((t) => String(t)) : undefined,
        workspaceMode: typeof args.workspace === "string" ? (args.workspace as WorkspaceMode) : undefined,
        fork: typeof args.fork === "string" ? args.fork : undefined,
        title: typeof args.title === "string" ? args.title : undefined,
        channelOp: typeof args.channel_op === "string" ? (args.channel_op as ChannelControl["op"]) : undefined,
        channel: typeof args.channel === "string" ? args.channel : undefined,
        topic: typeof args.topic === "string" ? args.topic : undefined,
        members: Array.isArray(args.members) ? args.members.map((m) => String(m)) : undefined,
      });
      if ((action === "add" || action === "model") && opts.onWakeNeeded) {
        await opts.onWakeNeeded().catch(() => undefined);
      }
      return res;
    }

    throw new Error(`Unknown tool "${name}"`);
  };

  const handleMessage = async (msg: JsonRpcRequest): Promise<void> => {
    const { id, method, params } = msg;
    if (!method) return;

    // Notifications have no `id` and expect no response
    if (id === undefined) return;

    try {
      if (method === "initialize") {
        const clientVersion =
          typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
        send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: clientVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "triad_board", version: "2.0.0" },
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
  };

  return new Promise<number>((resolveExit) => {
    let rawBuf = Buffer.alloc(0);
    let inflight = Promise.resolve();

    const drainBuffer = (): void => {
      for (;;) {
        if (rawBuf.length === 0) return;

        // Auto-detect Content-Length framing vs newline-delimited JSON-RPC
        const head = rawBuf.subarray(0, Math.min(rawBuf.length, 32)).toString("utf8");
        if (/^content-length:/i.test(head)) {
          useContentLength = true;
          const sepIdx = rawBuf.indexOf("\r\n\r\n");
          if (sepIdx < 0) return;
          const headerText = rawBuf.subarray(0, sepIdx).toString("utf8");
          const match = /content-length:\s*(\d+)/i.exec(headerText);
          if (!match) {
            rawBuf = rawBuf.subarray(sepIdx + 4);
            continue;
          }
          const bodyLen = Number(match[1]);
          const totalLen = sepIdx + 4 + bodyLen;
          if (rawBuf.length < totalLen) return;
          const jsonStr = rawBuf.subarray(sepIdx + 4, totalLen).toString("utf8");
          rawBuf = rawBuf.subarray(totalLen);
          try {
            const parsed = JSON.parse(jsonStr) as JsonRpcRequest;
            inflight = inflight.then(() => handleMessage(parsed));
          } catch {
            // ignore malformed frame
          }
          continue;
        }

        const nlIdx = rawBuf.indexOf(0x0a);
        if (nlIdx < 0) return;
        const line = rawBuf.subarray(0, nlIdx).toString("utf8").trim();
        rawBuf = rawBuf.subarray(nlIdx + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as JsonRpcRequest;
          inflight = inflight.then(() => handleMessage(parsed));
        } catch {
          // ignore malformed line
        }
      }
    };

    process.stdin.on("data", (chunk: Buffer) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      drainBuffer();
    });

    process.stdin.on("end", () => {
      inflight.finally(() => resolveExit(0));
    });

    process.stdin.on("error", () => {
      inflight.finally(() => resolveExit(0));
    });
  });
}
