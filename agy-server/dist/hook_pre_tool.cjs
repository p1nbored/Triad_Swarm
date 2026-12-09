"use strict";

// src/hook_pre_tool.ts
var import_node_fs = require("node:fs");
var import_node_path = require("node:path");
function readStdinSync() {
  try {
    return (0, import_node_fs.readFileSync)(0, "utf8");
  } catch {
    return "";
  }
}
function isUnderDir(targetPath, baseDir) {
  const normTarget = (0, import_node_path.normalize)((0, import_node_path.resolve)(targetPath));
  const normBase = (0, import_node_path.normalize)((0, import_node_path.resolve)(baseDir));
  return normTarget === normBase || normTarget.startsWith(normBase + import_node_path.sep);
}
function extractTargetPath(args, cwd) {
  if (!args) return null;
  const raw = args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.file_path ?? args.filePath;
  if (typeof raw !== "string" || !raw.trim()) return null;
  return (0, import_node_path.isAbsolute)(raw) ? (0, import_node_path.normalize)(raw) : (0, import_node_path.resolve)(cwd, raw);
}
function findActiveLock(workspaces, targetPath) {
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
    const lockPath = (0, import_node_path.resolve)(ws, ".triad", "active.lock");
    if (!(0, import_node_fs.existsSync)(lockPath)) continue;
    try {
      const raw = (0, import_node_fs.readFileSync)(lockPath, "utf8").trim();
      const parsed = raw ? JSON.parse(raw) : {};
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
function main() {
  const raw = readStdinSync();
  if (!raw.trim()) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }
  const cwd = input.cwd || process.cwd();
  const workspaces = Array.from(
    new Set([...input.workspacePaths ?? [], ...input.cwd ? [input.cwd] : []].filter(Boolean))
  );
  const targetPath = extractTargetPath(input.toolCall?.args, cwd);
  const active = findActiveLock(workspaces, targetPath);
  if (!active || !targetPath) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }
  const triadDir = (0, import_node_path.resolve)(active.workspace, ".triad");
  if (isUnderDir(targetPath, triadDir) || targetPath.includes(`${import_node_path.sep}.triad${import_node_path.sep}`)) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }
  if (input.artifactDirectoryPath && isUnderDir(targetPath, input.artifactDirectoryPath)) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }
  if (targetPath.includes(`${import_node_path.sep}.gemini${import_node_path.sep}antigravity${import_node_path.sep}brain${import_node_path.sep}`)) {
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
  if (isUnderDir(targetPath, active.workspace)) {
    const missionLabel = active.lock.mission_id ? ` (mission: ${active.lock.mission_id})` : "";
    const reason = `Triad Swarm active lock is engaged${missionLabel} at ${active.workspace}/.triad/active.lock. Top-level Gemini must not directly edit repository source files while Claude Fable / Codex Astra worktrees are active. Write only to .triad/ or the conversation artifact directory, use triad_intervene to steer the swarm, or wait for MISSION_COMPLETE.`;
    process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\n");
    return;
  }
  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
}
main();
