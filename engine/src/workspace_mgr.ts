import { randomUUID } from "node:crypto";
import { EXTERNAL_COORDINATOR } from "./lead";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  cpSync,
  appendFileSync,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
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
    if (missing.length)
      appendFileSync(file, (raw && !raw.endsWith("\n") ? "\n" : "") + missing.join("\n") + "\n");
  });
}
function memberPath(swarmDir: string, member: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(member)) throw new Error("Invalid workspace member");
  const parent = join(swarmDir, "worktrees");
  if (lstatSync(parent).isSymbolicLink()) throw new Error("Unexpected worktrees symlink");
  return resolve(parent, member);
}
function copyFolder(source: string, path: string, omitSymlinks: string[]) {
  let entries = 0,
    bytes = 0;
  mkdirSync(path);
  for (const name of readdirSync(source)) {
    if (name === ".swarm" || name === ".git") continue;
    cpSync(join(source, name), join(path, name), {
      recursive: true,
      verbatimSymlinks: true,
      filter(file) {
        if ([".swarm", ".git"].includes(basename(file))) return false;
        const stat = lstatSync(file);
        if (stat.isSymbolicLink() && omitSymlinks.includes(basename(file))) return false;
        if (stat.isFile()) bytes += stat.size;
        if (++entries > 100_000 || bytes > 4 * 1024 ** 3)
          throw new Error("Workspace exceeds isolated copy limits");
        return true;
      },
    });
  }
}

// Replay index and worktree separately so the caller's staging boundary survives.
function copyLocalChanges(root: string, path: string) {
  const maxBuffer = 128 * 1024 * 1024;
  for (const staged of [true, false]) {
    const patch = execFileSync(
      "git",
      [
        "diff",
        "--binary",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        ...(staged ? ["--cached", "HEAD"] : []),
        "--",
      ],
      { cwd: root, maxBuffer },
    );
    if (patch.length)
      execFileSync("git", ["apply", "--whitespace=nowarn", ...(staged ? ["--index"] : [])], {
        cwd: path,
        input: patch,
      });
  }
  const files = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer,
  });
  for (const name of files.split("\0")) {
    if (!name || name.split(sep).includes(".swarm")) continue;
    const source = join(root, name);
    const stat = lstatSync(source);
    if (stat.isDirectory()) continue;
    const dest = join(path, name);
    if (stat.isSymbolicLink()) {
      mkdirSync(dirname(dest), { recursive: true });
      symlinkSync(readlinkSync(source), dest);
    } else cpSync(source, dest);
  }
}

// Inspect the final tree, including links from HEAD, both diff layers and
// untracked files. Never follow a directory link while walking the clone.
function isolateLinks(path: string, indexed: boolean) {
  const root = realpathSync(path);
  const dirs = [root];
  while (dirs.length) {
    const dir = dirs.pop()!;
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (item.name === ".git") continue;
      const file = join(dir, item.name);
      if (item.isDirectory()) dirs.push(file);
      if (!item.isSymbolicLink()) continue;
      const target = resolve(dir, readlinkSync(file));
      if (target === root || target.startsWith(root + sep)) {
        // A relative link may traverse another link, including a link to
        // the caller. A dangling internal link is safe once escapes are gone.
        if (!existsSync(file)) continue;
        const actual = realpathSync(file);
        if (actual === root || actual.startsWith(root + sep)) continue;
      }
      const name = relative(root, file);
      // Avoid presenting a silent deletion of a versioned file to a worker.
      if (indexed && git(root, "--literal-pathspecs", "ls-files", "--", name))
        throw Error("Branch would share a tracked symlink outside the clone: " + name);
      rmSync(file);
    }
  }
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
  const base = callerCwd || workspace;
  const head = probe(base, "rev-parse", "--verify", "HEAD");
  const path = memberPath(swarmDir, member);
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error(`Workspace already exists: ${path}`);
  // Reappointing the same fixed slot must never reset its previous Git branch.
  const suffix = member === EXTERNAL_COORDINATOR && mode === "share" ? "-" + randomUUID() : "";
  const branch = `swarm/${basename(swarmDir)}/${member}${suffix}`;
  try {
    if (!head) {
      copyFolder(base, path, mode === "branch" ? symlinks : []);
      if (mode === "branch") isolateLinks(path, false);
      return { path, branch: null };
    }
    const root = git(base, "rev-parse", "--show-toplevel");
    const deps = symlinks.filter(
      (name) => existsSync(join(root, name)) && !git(root, "ls-files", "--", name),
    );
    ensureGitExclude(root, deps);
    if (mode === "share") git(root, "worktree", "add", "-b", branch, path, head);
    else {
      git(base, "clone", "--local", "--no-hardlinks", "--", root, path);
      git(path, "checkout", "-b", branch, head);
      ensureGitExclude(path, deps);
    }
    copyLocalChanges(root, path);
    if (mode === "branch") isolateLinks(path, true);
    for (const name of mode === "share" ? deps : []) {
      const dest = join(path, name);
      if (!lstatSync(dest, { throwIfNoEntry: false })) symlinkSync(join(root, name), dest, "dir");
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
  if (mode === "share" && existsSync(join(path, ".git"))) probe(path, "worktree", "remove", "--force", path);
  rmSync(path, { recursive: true, force: true });
}

export function inspectMemberWorkspace(path: string) {
  const status = git(path, "status", "--porcelain=v1", "-z", "--no-renames");
  const files = status
    .split("\0")
    .filter(Boolean)
    .map((line) => line.slice(3));
  return { dirty: !!files.length, changed_files: files, head: probe(path, "rev-parse", "HEAD") ?? undefined };
}
