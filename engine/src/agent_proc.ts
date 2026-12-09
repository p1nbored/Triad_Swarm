import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ContextBudget } from "./beads_state";
import type { QuotaWatchdog } from "./board_store";
import { assertAllowedArgs, buildCleanEnv, modelSpec, runtimeBin, type EngineConfig } from "./config";
import { MissionAborted, type ControlChannel } from "./control";
import { atomicWriteFile, ensureDir, firstLine, tail, truncate } from "./fsx";
import type { JsonSchema } from "./schema";
import type { ModelAlias, Runtime } from "./types";

/**
 * Subscription-clean subprocess runner for `claude` and `codex`.
 *
 * Every child is launched with API keys stripped from its environment and
 * never with `claude --bare`, so both CLIs authenticate through their OAuth
 * subscription sessions. Output is consumed as a JSONL stream
 * (`claude --output-format stream-json`, `codex exec --json`) and reduced to
 * live activity lines for the Members tab.
 */

export interface SubagentSpec {
  description: string;
  prompt: string;
  model?: string;
  tools?: string[];
}

export interface AgentCall {
  /** Member name on the board, e.g. "be-astra". */
  agent: string;
  model: ModelAlias;
  cwd: string;
  prompt: string;
  access: "readonly" | "write";
  /** Provider-dialect schema; requests structured output. */
  schema?: JsonSchema;
  timeoutMs: number;
  /** Claude only: inline subagents (`--agents`), streamed via --forward-subagent-text. */
  subagents?: Record<string, SubagentSpec>;
  /** Board member that forwarded subagent lines are attributed to. */
  subagentMember?: string;
  /** Claude only: shell commands a writing agent may run (the mission's own gate commands). */
  allowCommands?: string[];
  /** Claude only: path to an MCP config JSON file (`--mcp-config`). */
  mcpConfigFile?: string;
  /** Claude only: additional MCP or built-in tool permissions appended to `--allowedTools`. */
  extraAllowedTools?: string[];
  /** Codex only: extra `-c key=value` overrides (e.g. `mcp_servers.triad_board...`). */
  codexConfigOverrides?: string[];
  /** Codex only: allow running outside a Git repository (doctor probes). */
  skipGitCheck?: boolean;
}

export interface AgentOutcome {
  ok: boolean;
  text: string;
  structured?: unknown;
  error?: string;
  exitCode: number | null;
  quotaLimited: boolean;
  timedOut: boolean;
  steps: number;
  durationMs: number;
  usage?: { input_tokens?: number; output_tokens?: number };
}

export interface ExecHooks {
  onActivity?: (line: string, isStep: boolean) => void;
  onStall?: (idleMs: number) => void;
  onRecover?: () => void;
  onSpawn?: (child: ChildProcess) => void;
}

export interface ExecOptions {
  /** Directory for the raw event log and scratch files. */
  scratchDir: string;
  idleStallMs?: number;
  isQuota?: (text: string) => boolean;
  hooks?: ExecHooks;
}

// ---------------------------------------------------------------- command lines

