import { execFile, spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { extname } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface EngineInvokeResult {
  ok: boolean;
  engine_invoked: boolean;
  exit_code: number;
  stdout: string;
  stderr: string;
  parsed?: Record<string, unknown>;
}

/**
 * Subscription-Only Auth Isolation (PLAN.md Section 1):
 * Strip ANTHROPIC_API_KEY and OPENAI_API_KEY so claude & codex subprocesses
 * authenticate strictly via macOS Keychain OAuth subscription sessions.
 */
export function buildSubscriptionCleanEnv(): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...process.env };
  delete clean.ANTHROPIC_API_KEY;
  delete clean.ANTHROPIC_AUTH_TOKEN;
  delete clean.OPENAI_API_KEY;
  delete clean.CODEX_API_KEY;
  delete clean.CLAUDE_API_KEY;
  delete clean.CLAUDE_CODE_API_KEY;

  const home = homedir();
  const extraBins = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    `${home}/.local/bin`,
    `${home}/.npm-global/bin`,
    `${home}/.cargo/bin`,
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  const existingPath = (clean.PATH || "").split(":").filter(Boolean);
  const merged = Array.from(new Set([...existingPath, ...extraBins]));
  clean.PATH = merged.join(":");

  return clean;
}

function resolveEngineLaunchCommand(
  engineBinPath: string,
  args: string[]
): { cmd: string; cmdArgs: string[] } | null {
  if (!existsSync(engineBinPath)) {
    return null;
  }

  const ext = extname(engineBinPath).toLowerCase();
  if (ext === ".js" || ext === ".cjs" || ext === ".mjs") {
    return { cmd: process.execPath, cmdArgs: [engineBinPath, ...args] };
  }

  try {
    accessSync(engineBinPath, constants.X_OK);
    return { cmd: engineBinPath, cmdArgs: args };
  } catch {
    return { cmd: process.execPath, cmdArgs: [engineBinPath, ...args] };
  }
}

export async function invokeEngineCli(
  engineBinPath: string,
  args: string[],
  timeoutMs = 20000
): Promise<EngineInvokeResult> {
  const launch = resolveEngineLaunchCommand(engineBinPath, args);
  if (!launch) {
    return {
      ok: false,
      engine_invoked: false,
      exit_code: 127,
      stdout: "",
      stderr: `Engine binary not yet present at ${engineBinPath} (Workstream B pending).`,
    };
  }

  const env = buildSubscriptionCleanEnv();

  return new Promise((resolvePromise) => {
    const child = spawn(launch.cmd, launch.cmdArgs, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      resolvePromise({
        ok: false,
        engine_invoked: true,
        exit_code: 124,
        stdout,
        stderr: `${stderr}\nTimed out after ${timeoutMs}ms`.trim(),
      });
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        ok: false,
        engine_invoked: true,
        exit_code: 1,
        stdout,
        stderr: err.message,
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let parsed: Record<string, unknown> | undefined;
      const trimmed = stdout.trim();
      if (trimmed) {
        const lastJsonLine = trimmed
          .split("\n")
          .map((l) => l.trim())
          .reverse()
          .find((l) => l.startsWith("{") && l.endsWith("}"));
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          if (lastJsonLine) {
            try {
              parsed = JSON.parse(lastJsonLine) as Record<string, unknown>;
            } catch {
              // keep raw stdout
            }
          }
        }
      }
      resolvePromise({
        ok: code === 0,
        engine_invoked: true,
        exit_code: code ?? 1,
        stdout: trimmed,
        stderr: stderr.trim(),
        parsed,
      });
    });
  });
}

async function probeBinaryVersion(bin: string, flag = "--version"): Promise<{ found: boolean; version: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, [flag], {
      env: buildSubscriptionCleanEnv(),
      timeout: 5000,
    });
    return {
      found: true,
      version: (stdout || stderr).trim().split("\n")[0] || "installed",
    };
  } catch {
    return { found: false, version: "not found in PATH" };
  }
}

export async function runTriadDoctor(
  engineBinPath: string,
  opts: { probe?: boolean } = {}
): Promise<Record<string, unknown>> {
  const cliArgs = opts.probe === false ? ["doctor", "--json", "--no-probe"] : ["doctor", "--json"];
  const res = await invokeEngineCli(engineBinPath, cliArgs, 60000);
  if (res.engine_invoked && res.parsed) {
    return {
      source: "triad-engine",
      ok: res.ok,
      ...res.parsed,
    };
  }

  const cleanEnv = buildSubscriptionCleanEnv();
  const [gitProbe, claudeProbe, codexProbe] = await Promise.all([
    probeBinaryVersion("git"),
    probeBinaryVersion("claude"),
    probeBinaryVersion("codex"),
  ]);

  return {
    source: "agy-server-preflight",
    ok: gitProbe.found && claudeProbe.found && codexProbe.found && existsSync(engineBinPath),
    engine_binary: {
      path: engineBinPath,
      present: existsSync(engineBinPath),
      error: res.engine_invoked ? res.stderr : "Awaiting Workstream B build of engine/bin/triad-engine",
    },
    auth_isolation: {
      anthropic_api_key_stripped: !("ANTHROPIC_API_KEY" in cleanEnv),
      openai_api_key_stripped: !("OPENAI_API_KEY" in cleanEnv),
      host_had_anthropic_key: Boolean(process.env.ANTHROPIC_API_KEY),
      host_had_openai_key: Boolean(process.env.OPENAI_API_KEY),
    },
    runtimes: {
      node: process.version,
      git: gitProbe,
      claude_cli: claudeProbe,
      codex_cli: codexProbe,
    },
  };
}
