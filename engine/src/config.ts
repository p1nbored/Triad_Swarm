import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type defaults from "../../models.json";
import type { Runtime } from "./types";

export const ENGINE_VERSION = "1.0.0";
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
const EFFORT_LABELS: Record<EffortLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

export interface ModelSpec {
  runtime: Runtime;
  provider: Runtime;
  slug: string;
  display_name: string;
  board_model: string;
  suggested: boolean;
  reasoning_effort?: EffortLevel | string;
}
type Runtimes = typeof defaults.runtimes;
export type EngineConfig = Omit<typeof defaults, "models" | "runtimes"> & {
  runtimes: {
    claude: Omit<Runtimes["claude"], "base_args"> & { base_args: string[] };
    codex: Omit<Runtimes["codex"], "base_args" | "config_overrides"> & {
      base_args: string[];
      config_overrides: string[];
    };
  };
  models: Record<string, ModelSpec>;
  cliBundle: string;
};

function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw new Error(`Invalid models.json field: ${field}`);
}
const string = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(string);
const positive = (v: unknown) => Number.isSafeInteger(v) && Number(v) > 0;

export function loadConfig(
  root = resolve(process.env.SWARM_ENGINE_ROOT || resolve(__dirname, "..")),
): EngineConfig {
  const cfg = JSON.parse(
    readFileSync(process.env.SWARM_MODELS_FILE || resolve(root, "../models.json"), "utf8"),
  ) as EngineConfig;
  check(cfg?.version === 2, "version");
  check(cfg.models && typeof cfg.models === "object" && !Array.isArray(cfg.models), "models");
  check(string(cfg.default_model) && Object.hasOwn(cfg.models, cfg.default_model), "default_model");
  for (const [alias, m] of Object.entries(cfg.models)) {
    check(
      string(alias) &&
        m &&
        ["claude", "codex"].includes(m.runtime) &&
        m.provider === m.runtime &&
        [m.slug, m.display_name, m.board_model].every(string) &&
        typeof m.suggested === "boolean" &&
        (m.reasoning_effort === undefined || EFFORT_LEVELS.some((level) => level === m.reasoning_effort)),
      `models.${alias}`,
    );
  }
  for (const runtime of ["claude", "codex"] as const) {
    const r = cfg.runtimes?.[runtime];
    check(
      r && string(r.bin) && [r.base_args, r.readonly_args, r.worker_args, r.forbidden_args].every(strings),
      `runtimes.${runtime}`,
    );
    const key = runtime.toUpperCase() + "_BIN";
    r.bin = process.env["SWARM_" + key] || r.bin;
    assertAllowedArgs(cfg, runtime, [...r.base_args, ...r.readonly_args, ...r.worker_args]);
    check(positive(cfg.concurrency?.per_runtime?.[runtime]), `concurrency.per_runtime.${runtime}`);
  }
  check(strings(cfg.runtimes.claude.worker_allowed_tools), "worker_allowed_tools");
  check(strings(cfg.runtimes.codex.config_overrides), "config_overrides");
  assertAllowedArgs(cfg, "codex", cfg.runtimes.codex.config_overrides);
  check(
    strings(cfg.auth_isolation?.strip_env) &&
      ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"].every((k) =>
        cfg.auth_isolation.strip_env.includes(k),
      ),
    "auth_isolation.strip_env",
  );
  check(positive(cfg.concurrency.max_total), "concurrency.max_total");
  for (const key of ["doctor_probe_ms", "worker_turn_ms", "daemon_idle_exit_ms"] as const)
    check(positive(cfg.timeouts?.[key]), `timeouts.${key}`);
  check(string(cfg.quota?.pattern), "quota.pattern");
  new RegExp(cfg.quota.pattern, "i");
  check(
    strings(cfg.worktree?.symlink_if_present) &&
      cfg.worktree.symlink_if_present.every(
        (n) => /^[\w.-]+$/.test(n) && ![".", "..", ".git", ".swarm"].includes(n),
      ),
    "worktree.symlink_if_present",
  );
  check(
    string(cfg.worktree.commit_author?.name) && string(cfg.worktree.commit_author?.email),
    "worktree.commit_author",
  );
  return { ...cfg, cliBundle: resolve(root, "dist/swarm-engine.cjs") };
}

export function normalizeEffort(raw?: string | null): EffortLevel | undefined {
  if (raw === undefined || raw === null || !String(raw).trim()) return undefined;
  const clean = String(raw).trim().toLowerCase();
  if (!(EFFORT_LEVELS as readonly string[]).includes(clean)) {
    throw new Error(`Invalid thinking effort "${raw}". Expected one of: ${EFFORT_LEVELS.join(", ")}`);
  }
  return clean as EffortLevel;
}

