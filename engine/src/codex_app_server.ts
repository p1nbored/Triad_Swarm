import { rolePrompt } from "./roles";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { assertAllowedArgs, buildWorkerEnv, ENGINE_VERSION, type EngineConfig } from "./config";
import { killProcessTree, nowIso, tail, truncate } from "./fsx";
import type { TranscriptEvent } from "./types";
import type { Turn, WorkerTurn } from "./worker_proc";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type Config = { [key: string]: Json };
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const str = (v: unknown) => (typeof v === "string" ? v : "");
const describe = (v: unknown) => truncate(str(v) || JSON.stringify(v ?? ""), 2000);
const lines = (v: unknown) => (Array.isArray(v) ? v.map(str).filter(Boolean).join("\n") : str(v));

export function buildCodexAppServerSpawnArgs(cfg: EngineConfig) {
  const base = cfg.runtimes.codex.base_args;
  const args = ["app-server", "--listen", "stdio://", ...base];
  assertAllowedArgs(cfg, "codex", args);
  // Global CLI overrides take effect before account/read. Apply the same
  // restrictions here as for per-thread overrides.
  for (let i = 0; i < base.length; i++) {
    const flag = base[i];
    if (/^--listen(?:=|$)/.test(flag)) throw new Error("Forbidden Codex listen override");
    if (flag === "-c" || flag === "--config") parseCodexConfigOverrides([base[++i] ?? ""]);
    else if (/^(?:-c|--config=)/.test(flag))
      parseCodexConfigOverrides([flag.replace(/^(?:-c=?|--config=)/, "")]);
  }
  return args;
}

// Codex accepts dotted paths and unquoted strings. Decode JSON scalars, arrays
// and objects without evaluating input or traversing inherited properties.
export function parseCodexConfigOverrides(overrides: readonly string[]): Config {
  const config: Config = {};
  for (const entry of overrides) {
    const equals = entry.indexOf("=");
    const path = entry.slice(0, equals).trim().split(".");
    const raw = entry.slice(equals + 1).trim();
    if (
      equals < 1 ||
      !raw ||
      path.some((k) => !/^[\w-]+$/.test(k) || ["__proto__", "constructor", "prototype"].includes(k))
    )
      throw new Error("Invalid Codex config override: " + path.join("."));
    let value: Json;
    try {
      value = JSON.parse(raw);
    } catch {
      if (raw.startsWith("'") && raw.endsWith("'")) value = raw.slice(1, -1);
      else if (/^[\w./:+-]+$/.test(raw)) value = raw;
      else throw new Error("Invalid Codex config value for " + path.join("."));
    }
    const root = path[0];
    if (
      (root === "forced_login_method" && (path.length !== 1 || value !== "chatgpt")) ||
      (root === "model_provider" && (path.length !== 1 || value !== "openai")) ||
      (root === "approval_policy" && (path.length !== 1 || value !== "never")) ||
      (root === "sandbox_mode" &&
        (path.length !== 1 || !["read-only", "workspace-write"].includes(str(value)))) ||
      ["mcp_servers", "model_providers", "openai_base_url", "profiles", "profile"].includes(root)
    )
      throw new Error("Forbidden Codex config override: " + root);
    let node = config;
    for (const key of path.slice(0, -1)) {
      if (!Object.hasOwn(node, key)) node[key] = {};
      const child = node[key];
      if (!child || typeof child !== "object" || Array.isArray(child))
        throw new Error("Conflicting Codex config path: " + path.join("."));
      node = child;
    }
    node[path.at(-1)!] = value;
  }
  return config;
}

