import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadConfig, type EngineConfig } from "../src/config";

/** Test bundles live in engine/.test-build, one level below the engine root. */
export const ENGINE_ROOT = resolve(__dirname, "..");
export const PLUGIN_ROOT = resolve(ENGINE_ROOT, "..");
export const ENGINE_BIN = join(ENGINE_ROOT, "bin", "triad-engine");
export const MOCK_CLAUDE = join(ENGINE_ROOT, "test", "fixtures", "bin", "claude");
export const MOCK_CODEX = join(ENGINE_ROOT, "test", "fixtures", "bin", "codex");

for (const bin of [MOCK_CLAUDE, MOCK_CODEX, ENGINE_BIN]) chmodSync(bin, 0o755);

const created: string[] = [];

/** A private temp directory, removed when the test process exits. */
export function tempDir(prefix = "triad-test-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  created.push(dir);
  return dir;
}

process.on("exit", () => {
  if (process.env.TRIAD_TEST_KEEP) return;
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** The gate command every fixture repository uses. */
export const TEST_CMD = "node test/run.js";

const BASE_FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", private: true }, null, 2) + "\n",
  "src/math.js": "exports.add = (a, b) => a + b;\n",
  "test/run.js":
    'const fs = require("node:fs");\nconst path = require("node:path");\nfor (const f of fs.readdirSync(__dirname).filter((f) => f.endsWith(".test.js")).sort()) require(path.join(__dirname, f));\nconsole.log("all tests passed");\n',
  "test/math.test.js": 'const assert = require("node:assert");\nassert.strictEqual(require("../src/math.js").add(1, 2), 3);\n',
};

/** A committed Git repository with a tiny JS project and a runnable test command. */
export function makeRepo(extra: Record<string, string> = {}): string {
  const repo = tempDir("triad-repo-");
  writeFiles(repo, { ...BASE_FILES, ...extra });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "dev@example.test");
  git(repo, "config", "user.name", "Fixture Dev");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  return repo;
}

function merge(target: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    const current = out[key];
    out[key] =
      value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object" && !Array.isArray(current)
        ? merge(current as Record<string, unknown>, value as Record<string, unknown>)
        : value;
  }
  return out;
}

/** models.json with test-sized timeouts and backoffs, plus any overrides. */
export function testModels(dir: string, patch: Record<string, unknown> = {}): string {
  const base = JSON.parse(readFileSync(join(PLUGIN_ROOT, "models.json"), "utf8")) as Record<string, unknown>;
  const fast = {
    timeouts: {
      doctor_probe_ms: 8000,
      planner_ms: 20000,
      worker_ms: 20000,
      reviewer_ms: 20000,
      judge_ms: 20000,
      gate_command_ms: 20000,
      idle_stall_ms: 15000,
      event_reply_ms: { NEED_GEMINI_PROPOSAL: 20000, NEED_BROWSER_QA: 20000, NEED_IMAGE_GEN: 20000, NEED_SECURITY_AUDIT: 20000 },
    },
    quota: { backoff_ms: [300], max_retries: 3 },
  };
  const file = join(dir, "models.test.json");
  writeFileSync(file, JSON.stringify(merge(merge(base, fast), patch), null, 2));
  return file;
}

export interface MockSetup {
  dir: string;
  logFile: string;
  scenarioFile: string;
  env: NodeJS.ProcessEnv;
}

/**
 * Environment that points the engine at the mock CLIs. API keys are set on
 * purpose: the mocks refuse to run if one reaches them, so every agent call
 * in a test also proves the keys were stripped.
 */
export function mockSetup(roles: Record<string, unknown>, modelsPatch: Record<string, unknown> = {}): MockSetup {
  const dir = tempDir("triad-mock-");
  const scenarioFile = join(dir, "scenario.json");
  const logFile = join(dir, "calls.jsonl");
  writeFileSync(scenarioFile, JSON.stringify({ roles }, null, 2));
  writeFileSync(logFile, "");
  return {
    dir,
    logFile,
    scenarioFile,
    env: {
      ...process.env,
      TRIAD_CLAUDE_BIN: MOCK_CLAUDE,
      TRIAD_CODEX_BIN: MOCK_CODEX,
      TRIAD_MOCK_SCENARIO: scenarioFile,
      TRIAD_MOCK_LOG: logFile,
      TRIAD_MODELS_FILE: testModels(dir, modelsPatch),
      ANTHROPIC_API_KEY: "sk-ant-should-be-stripped",
      OPENAI_API_KEY: "sk-openai-should-be-stripped",
    },
  };
}

export interface MockCall {
  runtime: "claude" | "codex";
  role: string;
  attrs: Record<string, string>;
  argv: string[];
  cwd: string;
  readonly: boolean;
  model: string;
  prompt: string;
  prompt_bytes: number;
  pid: number;
  leaked: string[];
  wants_schema: boolean;
}

export function mockCalls(setup: MockSetup): MockCall[] {
  return readFileSync(setup.logFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as MockCall);
}

/** Applies a mock setup to this process, for tests that call engine code directly. */
export function useMocks(setup: MockSetup): EngineConfig {
  for (const key of ["TRIAD_CLAUDE_BIN", "TRIAD_CODEX_BIN", "TRIAD_MOCK_SCENARIO", "TRIAD_MOCK_LOG", "TRIAD_MODELS_FILE"]) {
    process.env[key] = setup.env[key];
  }
  return loadConfig(true);
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  json: Record<string, any> | null;
}

/** Runs the real CLI the way agy-server does: piped stdio, resolve when the pipes close. */
export function runCli(args: string[], env: NodeJS.ProcessEnv = process.env, timeoutMs = 30000): Promise<CliResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(ENGINE_BIN, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`triad-engine ${args.join(" ")} did not return within ${timeoutMs}ms\n${stdout}\n${stderr}`));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      let json: Record<string, any> | null = null;
      try {
        json = JSON.parse(stdout) as Record<string, any>;
      } catch {
        json = null;
      }
      resolvePromise({ code, stdout, stderr, json });
    });
  });
}

export async function waitFor<T>(probe: () => T | null | undefined | false, timeoutMs: number, label: string, diagnose?: () => string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${diagnose ? `\n${diagnose()}` : ""}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export function readJsonFile<T = any>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export function readLines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}
