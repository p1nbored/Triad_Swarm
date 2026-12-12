import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { assertAllowedArgs, buildCleanEnv, type EngineConfig, type ModelSpec } from "./config";
import { ensureDir, killProcessTree, nowIso, readText, tail, truncate } from "./fsx";
import type { TranscriptEvent } from "./types";

interface Turn {
  spec: ModelSpec;
  agent: string;
  cwd: string;
  swarmDir: string;
  readonly?: boolean;
  resumeSessionId?: string | null;
  forkSessionId?: string | null;
}
const toolNames = ["board_post", "board_read", "board_wait", "swarm"];
const mcpArgs = (cfg: EngineConfig, t: Turn) => [
  cfg.cliBundle,
  "mcp-worker",
  "--swarm-dir",
  t.swarmDir,
  "--agent",
  t.agent,
];

export function buildClaudeArgs(cfg: EngineConfig, t: Turn, workerMcpFile: string) {
  const r = cfg.runtimes.claude;
  const args = ["-p", "--model", t.spec.slug, "--output-format", "stream-json", "--verbose", ...r.base_args];
  if (t.readonly) args.push(...r.readonly_args);
  else {
    args.push(
      "--mcp-config",
      workerMcpFile,
      ...r.worker_args,
      "--allowedTools",
      ...r.worker_allowed_tools,
      ...toolNames.map((n) => "mcp__swarm_board__" + n),
    );
    if (t.forkSessionId) args.push("--resume", t.forkSessionId, "--fork-session");
    else if (t.resumeSessionId) args.push("--resume", t.resumeSessionId);
  }
  if (t.spec.reasoning_effort) args.push("--effort", t.spec.reasoning_effort);
  assertAllowedArgs(cfg, "claude", args);
  return args;
}

export function buildCodexArgs(cfg: EngineConfig, t: Turn, lastMsgFile: string) {
  const r = cfg.runtimes.codex;
  const id = !t.readonly && (t.forkSessionId || t.resumeSessionId);
  const args = ["exec"];
  if (id) args.push(t.forkSessionId ? "fork" : "resume", id);
  args.push("-m", t.spec.slug, ...r.base_args);
  if (!id) args.push(...(t.readonly ? r.readonly_args : r.worker_args));
  args.push("--json");
  if (t.readonly) args.push("--skip-git-repo-check");
  if (!id) args.push("-C", t.cwd);
  args.push("-o", lastMsgFile);
  if (id) args.push("-c", 'sandbox_mode="workspace-write"');
  for (const override of r.config_overrides) args.push("-c", override);
  if (t.spec.reasoning_effort) args.push("-c", "model_reasoning_effort=" + JSON.stringify(t.spec.reasoning_effort));
  if (!t.readonly)
    args.push(
      "-c",
      'mcp_servers.swarm_board.command="node"',
      "-c",
      "mcp_servers.swarm_board.args=" + JSON.stringify(mcpArgs(cfg, t)),
    );
  args.push("-");
  assertAllowedArgs(cfg, "codex", args);
  return args;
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
    if (ev.error) out.error = str(ev.error) + " " + (out.text ?? "");
  } else if (ev.type === "result") {
    if (ev.is_error || (ev.subtype && ev.subtype !== "success"))
      out.error = str(ev.result) || describe(ev.errors ?? ev.subtype);
    else out.text = str(ev.result) || undefined;
  } else if (ev.type === "system" && ev.subtype === "api_retry")
    out.events.push(event("system", describe(ev), "API retry"));
  else if (ev.type === "error") out.error = describe(ev.error ?? ev.message);
  if (out.error) out.events.push(event("error", out.error));
  return out;
}
export function reduceCodexEvent(raw: unknown): Reduction {
  const ev = obj(raw);
  const out: Reduction = { events: [], session_id: str(ev.thread_id) || undefined };
  const i = obj(ev.item);
  if (ev.type === "error" || ev.type === "turn.failed") {
    out.error = str(ev.message) || describe(obj(ev.error).message ?? ev.error);
    out.events.push(event("error", out.error));
  } else if (ev.type === "item.started" || ev.type === "item.completed" || ev.type === "item.updated") {
    if (i.type === "reasoning") out.events.push(event("thinking", str(i.text)));
    if (i.type === "agent_message") {
      out.text = str(i.text);
      out.events.push(event("text", out.text));
    }
    if (i.type === "command_execution")
      out.events.push(event("command", [str(i.command), str(i.aggregated_output)].filter(Boolean).join("\n")));
    if (i.type === "file_change") out.events.push(event("file_change", describe(i.changes)));
    if (i.type === "mcp_tool_call")
      out.events.push(event("tool_use", describe(i.arguments), [i.server, i.tool].join(".")));
    if (i.type === "web_search") out.events.push(event("tool_use", describe(i.query ?? i.action), "web_search"));
    if (i.type === "error") out.events.push(event("error", describe(i.message)));
  }
  return out;
}