export function buildCodexThreadRequest(cfg: EngineConfig, turn: Turn) {
  const { spec, cwd } = turn;
  const overrides = parseCodexConfigOverrides(cfg.runtimes.codex.config_overrides);
  // The thread's sandbox is always selected by the engine, including for probes.
  delete overrides.sandbox_mode;
  const config = {
    ...overrides,
    forced_login_method: "chatgpt",
    model_provider: "openai",
    ...(spec.reasoning_effort ? { model_reasoning_effort: spec.reasoning_effort } : {}),
    ...(!turn.readonly && {
      mcp_servers: {
        swarm_board: {
          command: process.execPath,
          args: [cfg.cliBundle, "mcp-worker", "--swarm-dir", turn.swarmDir, "--agent", turn.agent],
          default_tools_approval_mode: "approve",
          tools: {
            post_message: { approval_mode: "approve" },
            read_board: { approval_mode: "approve" },
            swarm_wait: { approval_mode: "approve" },
            swarm: { approval_mode: "approve" },
          },
        },
      },
    }),
  };
  const common = {
    model: spec.slug,
    modelProvider: "openai",
    ...(!turn.readonly && { developerInstructions: rolePrompt(cfg, turn) }),
    cwd,
    approvalPolicy: "never",
    sandbox: turn.readonly ? "read-only" : "workspace-write",
    config,
  } as const;
  const threadId = !turn.readonly && (turn.forkSessionId || turn.resumeSessionId);
  if (threadId)
    return {
      method: turn.forkSessionId ? "thread/fork" : "thread/resume",
      params: { ...common, threadId, excludeTurns: true },
    } as const;
  return { method: "thread/start", params: { ...common, ephemeral: !!turn.readonly } } as const;
}

export function buildCodexTurnStartParams(threadId: string, turn: Turn, prompt: string) {
  return {
    threadId,
    cwd: turn.cwd,
    model: turn.spec.slug,
    approvalPolicy: "never",
    effort: turn.spec.reasoning_effort ?? null,
    input: [{ type: "text", text: prompt, text_elements: [] }],
  } as const;
}

function errorDetail(error: unknown) {
  const e = obj(error);
  const info = e.codexErrorInfo ?? e.data;
  const code = info == null ? "" : describe(info);
  // Preserve the wire code while also making camelCase limits visible to quota.pattern.
  const limit = /usageLimitExceeded|spendLimitExceeded|quotaExceeded/i.test(code) ? "quota exceeded" : "";
  return [str(error) || str(e.message), str(e.additionalDetails), code, limit, e.code === 429 ? "429" : ""]
    .filter(Boolean)
    .join(" ");
}

interface Reduction {
  events: TranscriptEvent[];
  session_id?: string;
  activity?: string;
  text?: string;
  error?: string;
  status?: "completed" | "failed" | "interrupted";
}

export function reduceCodexAppServerNotification(method: string, params: unknown): Reduction {
  const p = obj(params);
  const i = obj(p.item);
  const out: Reduction = { events: [] };
  function add(kind: TranscriptEvent["kind"], text: string, title?: string) {
    if (text.trim()) out.events.push({ kind, text, title, ts: nowIso() });
  }
  const tool = [str(i.server) || str(i.namespace), str(i.tool)].filter(Boolean).join(".");
  switch (method) {
    case "thread/started":
      out.session_id = str(obj(p.thread).id) || undefined;
      break;
    case "item/started":
      if (i.type === "commandExecution") out.activity = "Running " + str(i.command);
      else if (tool) out.activity = "Calling " + tool;
      else if (i.type === "reasoning") out.activity = "Reasoning";
      else if (i.type === "agentMessage") out.activity = "Drafting response";
      break;
    case "item/agentMessage/delta":
      out.activity = "Drafting response";
      break;
    case "item/reasoning/summaryTextDelta":
      out.activity = "Reasoning";
      break;
    case "item/mcpToolCall/progress":
      out.activity = str(p.message) || "Calling MCP tool";
      break;
    case "item/completed":
      switch (i.type) {
        case "reasoning":
          add("thinking", lines(i.summary).trim() || lines(i.content).trim() || str(i.text));
          break;
        case "agentMessage":
          out.text = str(i.text);
          add("text", out.text);
          break;
        case "commandExecution":
          add("command", [str(i.command), str(i.aggregatedOutput)].filter(Boolean).join("\n"));
          break;
        case "fileChange":
          add("file_change", describe(i.changes));
          break;
        case "mcpToolCall":
        case "dynamicToolCall":
          add("tool_use", describe(i.arguments), tool);
          break;
        case "webSearch":
          add("tool_use", describe(i.query ?? i.action), "web_search");
          break;
        case "plan":
          add("thinking", str(i.text), "Plan");
          break;
      }
      if (out.events.length && (i.status === "failed" || i.error || Number(i.exitCode) > 0))
        out.events.at(-1)!.status = "ERROR";
      break;
    case "error": {
      const detail = errorDetail(p.error) || "Codex error";
      if (p.willRetry === true) add("system", detail, "API retry");
      else {
        out.error = detail;
        add("error", detail);
      }
      break;
    }
    case "turn/completed": {
      const turn = obj(p.turn);
      if (turn.status === "completed") out.status = "completed";
      else if (turn.status === "interrupted") {
        out.status = "interrupted";
        out.error = "Worker turn interrupted";
      } else {
        out.status = "failed";
        out.error = errorDetail(turn.error) || undefined;
      }
      break;
    }
  }
  return out;
}

