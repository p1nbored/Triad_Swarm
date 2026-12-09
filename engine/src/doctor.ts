import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildClaudeArgs, buildCodexArgs, execAgent } from "./agent_proc";
import { ENGINE_VERSION, buildCleanEnv, leakedKeyNames, modelSpec, runtimeBin, type EngineConfig } from "./config";
import { firstLine, nowIso, truncate } from "./fsx";
import type { ModelAlias, Runtime } from "./types";

/**
 * `triad-engine doctor`: verifies that both CLIs authenticate through their
 * OAuth subscription sessions with no API key in play, that Git can run the
 * worktree workflow, and that each configured model actually answers.
 */

export interface DoctorCheck {
  id: string;
  ok: boolean;
  /** A failed "error" check makes the whole report not ok; a "warning" does not. */
  severity: "error" | "warning";
  detail: string;
}

export interface RuntimeReport {
  bin: string;
  found: boolean;
  version: string | null;
  logged_in: boolean;
  auth_method: string | null;
  subscription: boolean;
  plan: string | null;
}

export interface ModelProbe {
  alias: ModelAlias;
  slug: string;
  runtime: Runtime;
  provider: string;
  reachable: boolean | null;
  duration_ms: number | null;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  engine_version: string;
  generated_at: string;
  node: string;
  git: { found: boolean; version: string | null; worktrees_supported: boolean };
  auth_isolation: {
    /** Variables the engine removes from every `claude` / `codex` child environment. */
    strip_env: string[];
    /** Names (never values) of those variables that are set in this process. */
    present_in_host_env: string[];
    child_env_clean: boolean;
    bare_flag_blocked: boolean;
    /** The keys agy-server's own preflight reports, so `triad_doctor` has one shape with or without the engine. */
    anthropic_api_key_stripped: boolean;
    openai_api_key_stripped: boolean;
    host_had_anthropic_key: boolean;
    host_had_openai_key: boolean;
  };
  runtimes: Record<Runtime, RuntimeReport>;
  models: ModelProbe[];
  checks: DoctorCheck[];
}

interface Exec {
  code: number | null;
  stdout: string;
  stderr: string;
  missing: boolean;
}

function exec(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Exec> {
  return new Promise((resolvePromise) => {
    execFile(bin, args, { env, timeout: timeoutMs, encoding: "utf8", maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const error = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
      resolvePromise({
        code: error ? (typeof error.code === "number" ? error.code : null) : 0,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
        missing: error?.code === "ENOENT",
      });
    });
  });
}

const SUBSCRIPTION_AUTH = new Set(["claude.ai", "oauth_token", "oauth"]);

async function inspectClaude(cfg: EngineConfig, env: NodeJS.ProcessEnv): Promise<RuntimeReport> {
  const bin = runtimeBin(cfg, "claude");
  const version = await exec(bin, ["--version"], env, 6000);
  const report: RuntimeReport = { bin, found: !version.missing && version.code === 0, version: null, logged_in: false, auth_method: null, subscription: false, plan: null };
  if (!report.found) return report;
  report.version = firstLine(version.stdout || version.stderr) || null;

  const status = await exec(bin, ["auth", "status", "--json"], env, 8000);
  try {
    const parsed = JSON.parse(status.stdout) as Record<string, unknown>;
    report.auth_method = typeof parsed.authMethod === "string" ? parsed.authMethod : null;
    report.logged_in = parsed.loggedIn === true || (parsed.loggedIn === undefined && status.code === 0);
    report.plan = typeof parsed.subscriptionType === "string" ? parsed.subscriptionType : null;
  } catch {
    report.logged_in = false;
  }
  report.subscription = report.logged_in && report.auth_method !== null && SUBSCRIPTION_AUTH.has(report.auth_method);
  return report;
}

async function inspectCodex(cfg: EngineConfig, env: NodeJS.ProcessEnv): Promise<RuntimeReport> {
  const bin = runtimeBin(cfg, "codex");
  const version = await exec(bin, ["--version"], env, 6000);
  const report: RuntimeReport = { bin, found: !version.missing && version.code === 0, version: null, logged_in: false, auth_method: null, subscription: false, plan: null };
  if (!report.found) return report;
  report.version = firstLine(version.stdout || version.stderr) || null;

  const status = await exec(bin, ["login", "status"], env, 8000);
  const text = `${status.stdout}\n${status.stderr}`;
  if (/logged in using chatgpt/i.test(text)) {
    report.logged_in = true;
    report.auth_method = "chatgpt";
    report.subscription = true;
  } else if (/logged in/i.test(text) && !/not logged in/i.test(text)) {
    report.logged_in = true;
    report.auth_method = /api key/i.test(text) ? "api_key" : "unknown";
  }
  return report;
}

async function inspectGit(): Promise<DoctorReport["git"]> {
  const res = await exec("git", ["--version"], process.env, 6000);
  if (res.missing || res.code !== 0) return { found: false, version: null, worktrees_supported: false };
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(res.stdout);
  const version = match ? match[0] : firstLine(res.stdout);
  // `git worktree remove` arrived in 2.17; the engine relies on it.
  const supported = match ? Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 17) : false;
  return { found: true, version, worktrees_supported: supported };
}