export async function execWorkerTurn(
  cfg: EngineConfig,
  t: Turn & {
    prompt: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    onSpawn?: (pid: number) => void;
    onEvent?: (e: TranscriptEvent) => void;
  },
) {
  const rt = t.spec.runtime;
  const temp = mkdtempSync(join(ensureDir(join(t.swarmDir, "scratch")), "turn-"));
  try {
    const mcp = join(temp, "mcp.json"),
      last = join(temp, "last.txt");
    if (rt === "claude" && !t.readonly)
      writeFileSync(mcp, JSON.stringify({ mcpServers: { swarm_board: { command: "node", args: mcpArgs(cfg, t) } } }));
    const args = rt === "claude" ? buildClaudeArgs(cfg, t, mcp) : buildCodexArgs(cfg, t, last);
    t.signal?.throwIfAborted();
    const env = buildCleanEnv(cfg);
    if (!t.readonly) {
      const { name, email } = cfg.worktree.commit_author;
      env.GIT_AUTHOR_NAME ??= name;
      env.GIT_AUTHOR_EMAIL ??= email;
      env.GIT_COMMITTER_NAME ??= name;
      env.GIT_COMMITTER_EMAIL ??= email;
    }
    const child = spawn(cfg.runtimes[rt].bin, args, {
      cwd: t.cwd,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const kill = () => {
      if (child.pid) killProcessTree(child.pid);
    };
    let text = "",
      failure = "",
      stderr = "",
      session_id: string | undefined,
      callbackError: unknown;
    const closed = new Promise<number | null>((done) => {
      child.once("error", (err) => {
        failure = err.message;
      });
      child.once("close", done);
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, t.timeoutMs ?? cfg.timeouts.worker_turn_ms);
    t.signal?.addEventListener("abort", kill, { once: true });
    try {
      if (child.pid) t.onSpawn?.(child.pid);
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      lines.on("line", (line) => {
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          stderr = tail(stderr + "\n" + line, 8000);
          return;
        }
        try {
          const result = rt === "claude" ? reduceClaudeEvent(raw) : reduceCodexEvent(raw);
          session_id = result.session_id ?? session_id;
          if (result.text) text = result.text;
          if (result.error) failure = result.error;
          // Codex can reconnect after a transient stream error.
          if (obj(raw).type === "turn.completed" || (obj(raw).type === "result" && obj(raw).subtype === "success"))
            failure = "";
          for (const e of result.events) t.onEvent?.(e);
        } catch (err) {
          callbackError = err;
          kill();
        }
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr = tail(stderr + chunk, 8000);
      });
      child.stdin.on("error", () => {}); // A CLI may reject its arguments before reading stdin.
      child.stdin.end(t.prompt);
      const code = await closed;
      if (callbackError) throw callbackError;
      if (!failure && code !== 0) failure = stderr.trim() || `${rt} exited with ${code}`;
      if (timedOut) failure = "Worker turn timed out";
      return {
        ok: !failure && code === 0,
        text: readText(last)?.trim() || text.trim(),
        session_id,
        error: failure || undefined,
        timedOut,
      };
    } finally {
      clearTimeout(timer);
      t.signal?.removeEventListener("abort", kill);
      if (child.exitCode === null && !child.signalCode) kill();
      await closed;
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