type ThreadRequest = ReturnType<typeof buildCodexThreadRequest>;
type ThreadResult = { thread: { id: string; forkedFromId?: string | null } };
type Rpc = {
  initialize: [
    {
      clientInfo: { name: string; title: string; version: string };
      capabilities: { experimentalApi: false; requestAttestation: false };
    },
    unknown,
  ];
  "account/read": [{ refreshToken: false }, { account: { type: string } | null }];
  "thread/start": [Extract<ThreadRequest, { method: "thread/start" }>["params"], ThreadResult];
  "thread/resume": [Exclude<ThreadRequest, { method: "thread/start" }>["params"], ThreadResult];
  "thread/fork": [Rpc["thread/resume"][0], ThreadResult];
  "turn/start": [ReturnType<typeof buildCodexTurnStartParams>, { turn: { id: string; status: string } }];
  "turn/interrupt": [{ threadId: string; turnId: string }, unknown];
  "thread/unsubscribe": [{ threadId: string }, unknown];
};

function respond(method: string) {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { result: { decision: "decline" } };
    case "item/permissions/requestApproval":
      return { result: { permissions: {}, scope: "turn" } };
    case "mcpServer/elicitation/request":
      return { result: { action: "decline", content: null, _meta: null } };
    case "item/tool/requestUserInput":
      return { result: { answers: {} } };
    case "applyPatchApproval":
    case "execCommandApproval":
      return { result: { decision: "denied" } };
    default:
      return { error: { code: -32601, message: "Non-interactive worker cannot handle interactive request" } };
  }
}

interface Subscription {
  notify(method: string, params: Obj): void;
  failed(error: Error): void;
}

interface ServerOptions {
  cwd?: string;
  readonly?: boolean;
  onPidChange?: (pid: number | null) => void;
}

const GRACE_MS = 2000;
const UNSUBSCRIBE_MS = 500;

// All mutable RPC state belongs to one process generation. A late response or
// exit from an old child must never touch a replacement server's subscriptions.
class Connection {
  readonly child: ChildProcessWithoutNullStreams;
  readonly ready: Promise<void>;
  readonly exited: Promise<void>;
  readonly subscriptions = new Map<string, Subscription>();
  users = 0; // Includes turns still initializing or acquiring their thread.
  private nextId = 1;
  private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private stderr = "";
  private failure?: Error;