/**
 * agy-server gives `doctor` 15 seconds. The live probes take whatever is left
 * of this budget after the environment checks, so the command always answers
 * inside that window; a probe that is still running then is reported as
 * unconfirmed, not as a failure.
 */
const DOCTOR_BUDGET_MS = Number(process.env.TRIAD_DOCTOR_BUDGET_MS) || 13800;

async function probeModel(cfg: EngineConfig, alias: ModelAlias, scratchDir: string, usable: boolean, timeoutMs: number): Promise<ModelProbe> {
  const spec = modelSpec(cfg, alias);
  const base = { alias, slug: spec.slug, runtime: spec.runtime, provider: spec.provider };
  if (!usable) return { ...base, reachable: null, duration_ms: null, detail: `skipped: ${spec.runtime} has no subscription session to probe with` };
  const outcome = await execAgent(
    cfg,
    {
      agent: `doctor-${alias}`,
      model: alias,
      cwd: scratchDir,
      prompt: "Reply with the single word OK. Do not use any tools.",
      access: "readonly",
      timeoutMs,
      skipGitCheck: true,
    },
    { scratchDir }
  );
  if (outcome.ok) return { ...base, reachable: true, duration_ms: outcome.durationMs, detail: "answered" };
  if (outcome.timedOut) {
    return { ...base, reachable: null, duration_ms: outcome.durationMs, detail: `no answer within ${(timeoutMs / 1000).toFixed(1)}s; not confirmed` };
  }
  return { ...base, reachable: false, duration_ms: outcome.durationMs, detail: truncate(outcome.error ?? "failed", 300) };
}

