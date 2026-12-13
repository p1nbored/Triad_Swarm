import { ENGINE_VERSION, loadConfig } from "./config";
import { toolsFor, nativeCall } from "./protocol";
import { readMembersDoc } from "./board_store";
import { externalLead } from "./lead";
interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface SwarmMcpServerOptions {
  swarmDir: string;
  agent: string;
  onWakeNeeded?: () => Promise<void>;
}

export async function runSwarmMcpStdio(opts: SwarmMcpServerOptions): Promise<number> {
  if (opts.agent === "coordinator") throw Error("The host cannot use the worker MCP transport");
  const cfg = loadConfig();
  async function handleFrame(body: string, framed: boolean) {
    function send(payload: Record<string, unknown>) {
      const json = JSON.stringify(payload);
      process.stdout.write(
        framed ? `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}` : json + "\n",
      );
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
        const clientVersion =
          typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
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
        const lead = externalLead(readMembersDoc(opts.swarmDir));
        send({ jsonrpc: "2.0", id, result: { tools: toolsFor(false, lead === opts.agent) } });
        return;
      }

      if (method === "tools/call") {
        const toolName = String(params?.name ?? "");
        const rawArgs =
          params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        try {
          const out = await nativeCall({ ...opts, cfg }, toolName, rawArgs);
          send({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out, null, 2) }],
              structuredContent: typeof out === "string" ? undefined : out,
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
