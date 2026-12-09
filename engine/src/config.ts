import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SchemaRegistry, formatIssues } from "./schema";
import type { EventType, ModelAlias, Runtime, SquadName, Tier } from "./types";

export const ENGINE_VERSION = "2.0.0";

export interface ModelSpec {
  runtime: Runtime;
  slug: string;
  provider: string;
  display_name: string;
  board_model: string;
  context_window_tokens: number;
}

export interface RuntimeSpec {
  bin: string;
  base_args: string[];
  forbidden_args: string[];
  readonly_args: string[];
  worker_args: string[];
  worker_allowed_tools?: string[];
  config_overrides?: string[];
}

export interface TierSpec {
  max_files?: number;
  max_loc?: number;
  target_seconds?: number;
  pipeline: "fast_track" | "wave0_dag" | "rfc_arena";
}

export interface ModelsConfig {
  version: 1;
  models: Record<ModelAlias, ModelSpec>;
  runtimes: Record<Runtime, RuntimeSpec>;
  auth_isolation: { strip_env: string[] };
  routing: {
    master: ModelAlias;
    rfc: { claude: ModelAlias; gpt: ModelAlias };
    stress_test: ModelAlias;
    synthesis: ModelAlias;
    wave0: ModelAlias;
    squads: {
      frontend: { lead: ModelAlias; subagent: ModelAlias };
      backend: { core: ModelAlias; integration: ModelAlias };
      hardest: { primary: ModelAlias; challenger: ModelAlias };
      medium: { worker: ModelAlias };
      trivial: { worker: ModelAlias };
      multimodal: { gpt_image: ModelAlias };
    };
    fast_track: { default: ModelAlias; logic: ModelAlias };
    blind_review: ModelAlias[];
    judge: ModelAlias;
    ratchet: ModelAlias;
  };
  timeouts: {
    doctor_probe_ms: number;
    planner_ms: number;
    worker_ms: number;
    reviewer_ms: number;
    judge_ms: number;
    gate_command_ms: number;
    idle_stall_ms: number;
    event_reply_ms: Partial<Record<EventType, number>>;
  };
  concurrency: { max_total: number; per_runtime: Record<Runtime, number>; max_parallel_slices: number };
  tiers: Record<Tier, TierSpec> & { escalate_keywords: string[]; trivial_keywords: string[] };
  context_budget: {
    max_utilization: number;
    bytes_per_token: number;
    context_pack_max_bytes: number;
    view_max_bytes: number;
  };
  quota: { pattern: string; backoff_ms: number[]; max_retries: number };
  review: {
    max_repair_rounds: number;
    max_gate_repair_attempts: number;
    repro_min_chars: number;
    sensitive_paths: string[];
    frontend_paths: string[];
  };
  worktree: { symlink_if_present: string[]; commit_author: { name: string; email: string } };
}

export interface EngineConfig {
  /** Plugin root: the directory holding models.json, schemas/ and engine/. */
  pluginRoot: string;
  engineRoot: string;
  cliBundle: string;
  modelsFile: string;
  schemasDir: string;
  models: ModelsConfig;
  schemas: SchemaRegistry;
}

/**
 * Both the shipped bundle (engine/dist) and test bundles (engine/.test-build)
 * sit one level below the engine root, so the layout is derived from the
 * running file rather than from the caller's cwd or environment.
 */
function defaultEngineRoot(): string {
  return resolve(__dirname, "..");
}

let cached: EngineConfig | null = null;

export function loadConfig(force = false): EngineConfig {
  if (cached && !force) return cached;
  const engineRoot = process.env.TRIAD_ENGINE_ROOT ? resolve(process.env.TRIAD_ENGINE_ROOT) : defaultEngineRoot();
  const pluginRoot = resolve(engineRoot, "..");
  const modelsFile = process.env.TRIAD_MODELS_FILE ? resolve(process.env.TRIAD_MODELS_FILE) : resolve(pluginRoot, "models.json");
  const schemasDir = process.env.TRIAD_SCHEMAS_DIR ? resolve(process.env.TRIAD_SCHEMAS_DIR) : resolve(pluginRoot, "schemas");

  if (!existsSync(modelsFile)) throw new Error(`models.json not found at ${modelsFile}`);
  if (!existsSync(schemasDir)) throw new Error(`schemas directory not found at ${schemasDir}`);

  const schemas = new SchemaRegistry(schemasDir);
  let models: ModelsConfig;
  try {
    models = JSON.parse(readFileSync(modelsFile, "utf8")) as ModelsConfig;
  } catch (err) {
    throw new Error(`models.json is not valid JSON: ${(err as Error).message}`);
  }
  const issues = schemas.issues("models_config", models);
  if (issues.length > 0) throw new Error(`models.json is invalid: ${formatIssues(issues)}`);

  for (const alias of Object.keys(collectRoutedAliases(models))) {
    if (!(alias in models.models)) throw new Error(`models.json routes to unknown model alias "${alias}"`);
  }

  cached = {
    pluginRoot,
    engineRoot,
    cliBundle: resolve(engineRoot, "dist", "triad-engine.cjs"),
    modelsFile,
    schemasDir,
    models,
    schemas,
  };
  return cached;
}

function collectRoutedAliases(models: ModelsConfig): Record<string, true> {
  const seen: Record<string, true> = {};
  const walk = (node: unknown): void => {
    if (typeof node === "string") seen[node] = true;
    else if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === "object") Object.values(node).forEach(walk);
  };
  walk(models.routing);
  return seen;
}

/** TRIAD_CLAUDE_BIN / TRIAD_CODEX_BIN point the engine at a specific (or mock) CLI. */
export function runtimeBin(cfg: EngineConfig, runtime: Runtime): string {
  const override = runtime === "claude" ? process.env.TRIAD_CLAUDE_BIN : process.env.TRIAD_CODEX_BIN;
  return override && override.trim() ? override.trim() : cfg.models.runtimes[runtime].bin;
}

export function modelSpec(cfg: EngineConfig, alias: ModelAlias): ModelSpec {
  return cfg.models.models[alias];
}

export function squadModels(cfg: EngineConfig, squad: SquadName): ModelAlias[] {
  return Object.values(cfg.models.routing.squads[squad]) as ModelAlias[];
}

/**
 * Subscription-Only Auth Isolation (PLAN.md Section 1). Every `claude` and
 * `codex` child gets this environment, so an exported API key can never
 * override the Keychain OAuth session.
 */
export function buildCleanEnv(cfg: EngineConfig, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of cfg.models.auth_isolation.strip_env) delete env[name];
  return env;
}

export function leakedKeyNames(cfg: EngineConfig, env: NodeJS.ProcessEnv): string[] {
  return cfg.models.auth_isolation.strip_env.filter((name) => env[name] !== undefined && env[name] !== "");
}

/** Refuses flags the plan forbids outright, most importantly `claude --bare`. */
export function assertAllowedArgs(cfg: EngineConfig, runtime: Runtime, args: string[]): void {
  const forbidden = new Set([...cfg.models.runtimes[runtime].forbidden_args, ...(runtime === "claude" ? ["--bare"] : [])]);
  const hit = args.find((arg) => forbidden.has(arg));
  if (hit) throw new Error(`Refusing to launch ${runtime} with forbidden flag ${hit}`);
}
