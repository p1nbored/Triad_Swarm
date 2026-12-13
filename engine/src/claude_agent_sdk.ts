import { rolePrompt, userQuestionTarget, workerToolArgs } from "./roles";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  query,
  type Options,
  type Query,
  type SpawnedProcess,
  type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { assertAllowedArgs, buildWorkerEnv, normalizeEffort, type EngineConfig } from "./config";
import { killProcessTree, nowIso, tail, truncate } from "./fsx";
import type { TranscriptEvent } from "./types";
import type { Turn, WorkerTurn } from "./worker_proc";

// The SDK appends extraArgs last. Keep them from replacing the transport,
// settings, tool policy or session chosen for this turn.
const reserved = new Set([
  "input-format",
  "output-format",
  "print",
  "sdk-url",
  "model",
  "effort",
  "permission-mode",
  "permission-prompts",
  "permission-prompt-tool",
  "mcp-config",
  "setting-sources",
  "settings",
  "managed-settings",
  "allowedTools",
  "allowed-tools",
  "disallowedTools",
  "disallowed-tools",
  "tools",
  "disable-slash-commands",
  "resume",
  "continue",
  "fork-session",
  "session-id",
  "no-session-persistence",
]);

function parseFlags(cfg: EngineConfig, args: string[]) {
  assertAllowedArgs(cfg, "claude", args);
  const flags: Record<string, string | null> = {};
  for (let i = 0; i < args.length; i++) {
    const match = /^--([a-zA-Z][\w-]*)(?:=(.*))?$/s.exec(args[i]);
    if (!match || match[1] in flags) throw new Error("Invalid or duplicate Claude flag: " + args[i]);
    const [, key, value] = match;
    flags[key] = value ?? (args[i + 1] && !args[i + 1].startsWith("-") ? args[++i] : null);
  }
  return flags;
}

type SdkHooks = Pick<Options, "abortController" | "spawnClaudeCodeProcess" | "stderr">;

