import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildCleanEnv, type EngineConfig, type ModelSpec } from "./config";
import { runClaudeSdkTurn } from "./claude_agent_sdk";
import { CodexAppServer } from "./codex_app_server";
import type { Runtime, TranscriptEvent } from "./types";

export {
  buildCodexAppServerSpawnArgs,
  buildCodexThreadRequest,
  buildCodexTurnStartParams,
  parseCodexConfigOverrides,
  reduceCodexAppServerNotification,
} from "./codex_app_server";

export async function subscriptionReady(cfg: EngineConfig, rt: Runtime, cwd?: string, signal?: AbortSignal) {
  try {
    const args = rt === "claude" ? ["auth", "status", "--json"] : ["login", "status"];
    const { stdout, stderr } = await promisify(execFile)(cfg.runtimes[rt].bin, args, {
      cwd,
      signal,
      env: buildCleanEnv(cfg),
      timeout: cfg.timeouts.doctor_probe_ms,
    });
    if (rt === "codex") return /^logged in using chatgpt\b/im.test(stdout + "\n" + stderr);
    const status = JSON.parse(stdout);
    return status.loggedIn === true && ["claude.ai", "oauth_token", "oauth"].includes(status.authMethod);
  } catch {
    return false;
  }
}

export interface Turn {
  spec: ModelSpec;
  agent: string;
  cwd: string;
  swarmDir: string;
  readonly?: boolean;
  reportTo?: string;
  appointmentId?: string;
  isParked?: () => boolean;
  resumeSessionId?: string | null;
  forkSessionId?: string | null;
}

export { buildClaudeSdkOptions, reduceClaudeEvent } from "./claude_agent_sdk";

export interface WorkerTurn extends Turn {
  prompt: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
  onEvent?: (e: TranscriptEvent) => void;
  onActivity?: (activity: string) => void;
  codexServer?: CodexAppServer;
}

export async function execWorkerTurn(cfg: EngineConfig, t: WorkerTurn) {
  const rt = t.spec.runtime;
  t.signal?.throwIfAborted();
  if (!t.readonly && !(await subscriptionReady(cfg, rt, t.cwd, t.signal))) {
    t.signal?.throwIfAborted();
    throw new Error(`${rt} requires a subscription login`);
  }
  t.signal?.throwIfAborted();
  if (rt === "claude") return runClaudeSdkTurn(cfg, t);
  if (t.codexServer) return t.codexServer.runTurn(t);
  const server = new CodexAppServer(cfg, { cwd: t.cwd, readonly: t.readonly });
  try {
    return await server.runTurn(t);
  } finally {
    await server.close();
  }
}
