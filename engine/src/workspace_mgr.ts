import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { withFileLock } from "./fsx";
import type { WorkspaceMode } from "./types";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}
function probe(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
export function ensureGitExclude(cwd: string, names: string[] = []) {
  const common = probe(cwd, "rev-parse", "--git-common-dir");
  if (!common) return;
  const file = resolve(cwd, common, "info/exclude");
  withFileLock(file + ".swarm-lock", () => {
    const raw = existsSync(file) ? readFileSync(file, "utf8") : "";
    const prefix = git(cwd, "rev-parse", "--show-prefix");
    const wanted = ["/.swarm/", ...(prefix ? [`/${prefix}.swarm/`] : []), ...names.map((name) => "/" + name)];
    const missing = wanted.filter((line) => !raw.split(/\r?\n/).includes(line));
    if (missing.length) appendFileSync(file, (raw && !raw.endsWith("\n") ? "\n" : "") + missing.join("\n") + "\n");
  });
}
function memberPath(swarmDir: string, member: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(member)) throw new Error("Invalid workspace member");
  const parent = join(swarmDir, "worktrees");
  if (lstatSync(parent).isSymbolicLink()) throw new Error("Unexpected worktrees symlink");
  return resolve(parent, member);
}
export function provisionMemberWorkspace(
  workspace: string,
  swarmDir: string,
  member: string,
  mode: WorkspaceMode,
  symlinks: string[],
  callerCwd?: string | null,
): { path: string; branch: string | null } {
  if (mode === "inherit") return { path: callerCwd || workspace, branch: null };
  const head = probe(workspace, "rev-parse", "--verify", "HEAD");
  if (!head) return { path: workspace, branch: null };
  const root = git(workspace, "rev-parse", "--show-toplevel");
  const deps = symlinks.filter((name) => existsSync(join(workspace, name)) && !git(workspace, "ls-files", "--", name));
  ensureGitExclude(workspace, deps);
  const path = memberPath(swarmDir, member);
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error(`Workspace already exists: ${path}`);
  const branch = `swarm/${basename(swarmDir)}/${member}`;
  try {
    if (mode === "share") git(workspace, "worktree", "add", "--force", "-B", branch, path, head);
    else {
      git(workspace, "clone", "--local", "--no-hardlinks", "--", root, path);
      git(path, "checkout", "-B", branch, head);
      ensureGitExclude(path, deps);
    }
    for (const name of deps) {
      const dest = join(path, name);
      if (!lstatSync(dest, { throwIfNoEntry: false })) symlinkSync(join(workspace, name), dest, "dir");
    }
    return { path, branch };
  } catch (err) {
    cleanupMemberWorkspace(workspace, swarmDir, member, mode, path);
    throw err;
  }
}

export function cleanupMemberWorkspace(
  workspace: string,
  swarmDir: string,
  member: string,
  mode: WorkspaceMode,
  worktreePath?: string | null,
) {
  if (mode === "inherit" || !worktreePath || resolve(worktreePath) === resolve(workspace)) return;
  const path = memberPath(swarmDir, member);
  if (
    resolve(worktreePath) !== path ||
    realpathSync(swarmDir) !== join(realpathSync(workspace), ".swarm", basename(swarmDir))
  )
    throw new Error("Unexpected worktree location");
  if (mode === "share") probe(workspace, "worktree", "remove", "--force", path);
  rmSync(path, { recursive: true, force: true });
  if (mode === "share") git(workspace, "worktree", "prune");
}

export function inspectMemberWorkspace(path: string) {
  const status = git(path, "status", "--porcelain=v1", "-z", "--no-renames");
  const files = status
    .split("\0")
    .filter(Boolean)
    .map((line) => line.slice(3));
  return { dirty: !!files.length, changed_files: files, head: probe(path, "rev-parse", "HEAD") ?? undefined };
}