/** Gate commands may be chained; every sub-command needs its own allow rule. */
function bashRules(commands: string[]): string[] {
  const rules = new Set<string>();
  for (const command of commands) {
    for (const part of command.split(/&&|\|\||;/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      rules.add(`Bash(${trimmed})`);
      rules.add(`Bash(${trimmed} *)`);
    }
  }
  return Array.from(rules);
}

export function buildClaudeArgs(cfg: EngineConfig, call: AgentCall): string[] {
  const rt = cfg.models.runtimes.claude;
  const args = [
    "-p",
    "--model",
    modelSpec(cfg, call.model).slug,
    "--output-format",
    "stream-json",
    "--verbose",
    ...rt.base_args,
    ...(call.access === "readonly" ? rt.readonly_args : rt.worker_args),
  ];
  if (call.mcpConfigFile) args.push("--mcp-config", call.mcpConfigFile);
  if (call.schema) args.push("--json-schema", JSON.stringify(call.schema));
  if (call.subagents && Object.keys(call.subagents).length > 0) {
    args.push("--agents", JSON.stringify(call.subagents), "--forward-subagent-text");
  }
  if (call.access === "write") {
    const tools = [
      ...(rt.worker_allowed_tools ?? []),
      ...bashRules(call.allowCommands ?? []),
      ...(call.extraAllowedTools ?? []),
    ];
    // The tool that launches a subagent has been named both ways across CLI versions.
    if (call.subagents && Object.keys(call.subagents).length > 0) tools.push("Agent", "Task");
    // Variadic flag: keep it last. The prompt arrives on stdin, so nothing follows.
    if (tools.length > 0) args.push("--allowedTools", ...Array.from(new Set(tools)));
  }
  assertAllowedArgs(cfg, "claude", args);
  return args;
}

export function buildCodexArgs(
  cfg: EngineConfig,
  call: AgentCall,
  files: { lastMessage: string; schema?: string }
): string[] {
  const rt = cfg.models.runtimes.codex;
  const args = [
    "exec",
    "-m",
    modelSpec(cfg, call.model).slug,
    ...(call.access === "readonly" ? rt.readonly_args : rt.worker_args),
    "--json",
    ...rt.base_args,
    "-C",
    call.cwd,
    "-o",
    files.lastMessage,
  ];
  if (files.schema) args.push("--output-schema", files.schema);
  for (const override of [...(rt.config_overrides ?? []), ...(call.codexConfigOverrides ?? [])]) {
    args.push("-c", override);
  }
  if (call.skipGitCheck) args.push("--skip-git-repo-check");
  args.push("-"); // prompt on stdin
  assertAllowedArgs(cfg, "codex", args);
  return args;
}

// ---------------------------------------------------------------- stream reduction

interface StreamState {
  steps: number;
  lastText: string;
  errors: string[];
  result?: Record<string, unknown>;
  usage?: { input_tokens?: number; output_tokens?: number };
}

type Emit = (line: string, isStep: boolean) => void;

function describeTool(name: string, input: unknown): string {
  const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const detail = args.file_path ?? args.path ?? args.command ?? args.pattern ?? args.description ?? args.prompt ?? args.url ?? "";
  return truncate(`${name} ${typeof detail === "string" ? detail : ""}`.trim().replace(/\s+/g, " "), 140);
}

export function reduceClaudeEvent(ev: Record<string, unknown>, state: StreamState, emit: Emit): void {
  if (ev.type === "assistant") {
    // --forward-subagent-text tags subagent output with the spawning tool call.
    const prefix = ev.parent_tool_use_id ? "↳ " : "";
    const message = ev.message as { content?: unknown; usage?: StreamState["usage"] } | undefined;
    const blocks = Array.isArray(message?.content) ? (message?.content as Array<Record<string, unknown>>) : [];
    for (const block of blocks) {
      if (block.type === "tool_use") {
        state.steps += 1;
        emit(prefix + describeTool(String(block.name ?? "tool"), block.input), true);
      } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        if (!prefix) state.lastText = block.text;
        emit(prefix + truncate(firstLine(block.text), 140), false);
      }
    }
  } else if (ev.type === "system" && ev.subtype === "api_retry") {
    // The CLI retries transient throttling itself; surface it but do not fail.
    emit(`API retry ${ev.attempt ?? "?"}/${ev.max_retries ?? "?"} (${ev.error ?? ev.error_status ?? "error"})`, false);
  } else if (ev.type === "result") {
    state.result = ev;
    const usage = ev.usage as Record<string, unknown> | undefined;
    if (usage) {
      state.usage = {
        input_tokens: typeof usage.input_tokens === "number" ? usage.input_tokens : undefined,
        output_tokens: typeof usage.output_tokens === "number" ? usage.output_tokens : undefined,
      };
    }
  }
}

