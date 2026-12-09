import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, normalize, resolve, sep } from "node:path";

interface PreToolUseInput {
  conversationId?: string;
  workspacePaths?: string[];
  artifactDirectoryPath?: string;
  cwd?: string;
  hookEventName?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

interface ActiveLockData {
  mission_id?: string;
  conversation_id?: string;
  run_dir?: string;
  pid?: number;
  status?: string;
  created_at?: string;
}

function readStdinSync(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function isUnderDir(targetPath: string, baseDir: string): boolean {
  const normTarget = normalize(resolve(targetPath));
  const normBase = normalize(resolve(baseDir));
  return normTarget === normBase || normTarget.startsWith(normBase + sep);
}

function extractTargetPath(args: Record<string, unknown> | undefined, cwd: string): string | null {
  if (!args) return null;
  const raw =
    args.Path ??
    args.path ??
    args.TargetFile ??
    args.targetFile ??
    args.file_path ??
    args.filePath;
  if (typeof raw !== "string" || !raw.trim()) return null;
  return isAbsolute(raw) ? normalize(raw) : resolve(cwd, raw);
}

function findActiveLock(workspaces: string[], targetPath: string | null): { workspace: string; lock: ActiveLockData } | null {
  const orderedWorkspaces = [...workspaces];
  if (targetPath) {
    orderedWorkspaces.sort((a, b) => {
      const aMatch = isUnderDir(targetPath, a) ? 0 : 1;
      const bMatch = isUnderDir(targetPath, b) ? 0 : 1;
      return aMatch - bMatch;
    });
  }

  for (const ws of orderedWorkspaces) {
    if (!ws) continue;
    const lockPath = resolve(ws, ".triad", "active.lock");
    if (!existsSync(lockPath)) continue;
    try {
      const raw = readFileSync(lockPath, "utf8").trim();
      const parsed: ActiveLockData = raw ? JSON.parse(raw) : {};
      if (parsed.status === "completed" || parsed.status === "aborted") {
        continue;
      }
      return { workspace: ws, lock: parsed };
    } catch {
      return { workspace: ws, lock: {} };
    }
  }
  return null;
}

function main(): void {
  const raw = readStdinSync();
  if (!raw.trim()) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  let input: PreToolUseInput;
  try {
    input = JSON.parse(raw) as PreToolUseInput;
  } catch {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  const cwd = input.cwd || process.cwd();
  const workspaces = Array.from(
    new Set([...(input.workspacePaths ?? []), ...(input.cwd ? [input.cwd] : [])].filter(Boolean))
  );
  const targetPath = extractTargetPath(input.toolCall?.args, cwd);

  const active = findActiveLock(workspaces, targetPath);
  if (!active || !targetPath) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  // Always allow writes inside .triad/, artifactDirectoryPath (brain/), PLUGIN_DATA, and /tmp/
  const triadDir = resolve(active.workspace, ".triad");
  if (isUnderDir(targetPath, triadDir) || targetPath.includes(`${sep}.triad${sep}`)) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  if (input.artifactDirectoryPath && isUnderDir(targetPath, input.artifactDirectoryPath)) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  if (targetPath.includes(`${sep}.gemini${sep}antigravity${sep}brain${sep}`)) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  if (process.env.PLUGIN_DATA && isUnderDir(targetPath, process.env.PLUGIN_DATA)) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  if (isUnderDir(targetPath, "/tmp") || isUnderDir(targetPath, "/private/tmp")) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  // If the target path is inside the locked workspace, block direct source edits
  if (isUnderDir(targetPath, active.workspace)) {
    const missionLabel = active.lock.mission_id ? ` (mission: ${active.lock.mission_id})` : "";
    const reason =
      `Triad Swarm active lock is engaged${missionLabel} at ${active.workspace}/.triad/active.lock. ` +
      `Top-level Gemini must not directly edit repository source files while Claude Fable / Codex Astra worktrees are active. ` +
      `Write only to .triad/ or the conversation artifact directory, use triad_intervene to steer the swarm, or wait for MISSION_COMPLETE.`;
    process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\n");
    return;
  }

  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
}

main();