  constructor(cfg: EngineConfig, options: ServerOptions, onExit: () => void) {
    const child = spawn(cfg.runtimes.codex.bin, buildCodexAppServerSpawnArgs(cfg), {
      cwd: options.cwd,
      env: buildWorkerEnv(cfg, options.readonly),
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.exited = new Promise<void>((resolve) => {
      const finish = (reason: string) => {
        if (this.failure) return;
        this.failure = new Error(
          ["Codex app-server " + reason, this.stderr.trim()].filter(Boolean).join(": "),
        );
        for (const pending of this.pending.values()) pending.reject(this.failure);
        this.pending.clear();
        for (const sub of this.subscriptions.values()) sub.failed(this.failure);
        this.subscriptions.clear();
        resolve();
        onExit();
      };
      child.once("error", (err) => finish(err.message));
      // Reap orphaned MCP processes before waiting for the last stderr bytes.
      // A descendant can otherwise keep the stdio pipes open after a crash.
      child.once("exit", () => this.kill());
      child.once("close", (code, signal) => finish("exited with " + (signal ?? code)));
    });
    child.stderr.setEncoding("utf8").on("data", (data) => {
      this.stderr = tail(this.stderr + data, 8000);
    });
    child.stdin.on("error", () => this.kill());
    const input = createInterface({ input: child.stdout, crlfDelay: Infinity });
    input.on("error", () => this.kill());
    input.on("line", (line) => {
      let msg: Obj;
      try {
        msg = obj(JSON.parse(line));
      } catch {
        this.stderr = tail(this.stderr + "\n" + line, 8000);
        return;
      }
      if (typeof msg.method === "string") {
        if (msg.id !== undefined) this.send({ id: msg.id, ...respond(msg.method) });
        else {
          const p = obj(msg.params);
          this.subscriptions.get(str(p.threadId))?.notify(msg.method, p);
        }
      } else if (typeof msg.id === "number") {
        const request = this.pending.get(msg.id);
        if (!request) return;
        this.pending.delete(msg.id);
        if (msg.error) request.reject(new Error(errorDetail(msg.error) || "Codex RPC failed"));
        else request.resolve(msg.result);
      }
    });
    this.ready = this.initialize().catch(async (err) => {
      this.kill();
      await this.exited;
      throw err;
    });
  }

  private async initialize() {
    await this.request("initialize", {
      clientInfo: { name: "triad-swarm", title: "Triad Swarm", version: ENGINE_VERSION },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    this.send({ method: "initialized" });
    const { account } = await this.request("account/read", { refreshToken: false });
    if (account && account.type !== "chatgpt") throw new Error("codex requires a subscription login");
  }

  private send(message: Obj) {
    if (this.child.stdin.writable)
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  request<M extends keyof Rpc>(method: M, params: Rpc[M][0], timeout = 30000): Promise<Rpc[M][1]> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise<Rpc[M][1]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Codex " + method + " timed out"));
      }, timeout);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as Rpc[M][1]);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.send({ id, method, params });
    });
  }

  unsubscribe(threadId: string) {
    return this.request("thread/unsubscribe", { threadId }, UNSUBSCRIBE_MS).catch(() => {});
  }

  kill() {
    if (!this.failure && this.child.pid) killProcessTree(this.child.pid);
  }

  async close() {
    this.child.stdin.end();
    const timer = setTimeout(() => this.kill(), GRACE_MS);
    await this.exited;
    clearTimeout(timer);
  }
}

export class CodexAppServer {
  private connection?: Connection;

  constructor(
    private readonly cfg: EngineConfig,
    private readonly options: ServerOptions = {},
  ) {}

  get pid() {
    return this.connection?.child.pid ?? null;
  }

  private ensureStarted() {
    if (!this.connection) {
      const connection = new Connection(this.cfg, this.options, () => {
        if (this.connection !== connection) return;
        this.connection = undefined;
        this.options.onPidChange?.(null);
      });
      this.connection = connection;
      if (this.pid) this.options.onPidChange?.(this.pid);
    }
    return this.connection;
  }