export function reduceCodexEvent(ev: Record<string, unknown>, state: StreamState, emit: Emit): void {
  const item = (ev.item ?? {}) as Record<string, unknown>;
  if (ev.type === "item.started" && item.type === "command_execution") {
    state.steps += 1;
    emit(truncate(`$ ${String(item.command ?? "")}`.replace(/\s+/g, " "), 140), true);
  } else if (ev.type === "item.completed") {
    if (item.type === "agent_message" && typeof item.text === "string") {
      state.lastText = item.text;
      emit(truncate(firstLine(item.text), 140), false);
    } else if (item.type === "file_change") {
      const changes = Array.isArray(item.changes) ? (item.changes as Array<{ path?: string; kind?: string }>) : [];
      state.steps += 1;
      emit(truncate(`Edit ${changes.map((c) => c.path).filter(Boolean).join(", ")}`, 140), true);
    } else if (item.type === "mcp_tool_call" || item.type === "web_search") {
      state.steps += 1;
      emit(truncate(`${item.type} ${String(item.tool ?? item.query ?? "")}`, 140), true);
    } else if (item.type === "error" && typeof item.message === "string") {
      state.errors.push(item.message);
    }
  } else if (ev.type === "turn.completed") {
    const usage = ev.usage as Record<string, unknown> | undefined;
    if (usage) {
      state.usage = {
        input_tokens: typeof usage.input_tokens === "number" ? usage.input_tokens : undefined,
        output_tokens: typeof usage.output_tokens === "number" ? usage.output_tokens : undefined,
      };
    }
  } else if (ev.type === "turn.failed") {
    const error = ev.error as { message?: string } | undefined;
    state.errors.push(error?.message ?? "turn failed");
  } else if (ev.type === "error" && typeof ev.message === "string") {
    state.errors.push(ev.message);
  }
}

/** Models occasionally wrap JSON in prose or a fence despite a schema. */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // fall through
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced) {
    try {
      return JSON.parse(fenced[1]);
    } catch {
      // fall through
    }
  }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      // fall through
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- single execution

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal); // the child leads its own process group
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

let callCounter = 0;