export async function runDoctor(cfg: EngineConfig, opts: { probe?: boolean } = {}): Promise<DoctorReport> {
  const probe = opts.probe !== false && process.env.TRIAD_DOCTOR_PROBE !== "0";
  const env = buildCleanEnv(cfg);
  const leaked = leakedKeyNames(cfg, process.env);
  const childClean = leakedKeyNames(cfg, env).length === 0;

  // Both builders run every argument list past the forbidden-flag guard.
  let bareBlocked = true;
  try {
    const claudeArgs = buildClaudeArgs(cfg, { agent: "doctor", model: cfg.models.routing.master, cwd: ".", prompt: "", access: "readonly", timeoutMs: 1 });
    const codexArgs = buildCodexArgs(cfg, { agent: "doctor", model: cfg.models.routing.stress_test, cwd: ".", prompt: "", access: "readonly", timeoutMs: 1 }, { lastMessage: "x" });
    bareBlocked = !claudeArgs.includes("--bare") && !codexArgs.includes("--dangerously-bypass-approvals-and-sandbox");
  } catch {
    bareBlocked = false;
  }

  const [git, claude, codex] = await Promise.all([inspectGit(), inspectClaude(cfg, env), inspectCodex(cfg, env)]);
  const runtimes: Record<Runtime, RuntimeReport> = { claude, codex };

  const aliases = Object.keys(cfg.models.models) as ModelAlias[];
  let models: ModelProbe[];
  const probeMs = Math.min(cfg.models.timeouts.doctor_probe_ms, DOCTOR_BUDGET_MS - process.uptime() * 1000);
  if (probe && probeMs < 2000) {
    models = aliases.map((alias) => {
      const spec = modelSpec(cfg, alias);
      return { alias, slug: spec.slug, runtime: spec.runtime, provider: spec.provider, reachable: null, duration_ms: null, detail: "probe skipped: the environment checks used up the time budget" };
    });
  } else if (probe) {
    const scratchDir = mkdtempSync(join(tmpdir(), "triad-doctor-"));
    try {
      models = await Promise.all(
        aliases.map((alias) => {
          const runtime = runtimes[modelSpec(cfg, alias).runtime];
          // Only a subscription session is probed: a model call must never land on API billing.
          return probeModel(cfg, alias, scratchDir, runtime.found && runtime.subscription, probeMs);
        })
      );
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  } else {
    models = aliases.map((alias) => {
      const spec = modelSpec(cfg, alias);
      return { alias, slug: spec.slug, runtime: spec.runtime, provider: spec.provider, reachable: null, duration_ms: null, detail: "probe skipped (--no-probe)" };
    });
  }

  const major = Number(process.versions.node.split(".")[0]);
  const checks: DoctorCheck[] = [
    { id: "node", ok: major >= 20, severity: "error", detail: `Node ${process.versions.node}${major >= 20 ? "" : " (the engine needs 20 or newer)"}` },
    {
      id: "git",
      ok: git.found && git.worktrees_supported,
      severity: "error",
      detail: !git.found ? "git was not found in PATH" : git.worktrees_supported ? `git ${git.version}` : `git ${git.version} is too old for the worktree workflow (needs 2.17+)`,
    },
    {
      id: "auth_isolation",
      ok: childClean && bareBlocked,
      severity: "error",
      detail: childClean && bareBlocked ? "API keys are stripped from every child environment and `claude --bare` is refused" : "API key isolation is not in effect",
    },
    {
      id: "host_api_keys",
      ok: leaked.length === 0,
      severity: "warning",
      detail:
        leaked.length === 0
          ? "No API key variables are set in this environment"
          : `Set in this environment and removed for every child process: ${leaked.join(", ")}`,
    },
  ];
  for (const name of ["claude", "codex"] as const) {
    const rt = runtimes[name];
    checks.push({ id: `${name}_cli`, ok: rt.found, severity: "error", detail: rt.found ? `${rt.bin} ${rt.version ?? ""}`.trim() : `${rt.bin} was not found in PATH` });
    checks.push({
      id: `${name}_subscription_auth`,
      ok: rt.subscription,
      severity: "error",
      detail: !rt.found
        ? "not checked: CLI missing"
        : rt.subscription
          ? `OAuth subscription session (${rt.auth_method}${rt.plan ? `, ${rt.plan}` : ""})`
          : rt.logged_in
            ? `Logged in with "${rt.auth_method}", which is not a subscription session. Log in with ${name === "claude" ? "`claude auth login`" : "`codex login`"} using your subscription account.`
            : `Not logged in. Run ${name === "claude" ? "`claude auth login`" : "`codex login`"}.`,
    });
  }
  for (const model of models) {
    checks.push({
      id: `model_${model.alias}`,
      ok: model.reachable === true,
      // An unanswered probe is not proof the model is unreachable.
      severity: model.reachable === false ? "error" : "warning",
      detail: `${model.slug} via ${model.runtime}: ${model.detail}`,
    });
  }

  return {
    ok: checks.every((c) => c.ok || c.severity === "warning"),
    engine_version: ENGINE_VERSION,
    generated_at: nowIso(),
    node: process.version,
    git,
    auth_isolation: {
      strip_env: cfg.models.auth_isolation.strip_env,
      present_in_host_env: leaked,
      child_env_clean: childClean,
      bare_flag_blocked: bareBlocked,
      anthropic_api_key_stripped: !env.ANTHROPIC_API_KEY,
      openai_api_key_stripped: !env.OPENAI_API_KEY,
      host_had_anthropic_key: Boolean(process.env.ANTHROPIC_API_KEY),
      host_had_openai_key: Boolean(process.env.OPENAI_API_KEY),
    },
    runtimes,
    models,
    checks,
  };
}

export function renderDoctor(report: DoctorReport): string {
  const lines = [`Triad Swarm engine ${report.engine_version}: ${report.ok ? "ready" : "NOT ready"}`];
  for (const check of report.checks) {
    const mark = check.ok ? "ok  " : check.severity === "warning" ? "warn" : "FAIL";
    lines.push(`  [${mark}] ${check.id}: ${check.detail}`);
  }
  return lines.join("\n");
}
