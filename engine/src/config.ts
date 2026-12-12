import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type defaults from "../../models.json";
import type { Runtime } from "./types";

export const ENGINE_VERSION = "1.0.0";
export interface ModelSpec {
  runtime: Runtime;
  provider: Runtime;
  slug: string;
  display_name: string;
  board_model: string;
  suggested: boolean;
  reasoning_effort?: string;
}
export type EngineConfig = Omit<typeof defaults, "models"> & {
  models: Record<string, ModelSpec>;
  cliBundle: string;
};

function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw new Error(`Invalid models.json field: ${field}`);
}
const string = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(string);
const positive = (v: unknown) => Number.isSafeInteger(v) && Number(v) > 0;

export function loadConfig(): EngineConfig {
  const root = resolve(process.env.SWARM_ENGINE_ROOT || resolve(__dirname, ".."));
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
        (m.reasoning_effort === undefined || string(m.reasoning_effort)),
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
    r.bin = process.env["SWARM_" + key] || process.env["TRIAD_" + key] || r.bin;
    assertAllowedArgs(cfg, runtime, [...r.base_args, ...r.readonly_args, ...r.worker_args]);
    check(positive(cfg.concurrency?.per_runtime?.[runtime]), `concurrency.per_runtime.${runtime}`);
  }
  check(strings(cfg.runtimes.claude.worker_allowed_tools), "worker_allowed_tools");
  check(strings(cfg.runtimes.codex.config_overrides), "config_overrides");
  check(strings(cfg.auth_isolation?.strip_env), "auth_isolation.strip_env");
  check(positive(cfg.concurrency.max_total), "concurrency.max_total");
  for (const key of ["doctor_probe_ms", "worker_turn_ms", "idle_stall_ms", "daemon_idle_exit_ms"] as const)
    check(positive(cfg.timeouts?.[key]), `timeouts.${key}`);
  check(string(cfg.quota?.pattern), "quota.pattern");
  new RegExp(cfg.quota.pattern, "i");
  check(
    Array.isArray(cfg.quota.backoff_ms) && cfg.quota.backoff_ms.length && cfg.quota.backoff_ms.every(positive),
    "quota.backoff_ms",
  );
  check(Number.isSafeInteger(cfg.quota.max_retries) && cfg.quota.max_retries >= 0, "quota.max_retries");
  check(
    strings(cfg.worktree?.symlink_if_present) &&
      cfg.worktree.symlink_if_present.every((n) => /^[\w.-]+$/.test(n) && ![".", "..", ".git", ".swarm"].includes(n)),
    "worktree.symlink_if_present",
  );
  check(
    string(cfg.worktree.commit_author?.name) && string(cfg.worktree.commit_author?.email),
    "worktree.commit_author",
  );
  return { ...cfg, cliBundle: resolve(root, "dist/swarm-engine.cjs") };
}

export function resolveModel(cfg: EngineConfig, query?: string, fallbackAlias?: string) {
  const needle = (query?.trim() || fallbackAlias || cfg.default_model).toLowerCase();
  const entries = Object.entries(cfg.models);
  const match =
    entries.find(([a]) => a.toLowerCase() === needle) ??
    entries.find(([, m]) => [m.board_model, m.slug, m.display_name].some((s) => s.toLowerCase() === needle));
  if (!match) throw new Error(`Unknown model "${needle}"`);
  return { alias: match[0], spec: match[1] };
}

export function buildCleanEnv(cfg: EngineConfig): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of cfg.auth_isolation.strip_env) delete env[key];
  return env;
}

export function assertAllowedArgs(cfg: EngineConfig, runtime: Runtime, args: string[]): void {
  const forbidden = new Set([
    ...cfg.runtimes[runtime].forbidden_args,
    runtime === "claude" ? "--bare" : "--dangerously-bypass-approvals-and-sandbox",
  ]);
  for (const arg of args) if (forbidden.has(arg.split("=")[0])) throw new Error(`Forbidden ${runtime} flag: ${arg}`);
}