/** Runs one agent invocation to completion. Never throws for agent-side failures. */
export function execAgent(cfg: EngineConfig, call: AgentCall, opts: ExecOptions): Promise<AgentOutcome> {
  const runtime: Runtime = modelSpec(cfg, call.model).runtime;
  const started = Date.now();
  callCounter += 1;
  ensureDir(opts.scratchDir);
  const stem = join(opts.scratchDir, `${call.agent.replace(/[^A-Za-z0-9_-]/g, "_")}.${process.pid}.${callCounter}`);
  const logFile = `${stem}.jsonl`;
  const lastMessage = `${stem}.last.txt`;
  const schemaFile = `${stem}.schema.json`;

  let args: string[];
  if (runtime === "claude") {
    args = buildClaudeArgs(cfg, call);
  } else {
    if (call.schema) atomicWriteFile(schemaFile, JSON.stringify(call.schema));
    args = buildCodexArgs(cfg, call, { lastMessage, schema: call.schema ? schemaFile : undefined });
  }

  const state: StreamState = { steps: 0, lastText: "", errors: [] };
  const emit: Emit = (line, isStep) => opts.hooks?.onActivity?.(line, isStep);
  const reduce = runtime === "claude" ? reduceClaudeEvent : reduceCodexEvent;

  return new Promise<AgentOutcome>((resolvePromise) => {
    let child: ChildProcess;
    try {
      child = spawn(runtimeBin(cfg, runtime), args, {
        cwd: call.cwd,
        env: buildCleanEnv(cfg),
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
    } catch (err) {
      resolvePromise({
        ok: false,
        text: "",
        error: `Failed to launch ${runtime}: ${(err as Error).message}`,
        exitCode: null,
        quotaLimited: false,
        timedOut: false,
        steps: 0,
        durationMs: Date.now() - started,
      });
      return;
    }
    opts.hooks?.onSpawn?.(child);

    let stderr = "";
    let buffer = "";
    let timedOut = false;
    let stalled = false;
    let settled = false;
    let lastOutput = Date.now();

    const hardTimer = setTimeout(() => {
      timedOut = true;
      killTree(child, "SIGTERM");
      setTimeout(() => killTree(child, "SIGKILL"), 5000).unref();
    }, call.timeoutMs);

    const idleMs = opts.idleStallMs ?? 0;
    const stallTimer =
      idleMs > 0
        ? setInterval(
            () => {
              const idle = Date.now() - lastOutput;
              if (!stalled && idle >= idleMs) {
                stalled = true;
                opts.hooks?.onStall?.(idle);
              }
            },
            Math.max(250, Math.min(5000, Math.floor(idleMs / 4)))
          )
        : null;

    const consume = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        appendFileSync(logFile, trimmed + "\n");
      } catch {
        // the log is diagnostic only
      }
      if (!trimmed.startsWith("{")) return;
      try {
        reduce(JSON.parse(trimmed) as Record<string, unknown>, state, emit);
      } catch {
        // tolerate a non-JSON line in the stream
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      lastOutput = Date.now();
      if (stalled) {
        stalled = false;
        opts.hooks?.onRecover?.();
      }
      buffer += chunk.toString("utf8");
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        consume(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = tail(stderr + chunk.toString("utf8"), 16000);
    });

    const finish = (exitCode: number | null, launchError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (stallTimer) clearInterval(stallTimer);
      if (buffer.trim()) consume(buffer);

      let text = state.lastText;
      let structured: unknown;
      let failed = exitCode !== 0 || timedOut || Boolean(launchError);
      let errorText = launchError ?? "";

      if (runtime === "claude") {
        const result = state.result;
        if (result) {
          if (typeof result.result === "string" && result.result) text = result.result;
          if (result.is_error === true) {
            failed = true;
            errorText = text || String(result.subtype ?? "error");
          }
          structured = result.structured_output;
        } else if (!failed) {
          failed = true;
          errorText = "claude exited without a result event";
        }
      } else {
        if (existsSync(lastMessage)) {
          const final = readFileSync(lastMessage, "utf8");
          if (final.trim()) text = final;
        }
        if (state.errors.length > 0) {
          failed = true;
          errorText = state.errors.join("; ");
        }
      }
      rmSync(lastMessage, { force: true });
      rmSync(schemaFile, { force: true });

      if (call.schema && !failed) {
        if (structured === undefined || structured === null) structured = extractJson(text);
        if (structured === undefined || structured === null) {
          failed = true;
          errorText = "agent returned no structured output";
        }
      }
      if (failed && !errorText) {
        errorText = timedOut
          ? `timed out after ${Math.round(call.timeoutMs / 1000)}s`
          : tail(stderr.trim(), 600) || `${runtime} exited with code ${exitCode}`;
      }
      // Only failure output is scanned: an agent discussing HTTP 429 in its
      // answer must not be mistaken for a throttled account.
      const quotaLimited = failed && !timedOut && Boolean(opts.isQuota?.(`${errorText}\n${stderr}`));

      resolvePromise({
        ok: !failed,
        text,
        structured: failed ? undefined : structured,
        error: failed ? truncate(errorText, 1200) : undefined,
        exitCode,
        quotaLimited,
        timedOut,
        steps: state.steps,
        durationMs: Date.now() - started,
        usage: state.usage,
      });
    };

    child.on("error", (err) => finish(null, `Failed to launch ${runtime}: ${err.message}`));
    child.on("close", (code) => finish(code));
    child.stdin?.on("error", () => undefined); // child may exit before reading the prompt
    child.stdin?.end(call.prompt);
  });
}

// ---------------------------------------------------------------- supervised runner

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) await new Promise<void>((res) => this.waiters.push(res));
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.waiters.shift()?.();
    };
  }
}

