import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, delimiter, resolve } from "node:path";
import { promisify } from "node:util";
import type { ServerPaths } from "./state_bus";

function options(paths: ServerPaths) {
  const path = [process.env.PATH, join(homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"].join(
    delimiter,
  );
  return {
    env: { ...process.env, PATH: path, SWARM_ENGINE_ROOT: resolve(paths.pluginRoot, "engine") },
    encoding: "utf8" as const,
    maxBuffer: 32 * 1024 * 1024,
  };
}

export function initialize(paths: ServerPaths, workspace: string, title?: string) {
  const args = ["init", "--workspace", workspace];
  if (title) args.push("--title=" + title);
  return JSON.parse(execFileSync(paths.engineBinPath, args, options(paths))) as {
    ok: true;
    swarm_dir: string;
    workspace: string;
    swarm_id: string;
  };
}

export async function engine(
  paths: ServerPaths,
  args: string[],
  payload?: object,
): Promise<Record<string, unknown>> {
  const tmp = payload && mkdtempSync(join(tmpdir(), "swarm-payload-"));
  try {
    if (tmp) {
      const file = join(tmp, "payload.json");
      writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
      args.push("--payload-file", file);
    }
    const result = await promisify(execFile)(paths.engineBinPath, args, options(paths));
    return JSON.parse(result.stdout);
  } catch (err) {
    const failure = err as Error & { stdout?: string; stderr?: string };
    if (args[0] === "doctor" && failure.stdout?.trim()) return JSON.parse(failure.stdout);
    throw new Error(failure.stderr?.trim() || failure.message);
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}