function applyEffort(spec: ModelSpec, effort: EffortLevel): ModelSpec {
  if (spec.reasoning_effort?.toLowerCase() === effort) return spec;
  const label = EFFORT_LABELS[effort];
  const display_name = /\s*\((?:low|medium|high|xhigh|max)\)\s*$/i.test(spec.display_name)
    ? spec.display_name.replace(/\s*\((?:low|medium|high|xhigh|max)\)\s*$/i, ` (${label})`)
    : `${spec.display_name} (${label})`;
  const board_model = /-(?:low|medium|high|xhigh|max)$/i.test(spec.board_model)
    ? spec.board_model.replace(/-(?:low|medium|high|xhigh|max)$/i, `-${effort}`)
    : `${spec.board_model}-${effort}`;
  return { ...spec, display_name, board_model, reasoning_effort: effort };
}

export function resolveModel(
  cfg: EngineConfig,
  query?: string,
  fallbackAlias?: string,
  effortOverride?: string | null,
) {
  const effort = normalizeEffort(effortOverride);
  const needle = (query?.trim() || fallbackAlias || cfg.default_model).toLowerCase();
  const entries = Object.entries(cfg.models);
  const findExact = (target: string) => entries.find(([a]) => a.toLowerCase() === target);
  const bySlug = entries.filter(([, m]) => m.slug.toLowerCase() === needle);
  const match =
    findExact(needle) ??
    (effort ? findExact(`${needle}-${effort}`) : undefined) ??
    findExact(`${needle}-high`) ??
    entries.find(([, m]) => [m.board_model, m.display_name].some((s) => s.toLowerCase() === needle)) ??
    (effort ? bySlug.find(([, m]) => m.reasoning_effort?.toLowerCase() === effort) : undefined) ??
    bySlug.find(([, m]) => m.reasoning_effort?.toLowerCase() === "high") ??
    bySlug.find(([, m]) => m.suggested) ??
    bySlug[0];
  if (!match) throw new Error(`Unknown model "${needle}"`);
  if (!effort) return { alias: match[0], spec: match[1] };
  const family = match[0].replace(/-(?:low|medium|high|xhigh|max)$/i, "").toLowerCase();
  const preset = findExact(`${family}-${effort}`);
  if (preset && preset[1].slug === match[1].slug && preset[1].runtime === match[1].runtime) {
    return { alias: preset[0], spec: preset[1] };
  }
  return { alias: match[0], spec: applyEffort(match[1], effort) };
}

export function buildCleanEnv(cfg: EngineConfig): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of cfg.auth_isolation.strip_env) delete env[key];
  return env;
}

export function buildWorkerEnv(cfg: EngineConfig, readonly = false): NodeJS.ProcessEnv {
  const env = buildCleanEnv(cfg);
  // Limit the preload to macOS worker descendants. Never set NODE_OPTIONS
  // on the user's shell, host, doctor or a normal CLI invocation.
  if (process.platform === "darwin" && !readonly && env.SWARM_ALLOW_HEADLESS_CHROME !== "1") {
    const file = resolve(cfg.cliBundle, "../../bin/macos-browser-guard.cjs");
    const guard = "--require=" + JSON.stringify(file);
    if (!env.NODE_OPTIONS?.includes(guard)) {
      env.NODE_OPTIONS = [env.NODE_OPTIONS, guard].filter(Boolean).join(" ");
    }
  }
  if (!readonly) {
    const { name, email } = cfg.worktree.commit_author;
    env.GIT_AUTHOR_NAME ??= name;
    env.GIT_AUTHOR_EMAIL ??= email;
    env.GIT_COMMITTER_NAME ??= name;
    env.GIT_COMMITTER_EMAIL ??= email;
  }
  return env;
}

export function assertAllowedArgs(cfg: EngineConfig, runtime: Runtime, args: string[]): void {
  const forbidden = new Set([
    ...cfg.runtimes[runtime].forbidden_args,
    ...(runtime === "claude"
      ? [
          "--bare",
          "--strict-mcp-config",
          "--dangerously-skip-permissions",
          "--allow-dangerously-skip-permissions",
        ]
      : ["--dangerously-bypass-approvals-and-sandbox", "--yolo"]),
  ]);
  for (const [i, arg] of args.entries())
    if (
      forbidden.has(arg.split("=")[0]) ||
      (runtime === "claude" &&
        (arg === "--permission-mode=bypassPermissions" ||
          (arg === "--permission-mode" && args[i + 1] === "bypassPermissions"))) ||
      (runtime === "codex" && /(?:\b|^-s)danger-full-access\b/i.test(arg))
    )
      throw new Error(`Forbidden ${runtime} flag: ${arg}`);
}