export function buildClaudeSdkOptions(cfg: EngineConfig, turn: Turn, extras: SdkHooks = {}): Options {
  const runtime = cfg.runtimes.claude;
  const flags = parseFlags(cfg, turn.readonly ? runtime.readonly_args : runtime.worker_args);
  const defaultMode = turn.readonly ? "plan" : "acceptEdits";
  const mode = "permission-mode" in flags ? flags["permission-mode"] : defaultMode;
  if (
    (turn.readonly && mode !== "plan") ||
    (mode !== "default" && mode !== "acceptEdits" && mode !== "plan" && mode !== "dontAsk" && mode !== "auto")
  )
    throw new Error("Invalid Claude permission mode: " + mode);
  delete flags["permission-mode"];
  if (turn.readonly && flags["no-session-persistence"] === null) delete flags["no-session-persistence"];

  const extraArgs = parseFlags(cfg, runtime.base_args);
  for (const key of Object.keys(flags)) {
    if (key in extraArgs) throw new Error("Duplicate Claude flag: --" + key);
    extraArgs[key] = flags[key];
  }
  for (const key of Object.keys(extraArgs)) {
    if (reserved.has(key)) throw new Error("Forbidden Claude override: --" + key);
  }
  const options: Options = {
    ...extras,
    pathToClaudeCodeExecutable: runtime.bin,
    model: turn.spec.slug,
    effort: normalizeEffort(turn.spec.reasoning_effort),
    cwd: turn.cwd,
    env: buildWorkerEnv(cfg, turn.readonly),
    strictMcpConfig: false,
    settingSources: ["user", "project", "local"],
    persistSession: !turn.readonly,
    permissionMode: mode,
    extraArgs,
  };
  if (turn.readonly) return { ...options, permissionPrompts: "none" };

  const resume = turn.forkSessionId || turn.resumeSessionId;
  return {
    ...options,
    ...(resume && { resume }),
    ...(turn.forkSessionId && { forkSession: true }),
    // A resumed session can acquire a new lead or be forked for a different role.
    systemPrompt: { type: "preset", preset: "claude_code", append: rolePrompt(cfg, turn), snapshot: false },
    skills: "all",
    mcpServersDelivery: "argv",
    mcpServers: {
      swarm_board: {
        command: process.execPath,
        args: workerToolArgs(cfg, turn),
      },
    },
    // Bare allowedTools entries would shadow this callback.
    canUseTool: async (toolName, input) =>
      toolName === "AskUserQuestion"
        ? {
            behavior: "deny",
            message: `Non-interactive swarm worker: use post_message to ask @${userQuestionTarget(turn)} or peers instead.`,
          }
        : { behavior: "allow", updatedInput: input },
  };
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const str = (v: unknown) => (typeof v === "string" ? v : "");
function describe(v: unknown) {
  return truncate(str(v) || JSON.stringify(v ?? ""), 2000);
}
interface Reduction {
  events: TranscriptEvent[];
  session_id?: string;
  text?: string;
  error?: string;
}
function event(kind: TranscriptEvent["kind"], text: string, title?: string): TranscriptEvent {
  return { ts: nowIso(), kind, text, title };
}
export function reduceClaudeEvent(raw: unknown): Reduction {
  const ev = obj(raw);
  const out: Reduction = { events: [], session_id: str(ev.session_id) || undefined };
  if (ev.type === "assistant") {
    const blocks = obj(ev.message).content;
    for (const b of Array.isArray(blocks) ? blocks.map(obj) : []) {
      if (b.type === "thinking") out.events.push(event("thinking", str(b.thinking)));
      if (b.type === "tool_use") out.events.push(event("tool_use", describe(b.input), str(b.name)));
      if (b.type === "text") {
        out.text = (out.text ?? "") + str(b.text);
        out.events.push(event("text", str(b.text)));
      }
    }
    if (ev.error) out.error = [describe(ev.error), out.text].filter(Boolean).join(" ");
  } else if (ev.type === "user" && Array.isArray(obj(ev.message).content)) {
    for (const value of obj(ev.message).content as unknown[]) {
      const block = obj(value);
      if (block.type === "tool_result")
        out.events.push({
          ...event("tool_use", block.is_error ? "Tool failed" : "Tool completed", "Tool result"),
          status: block.is_error ? "ERROR" : "DONE",
        });
    }
  } else if (ev.type === "result") {
    if (ev.is_error || ev.subtype !== "success") {
      const errors = Array.isArray(ev.errors) ? ev.errors.map(describe).join("\n") : str(ev.errors);
      const subtype = ev.subtype === "success" ? "" : str(ev.subtype);
      out.error = str(ev.result) || errors || subtype || "Claude turn failed";
    } else out.text = str(ev.result) || undefined;
  } else if (ev.type === "system" && ev.subtype === "api_retry")
    out.events.push(event("system", describe(ev), "API retry"));
  else if (ev.type === "error") out.error = describe(ev.error ?? ev.message);
  if (out.error) out.events.push(event("error", out.error));
  return out;
}

export async function runClaudeSdkTurn(cfg: EngineConfig, turn: WorkerTurn) {
  turn.signal?.throwIfAborted();
  const abortController = new AbortController();
  let child: ChildProcessWithoutNullStreams | undefined;
  let closed: Promise<void> | undefined;
  let stderr = "";
  let callbackError: { cause: unknown } | undefined;
  let timedOut = false;
  let sentSignal: NodeJS.Signals | undefined;

  function kill(signal: NodeJS.Signals = "SIGKILL") {
    if (!child?.pid) return false;
    // Abort, SDK close and finally can run before Node delivers 'exit'.
    // macOS can return EPERM on a second signal to a dying group.
    if (sentSignal === "SIGKILL" || sentSignal === signal) return true;
    killProcessTree(child.pid, signal);
    sentSignal = signal;
    return true;
  }
  function cancel() {
    // The SDK forwards abort after a grace period. Stop the whole group now.
    abortController.abort();
    kill();
  }
  function spawnClaudeCodeProcess(opts: SpawnOptions): SpawnedProcess {
    assertAllowedArgs(cfg, "claude", opts.args);
    abortController.signal.throwIfAborted();
    opts.signal.throwIfAborted();
    const proc = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = proc;
    const onAbort = () => kill();
    opts.signal.addEventListener("abort", onAbort, { once: true });
    proc.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr = tail(stderr + chunk, 8000);
    });
    proc.once("exit", (code) => {
      // A crashed CLI can leave descendants holding its stdio open.
      if (code !== 0) kill();
    });
    closed = new Promise<void>((resolve) => {
      proc.once("close", () => {
        opts.signal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
    try {
      if (proc.pid) turn.onSpawn?.(proc.pid);
    } catch (cause) {
      callbackError = { cause };
      cancel();
    }
    return {
      stdin: proc.stdin,
      stdout: proc.stdout,
      get killed() {
        return sentSignal !== undefined;
      },
      get exitCode() {
        return proc.exitCode;
      },
      get signalCode() {
        return proc.signalCode;
      },
      kill,
      on: proc.on.bind(proc),
      once: proc.once.bind(proc),
      off: proc.off.bind(proc),
    };
  }

  const options = buildClaudeSdkOptions(cfg, turn, { abortController, spawnClaudeCodeProcess });
  const timer = setTimeout(() => {
    timedOut = true;
    cancel();
  }, turn.timeoutMs ?? cfg.timeouts.worker_turn_ms);
  turn.signal?.addEventListener("abort", cancel, { once: true });
  let stream: Query | undefined;
  let text = "";
  let session_id: string | undefined;
  let failure: string | undefined;
  let sdkError: string | undefined;
  let completed = false;
  try {
    stream = query({ prompt: turn.prompt, options });
    for await (const msg of stream) {
      const result = reduceClaudeEvent(msg);
      session_id = result.session_id ?? session_id;
      if (result.text !== undefined) text = result.text;
      if (result.error) failure = result.error;
      if (msg.type === "result" && !result.error) {
        completed = true;
        failure = undefined;
      }
      try {
        for (const event of result.events) turn.onEvent?.(event);
        if (msg.type === "tool_progress") turn.onActivity?.("Calling " + msg.tool_name);
      } catch (cause) {
        callbackError = { cause };
        cancel();
        break;
      }
    }
  } catch (err) {
    // A nonzero exit can throw after the CLI has already explained the failure.
    sdkError = err instanceof Error ? err.message : String(err);
  } finally {
    clearTimeout(timer);
    turn.signal?.removeEventListener("abort", cancel);
    stream?.close();
    if (child?.exitCode === null && !child.signalCode) kill();
    await closed;
  }

  if (turn.isParked?.()) return { ok: true, text: "", session_id, error: undefined, timedOut: false };
  if (callbackError) throw callbackError.cause;
  if (timedOut) failure = "Worker turn timed out";
  else {
    turn.signal?.throwIfAborted();
    if (sdkError || !completed || child?.exitCode !== 0)
      failure ||= stderr.trim() || sdkError || "Claude exited without a successful result";
  }
  return { ok: !failure, text: text.trim(), session_id, error: failure, timedOut };
}