  async runTurn(turn: WorkerTurn) {
    turn.signal?.throwIfAborted();
    const request = buildCodexThreadRequest(this.cfg, turn);
    const server = this.ensureStarted();
    server.users++;
    let threadId: string | undefined;
    let turnId: string | undefined;
    let text = "";
    let failure: string | undefined;
    let cancelled: string | undefined;
    let timedOut = false;
    let settled = false;
    let reset = false;
    let grace: NodeJS.Timeout | undefined;
    let finish!: (error?: string) => void;
    const done = new Promise<void>((resolve) => {
      finish = (error) => {
        if (settled) return;
        settled = true;
        failure = error;
        resolve();
      };
    });
    function interrupt() {
      if (threadId && turnId)
        void server.request("turn/interrupt", { threadId, turnId }, GRACE_MS).catch(() => {});
    }
    function cancel(reason: string) {
      if (settled || cancelled) return;
      cancelled = reason;
      interrupt();
      grace = setTimeout(() => {
        if (server.users === 1) {
          reset = true;
          server.kill();
        }
        finish(reason);
      }, GRACE_MS);
    }
    const abort = () => cancel("Worker turn interrupted");
    const timer = setTimeout(() => {
      if (cancelled) return;
      timedOut = true;
      cancel("Worker turn timed out");
    }, turn.timeoutMs ?? this.cfg.timeouts.worker_turn_ms);
    turn.signal?.addEventListener("abort", abort, { once: true });

    // A single stdout chunk can contain both the turn/start response and all
    // the notifications. Queue until we know the returned turn ID.
    const early: [string, Obj][] = [];
    let lastActivity = "";
    let lastUpdate = 0;
    function notify(method: string, params: Obj) {
      if (settled) return;
      if (!turnId) {
        early.push([method, params]);
        return;
      }
      const id = str(params.turnId) || str(obj(params.turn).id);
      if (id !== turnId) return;
      const result = reduceCodexAppServerNotification(method, params);
      if (result.text !== undefined) text = result.text;
      if (result.error) failure = result.error;
      try {
        if (!cancelled) {
          for (const event of result.events) turn.onEvent?.(event);
          if (result.activity && (result.activity !== lastActivity || Date.now() - lastUpdate >= 1000)) {
            turn.onActivity?.(result.activity);
            lastActivity = result.activity;
            lastUpdate = Date.now();
          }
        }
      } catch (err) {
        cancel(String(err));
      }
      if (result.status) finish(result.status === "completed" ? undefined : failure || "Codex turn failed");
    }
    async function start() {
      await server.ready;
      if (settled || cancelled) return finish(cancelled);
      const { thread } = await server.request(request.method, request.params);
      if (!thread?.id) throw new Error("Codex returned no thread ID");
      if (server.subscriptions.has(thread.id)) throw new Error("Codex thread already in use");
      if (settled) return server.unsubscribe(thread.id);
      threadId = thread.id;
      if (cancelled) return finish(cancelled);
      server.subscriptions.set(threadId, { notify, failed: (err) => finish(err.message) });
      const result = await server.request(
        "turn/start",
        buildCodexTurnStartParams(threadId, turn, turn.prompt),
      );
      turnId = result.turn?.id;
      if (!turnId) throw new Error("Codex returned no turn ID");
      if (cancelled) interrupt();
      for (const [method, params] of early) notify(method, params);
      early.length = 0;
    }
    try {
      void start().catch((err) => finish(err instanceof Error ? err.message : String(err)));
      await done;
    } finally {
      clearTimeout(timer);
      clearTimeout(grace);
      turn.signal?.removeEventListener("abort", abort);
      server.users--;
      if (threadId) {
        server.subscriptions.delete(threadId);
        if (!reset) await server.unsubscribe(threadId);
      }
      if (reset) await server.exited;
    }
    const error = cancelled ?? failure;
    return { ok: !error, text: text.trim(), session_id: threadId, error, timedOut };
  }

  async close() {
    await this.connection?.close();
  }
}
