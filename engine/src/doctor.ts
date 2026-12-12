import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { assertAllowedArgs, buildCleanEnv, ENGINE_VERSION, type EngineConfig } from "./config";
import { firstLine } from "./fsx";
import { execWorkerTurn } from "./worker_proc";

export async function runDoctor(cfg: EngineConfig, probe = true) {
  const env = buildCleanEnv(cfg);
  async function command(bin: string, args: string[]) {
    try {
      const r = await promisify(execFile)(bin, args, { env, timeout: cfg.timeouts.doctor_probe_ms });
      return r.stdout.trim() || r.stderr.trim();
    } catch {
      return "";
    }
  }
  const [git, claude, auth, codex, login] = await Promise.all([
    command("git", ["--version"]),
    command(cfg.runtimes.claude.bin, ["--version"]),
    command(cfg.runtimes.claude.bin, ["auth", "status", "--json"]),
    command(cfg.runtimes.codex.bin, ["--version"]),
    command(cfg.runtimes.codex.bin, ["login", "status"]),
  ]);
  const ver = git.match(/(\d+)\.(\d+)/);
  let claudeLogin = false;
  try {
    const status = JSON.parse(auth);
    claudeLogin = status.loggedIn === true && ["claude.ai", "oauth_token", "oauth"].includes(status.authMethod);
  } catch {
    /* Missing or unauthenticated CLI. */
  }
  const subscriptions = { claude: claudeLogin, codex: /(?:^|\n)logged in using chatgpt\b/im.test(login) };
  const blocked = (["claude", "codex"] as const).every((rt) => {
    try {
      assertAllowedArgs(cfg, rt, [rt === "claude" ? "--bare" : "--dangerously-bypass-approvals-and-sandbox"]);
      return false;
    } catch {
      return true;
    }
  });
  const checks = [
    { id: "node", ok: Number(process.versions.node.split(".")[0]) >= 20, detail: process.version },
    { id: "git", ok: !!ver && (+ver[1] > 2 || (+ver[1] === 2 && +ver[2] >= 17)), detail: git },
    {
      id: "auth_isolation",
      ok: blocked && cfg.auth_isolation.strip_env.every((k) => !(k in env)),
      detail: "API key stripping and forbidden arguments",
    },
    {
      id: "claude",
      ok: !!claude && subscriptions.claude,
      detail: firstLine(claude) + (claudeLogin ? " (OAuth)" : " (subscription unavailable)"),
    },
    {
      id: "codex",
      ok: !!codex && subscriptions.codex,
      detail: firstLine(codex) + (subscriptions.codex ? " (ChatGPT)" : " (subscription unavailable)"),
    },
  ];
  if (probe) {
    const dir = mkdtempSync(join(tmpdir(), "swarm-doctor-"));
    try {
      const results = await Promise.all(
        Object.entries(cfg.models)
          .filter(([, spec]) => subscriptions[spec.runtime])
          .map(async ([alias, spec]) => {
            const res = await execWorkerTurn(cfg, {
              spec,
              agent: "doctor",
              cwd: dir,
              swarmDir: dir,
              readonly: true,
              prompt: "Reply OK without using tools.",
              timeoutMs: cfg.timeouts.doctor_probe_ms,
            });
            return { id: alias, ok: res.ok && !!res.text, detail: res.error || res.text };
          }),
      );
      checks.push(...results);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { ok: checks.every((c) => c.ok), engine_version: ENGINE_VERSION, checks };
}