export interface RunnerHooks {
  onStart?: (call: AgentCall, attempt: number) => void;
  onActivity?: (call: AgentCall, line: string, isStep: boolean) => void;
  onStall?: (call: AgentCall, idleMs: number) => void;
  onRecover?: (call: AgentCall) => void;
  onFinish?: (call: AgentCall, outcome: AgentOutcome) => void;
}

/**
 * Wraps `execAgent` with everything a mission needs around a call: the 15%
 * context backstop, concurrency limits, the pause/abort gate, and the quota
 * watchdog's hold-and-retry.
 */
export class AgentRunner {
  private readonly total: Semaphore;
  private readonly perRuntime: Record<Runtime, Semaphore>;
  private readonly children = new Set<ChildProcess>();
  private stopped = false;
  peakUtilization = 0;
  invocations = 0;

  constructor(
    private readonly cfg: EngineConfig,
    private readonly deps: {
      control: ControlChannel;
      watchdog: QuotaWatchdog;
      budget: ContextBudget;
      scratchDir: string;
      hooks?: RunnerHooks;
    }
  ) {
    const limits = cfg.models.concurrency;
    this.total = new Semaphore(limits.max_total);
    this.perRuntime = {
      claude: new Semaphore(limits.per_runtime.claude),
      codex: new Semaphore(limits.per_runtime.codex),
    };
    deps.control.onAbort(() => this.killAll());
  }

  killAll(): void {
    for (const child of this.children) killTree(child, "SIGTERM");
    setTimeout(() => {
      for (const child of this.children) killTree(child, "SIGKILL");
    }, 3000).unref();
  }

  /** Process shutdown: stop every child and refuse to launch another. */
  shutdown(): void {
    this.stopped = true;
    this.killAll();
  }

  private assertRunning(): void {
    if (this.stopped) throw new MissionAborted("The supervisor is shutting down");
  }

  async run(call: AgentCall): Promise<AgentOutcome> {
    const { control, watchdog, budget, hooks } = this.deps;
    const limit = budget.maxPromptBytes(call.model);
    const bytes = Buffer.byteLength(call.prompt, "utf8");
    if (bytes > limit) {
      throw new Error(`Prompt for ${call.agent} is ${bytes} bytes; the 15% context budget for ${call.model} is ${limit}`);
    }
    this.peakUtilization = Math.max(this.peakUtilization, budget.utilization(call.model, call.prompt));

    const spec = modelSpec(this.cfg, call.model);
    for (let attempt = 0; ; attempt += 1) {
      await watchdog.waitUntilClear(spec.provider, () => control.check());
      await control.gate();
      const releaseTotal = await this.total.acquire();
      const releaseRuntime = await this.perRuntime[spec.runtime].acquire();
      let outcome: AgentOutcome;
      try {
        await control.gate();
        this.assertRunning();
        hooks?.onStart?.(call, attempt);
        this.invocations += 1;
        let spawned: ChildProcess | undefined;
        outcome = await execAgent(this.cfg, call, {
          scratchDir: this.deps.scratchDir,
          idleStallMs: this.cfg.models.timeouts.idle_stall_ms,
          isQuota: (text) => watchdog.matches(text),
          hooks: {
            onActivity: (line, isStep) => hooks?.onActivity?.(call, line, isStep),
            onStall: (idle) => hooks?.onStall?.(call, idle),
            onRecover: () => hooks?.onRecover?.(call),
            onSpawn: (child) => {
              spawned = child;
              this.children.add(child);
            },
          },
        });
        if (spawned) this.children.delete(spawned);
      } finally {
        releaseRuntime();
        releaseTotal();
      }
      control.refresh();
      control.check();
      this.assertRunning();

      if (outcome.quotaLimited) {
        const hit = watchdog.trip(spec.provider, call.agent, outcome.error ?? "rate limited", attempt);
        if (hit) {
          await watchdog.pauseFor(hit, () => control.check());
          continue;
        }
      }
      hooks?.onFinish?.(call, outcome);
      return outcome;
    }
  }
}
