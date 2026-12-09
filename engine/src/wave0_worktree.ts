import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { ensureDir, tail } from "./fsx";
import type { DagPlan, DagSlice } from "./types";

/**
 * Wave 0 contract freeze and Git worktree guard.
 *
 * The user's checkout is never touched. All work happens on the integration
 * branch `triad/<mission_id>` and on per-slice branches checked out under
 * `<workspace>/.triad/worktrees/<slice_id>`. The engine performs every Git
 * write itself: agents edit files, the engine commits, verifies merges in a
 * throwaway reconciliation worktree, and only then fast-forwards integration.
 */

// ---------------------------------------------------------------- path ownership

/** `**` spans directories, `*` and `?` stay within one path segment. */
export function globToRegExp(glob: string): RegExp {
  let pattern = glob.trim().replace(/^\.\//, "");
  if (pattern.endsWith("/")) pattern += "**";
  let re = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          re += "(?:.*/)?"; // `**/` also matches zero directories
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchesAny(file: string, patterns: string[]): boolean {
  const normalized = file.replace(/\\/g, "/").replace(/^\.\//, "");
  return patterns.some((pattern) => {
    const clean = pattern.trim().replace(/^\.\//, "");
    if (!clean) return false;
    // A bare directory name owns everything beneath it.
    if (!/[*?]/.test(clean) && normalized.startsWith(clean.replace(/\/$/, "") + "/")) return true;
    return globToRegExp(clean).test(normalized);
  });
}

/** Files a slice changed outside the paths it owns. */
export function ownedPathViolations(files: string[], ownedPaths: string[]): string[] {
  return files.filter((file) => !matchesAny(file, ownedPaths));
}

interface PatternShape {
  clean: string;
  literal: boolean;
  /** Longest wildcard-free directory prefix. */
  prefix: string;
  /** Fixed file extension, when the pattern ends in one. */
  ext: string | null;
}

function shapeOf(pattern: string): PatternShape {
  const clean = pattern.trim().replace(/^\.\//, "").replace(/\/$/, "");
  const wildcard = clean.search(/[*?]/);
  const literal = wildcard < 0;
  const prefix = literal ? clean : clean.slice(0, wildcard).replace(/[^/]*$/, "").replace(/\/$/, "");
  const ext = /\.[A-Za-z0-9]+$/.exec(clean)?.[0] ?? null;
  return { clean, literal, prefix, ext };
}

function related(a: string, b: string): boolean {
  return a === "" || b === "" || a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

/**
 * Conservative test for "could one file be owned by both pattern sets".
 * Exact for literal paths; for two globs it only rules out overlap when their
 * directory prefixes diverge or their fixed extensions differ.
 */
export function pathsOverlap(a: string[], b: string[]): boolean {
  for (const rawA of a) {
    for (const rawB of b) {
      const pa = shapeOf(rawA);
      const pb = shapeOf(rawB);
      if (pa.literal && pb.literal) {
        if (related(pa.clean, pb.clean) && pa.clean !== "" && pb.clean !== "") return true;
        continue;
      }
      if (!related(pa.prefix, pb.prefix)) continue;
      if (pa.ext && pb.ext && pa.ext !== pb.ext) continue;
      if (pa.literal && pa.ext) {
        if (matchesAny(pa.clean, [pb.clean])) return true;
        continue;
      }
      if (pb.literal && pb.ext) {
        if (matchesAny(pb.clean, [pa.clean])) return true;
        continue;
      }
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- DAG validation

/** Topological layering: every slice runs in the first wave after all of its dependencies. */
export function computeWaves(slices: DagSlice[]): DagSlice[][] {
  const byId = new Map(slices.map((s) => [s.id, s]));
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const visit = (id: string): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) throw new Error(`Dependency cycle through slice "${id}"`);
    visiting.add(id);
    const slice = byId.get(id);
    if (!slice) throw new Error(`Unknown slice "${id}"`);
    const level = slice.depends_on.length === 0 ? 0 : 1 + Math.max(...slice.depends_on.map(visit));
    visiting.delete(id);
    depth.set(id, level);
    return level;
  };
  const waves: DagSlice[][] = [];
  for (const slice of slices) {
    const level = visit(slice.id);
    (waves[level] ??= []).push(slice);
  }
  return waves;
}

/** Semantic checks the JSON Schema cannot express. Returns human-readable problems. */
export function validateDag(dag: DagPlan): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const slice of dag.slices) {
    if (ids.has(slice.id)) problems.push(`duplicate slice id "${slice.id}"`);
    ids.add(slice.id);
  }
  for (const slice of dag.slices) {
    for (const dep of slice.depends_on) {
      if (!ids.has(dep)) problems.push(`slice "${slice.id}" depends on unknown slice "${dep}"`);
      if (dep === slice.id) problems.push(`slice "${slice.id}" depends on itself`);
    }
    for (const path of [...slice.owned_paths, ...(slice.integration_paths ?? [])]) {
      if (isAbsolute(path) || path.split("/").includes("..")) {
        problems.push(`slice "${slice.id}" owns "${path}", which escapes the workspace`);
      }
      if (/^\.?\/?\.triad(\/|$)/.test(path) || /^\.?\/?\.git(\/|$)/.test(path)) {
        problems.push(`slice "${slice.id}" may not own "${path}"`);
      }
    }
    for (const path of slice.integration_paths ?? []) {
      if (!pathsOverlap([path], slice.owned_paths)) {
        problems.push(`slice "${slice.id}" integration path "${path}" is outside its owned_paths`);
      }
    }
    if (slice.mode === "red_to_green" && !slice.repro_cmd) {
      problems.push(`slice "${slice.id}" is red_to_green but has no repro_cmd`);
    }
    if (slice.squad === "multimodal" && !slice.raster_assets?.length) {
      problems.push(`slice "${slice.id}" is multimodal but lists no raster_assets`);
    }
    for (const asset of slice.raster_assets ?? []) {
      if (!matchesAny(asset.path, slice.owned_paths)) {
        problems.push(`slice "${slice.id}" raster asset "${asset.path}" is outside its owned_paths`);
      }
    }
  }
  if (problems.length > 0) return problems;

  let waves: DagSlice[][];
  try {
    waves = computeWaves(dag.slices);
  } catch (err) {
    return [(err as Error).message];
  }
  for (const wave of waves) {
    for (let i = 0; i < wave.length; i += 1) {
      for (let j = i + 1; j < wave.length; j += 1) {
        if (pathsOverlap(wave[i].owned_paths, wave[j].owned_paths)) {
          problems.push(`slices "${wave[i].id}" and "${wave[j].id}" run in the same wave but their owned_paths overlap`);
        }
      }
    }
  }
  return problems;
}

// ---------------------------------------------------------------- shell commands

export interface CommandResult {
  command: string;
  code: number | null;
  ok: boolean;
  output: string;
  durationMs: number;
  timedOut: boolean;
}

/** Runs a gate command through the shell with the worktree as cwd. */
export function runCommand(command: string, cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv = process.env): Promise<CommandResult> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const child = spawn(command, { cwd, env: { ...env, CI: env.CI ?? "1" }, shell: true, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    let timedOut = false;
    const collect = (chunk: Buffer): void => {
      output = tail(output + chunk.toString("utf8"), 24000);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-(child.pid as number), "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    const done = (code: number | null, extra = ""): void => {
      clearTimeout(timer);
      resolvePromise({
        command,
        code,
        ok: code === 0 && !timedOut,
        output: (output + extra).trim(),
        durationMs: Date.now() - started,
        timedOut,
      });
    };
    child.on("error", (err) => done(null, `\n${err.message}`));
    child.on("close", (code) => done(code));
  });
}

// ---------------------------------------------------------------- git

export class GitError extends Error {
  constructor(
    message: string,
    public readonly stderr: string
  ) {
    super(message);
    this.name = "GitError";
  }
}

export interface Worktree {
  id: string;
  path: string;
  branch: string;
  baseSha: string;
}

export interface ReconcileResult {
  ok: boolean;
  merged: string[];
  conflict?: { sliceId: string; files: string[] };
  worktree: Worktree;
}

export class GitWorkspace {
  readonly workspace: string;
  readonly integrationBranch: string;
  readonly worktreesDir: string;

  constructor(
    workspace: string,
    readonly missionId: string,
    private readonly author: { name: string; email: string },
    private readonly symlinks: string[] = []
  ) {
    this.workspace = resolve(workspace);
    this.integrationBranch = `triad/${missionId}`;
    this.worktreesDir = join(this.workspace, ".triad", "worktrees");
  }

  git(args: string[], cwd: string = this.workspace, allowFail = false): string {
    try {
      return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" },
      }).trimEnd();
    } catch (err) {
      const e = err as { stderr?: string | Buffer; stdout?: string | Buffer; message: string };
      const stderr = String(e.stderr ?? "").trim();
      if (allowFail) return "";
      throw new GitError(`git ${args.join(" ")} failed: ${stderr || e.message}`, stderr);
    }
  }

  private succeeds(args: string[], cwd: string = this.workspace): boolean {
    try {
      execFileSync("git", args, { cwd, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }

  /** Throws unless the workspace is a Git work tree with at least one commit. */
  assertRepo(): { head: string } {
    if (!existsSync(this.workspace)) throw new Error(`Workspace does not exist: ${this.workspace}`);
    if (!this.succeeds(["rev-parse", "--is-inside-work-tree"])) {
      throw new Error(`Workspace is not a Git repository: ${this.workspace}`);
    }
    const head = this.git(["rev-parse", "--verify", "HEAD"], this.workspace, true);
    if (!head) throw new Error(`Workspace has no commits yet; commit once before starting a mission: ${this.workspace}`);
    return { head };
  }

  resolveRef(ref: string): string {
    return this.git(["rev-parse", "--verify", `${ref}^{commit}`]);
  }

  /**
   * Keeps engine state out of the user's `git status` without editing their
   * tracked .gitignore: entries go to the repository-local info/exclude.
   */
  ensureExcluded(): void {
    const commonDir = resolve(this.workspace, this.git(["rev-parse", "--git-common-dir"]));
    const file = join(ensureDir(join(commonDir, "info")), "exclude");
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    const lines = new Set(current.split("\n").map((l) => l.trim()));
    const wanted = ["/.triad/", ...this.symlinks.map((name) => `/${name}`)].filter((entry) => !lines.has(entry));
    if (wanted.length > 0) {
      appendFileSync(file, `${current.endsWith("\n") || !current ? "" : "\n"}${wanted.join("\n")}\n`);
    }
  }

  /** Creates `triad/<mission_id>` at the base ref. Safe to call again on resume. */
  createIntegrationBranch(baseRef = "HEAD"): { baseSha: string; created: boolean } {
    const existing = this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${this.integrationBranch}`], this.workspace, true);
    if (existing) return { baseSha: existing, created: false };
    const baseSha = this.resolveRef(baseRef);
    this.git(["branch", "--no-track", this.integrationBranch, baseSha]);
    return { baseSha, created: true };
  }

  integrationTip(): string {
    return this.resolveRef(`refs/heads/${this.integrationBranch}`);
  }

  /** Where the integration branch left `ref`; used to recover the mission base on resume. */
  mergeBase(ref: string): string {
    return this.git(["merge-base", `refs/heads/${this.integrationBranch}`, ref], this.workspace, true);
  }

  /** Deletes merged per-slice branches once their worktrees are gone. */
  pruneSliceBranches(): void {
    const prefix = `refs/heads/triad-wt/${this.missionId}/`;
    const refs = this.git(["for-each-ref", "--format=%(refname:short)", prefix], this.workspace, true);
    for (const branch of refs.split("\n").map((l) => l.trim()).filter(Boolean)) {
      // A branch still checked out in a worktree is refused by git; that is the intent.
      this.git(["branch", "-D", branch], this.workspace, true);
    }
  }

  private sliceBranch(id: string): string {
    return `triad-wt/${this.missionId}/${id}`;
  }

  /**
   * Checks out a fresh branch for a slice at the current integration tip.
   * An existing worktree for the same id is reused, which is what a resumed
   * supervisor wants.
   */
  provisionWorktree(id: string): Worktree {
    const path = join(this.worktreesDir, id);
    const branch = this.sliceBranch(id);
    if (existsSync(join(path, ".git"))) {
      const baseSha = this.git(["merge-base", "HEAD", this.integrationBranch], path);
      return { id, path, branch, baseSha };
    }
    ensureDir(this.worktreesDir);
    this.git(["worktree", "prune"]);
    const baseSha = this.integrationTip();
    this.git(["worktree", "add", "--force", "-B", branch, path, baseSha]);
    this.linkSharedDirs(path);
    return { id, path, branch, baseSha };
  }

  /**
   * A worktree pinned to the current integration tip, for read-only agents
   * (planners, reviewers). They see exactly the committed mission state and
   * never the user's uncommitted edits.
   */
  syncToIntegration(id: string): Worktree {
    const worktree = this.provisionWorktree(id);
    const tip = this.integrationTip();
    this.resetHard(worktree.path, tip);
    return { ...worktree, baseSha: tip };
  }

  /** Dependency directories are untracked, so a new worktree would not have them. */
  private linkSharedDirs(worktreePath: string): void {
    for (const name of this.symlinks) {
      const source = join(this.workspace, name);
      const target = join(worktreePath, name);
      if (!existsSync(source) || existsSync(target)) continue;
      if (this.git(["ls-files", "--", name], this.workspace, true)) continue; // tracked: checkout already has it
      try {
        symlinkSync(source, target, lstatSync(source).isDirectory() ? "dir" : "file");
      } catch {
        // best effort; the gate will report a missing dependency clearly
      }
    }
  }

  removeWorktree(id: string): void {
    const path = join(this.worktreesDir, id);
    if (!existsSync(path)) return;
    this.git(["worktree", "remove", "--force", path], this.workspace, true);
    rmSync(path, { recursive: true, force: true });
    this.git(["worktree", "prune"], this.workspace, true);
  }

  /** Every file that differs from `baseSha`: committed, staged, unstaged and untracked. */
  changedFiles(worktreePath: string, baseSha: string): string[] {
    const tracked = this.git(["diff", "--name-only", "--no-renames", baseSha], worktreePath);
    const untracked = this.git(["ls-files", "--others", "--exclude-standard"], worktreePath);
    return Array.from(new Set(`${tracked}\n${untracked}`.split("\n").map((l) => l.trim()).filter(Boolean))).sort();
  }

  deletedFiles(worktreePath: string, baseSha: string): string[] {
    return this.git(["diff", "--name-only", "--no-renames", "--diff-filter=D", baseSha], worktreePath)
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  }

  /** Unified diff of the working tree against `baseSha`, untracked files included. */
  diffAgainst(worktreePath: string, baseSha: string): string {
    this.git(["add", "--all", "--intent-to-add"], worktreePath, true);
    return this.git(["diff", "--no-color", "--no-renames", baseSha], worktreePath);
  }

  diffRange(from: string, to: string): string {
    return this.git(["diff", "--no-color", "--no-renames", `${from}..${to}`]);
  }

  diffStat(from: string, to: string): string {
    return this.git(["diff", "--stat", "--no-color", `${from}..${to}`]);
  }

  filesBetween(from: string, to: string): string[] {
    return this.git(["diff", "--name-only", "--no-renames", `${from}..${to}`])
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  }

  /** Restores files a slice was not allowed to touch. */
  revertPaths(worktreePath: string, baseSha: string, files: string[]): void {
    for (const file of files) {
      const inBase = this.succeeds(["cat-file", "-e", `${baseSha}:${file}`], worktreePath);
      if (inBase) {
        this.git(["checkout", baseSha, "--", file], worktreePath, true);
      } else {
        this.git(["rm", "--cached", "--force", "--quiet", "--", file], worktreePath, true);
        rmSync(join(worktreePath, file), { recursive: true, force: true });
      }
    }
  }

  /** Discards everything since `sha`, including untracked files. */
  resetHard(worktreePath: string, sha: string): void {
    this.git(["reset", "--hard", sha], worktreePath);
    this.git(["clean", "-fd"], worktreePath);
  }

  /**
   * Commits all changes in a worktree. Hooks are skipped: the engine's own
   * gate is the verification here, and the user's hooks run when they merge.
   */
  commitAll(worktreePath: string, message: string): string | null {
    this.git(["add", "--all"], worktreePath);
    if (this.succeeds(["diff", "--cached", "--quiet"], worktreePath)) return null;
    this.git(
      ["-c", `user.name=${this.author.name}`, "-c", `user.email=${this.author.email}`, "commit", "--no-verify", "-m", message],
      worktreePath
    );
    return this.git(["rev-parse", "HEAD"], worktreePath);
  }

  head(worktreePath: string): string {
    return this.git(["rev-parse", "HEAD"], worktreePath);
  }

  /**
   * Moves the integration branch forward to `newSha`. Refuses anything that is
   * not a fast-forward, and uses a compare-and-swap so a concurrent update
   * cannot be overwritten.
   */
  fastForwardIntegration(newSha: string): void {
    const current = this.integrationTip();
    if (current === newSha) return;
    if (!this.succeeds(["merge-base", "--is-ancestor", current, newSha])) {
      throw new GitError(`Refusing non-fast-forward update of ${this.integrationBranch}`, "");
    }
    this.git(["update-ref", `refs/heads/${this.integrationBranch}`, newSha, current]);
  }

  /**
   * Merges slice branches into a throwaway reconciliation worktree cut from
   * the integration tip. The caller verifies that tree and then calls
   * `fastForwardIntegration`; integration itself is never merged into directly.
   */
  reconcile(reconId: string, slices: Array<{ id: string; branch: string }>): ReconcileResult {
    this.removeWorktree(reconId);
    const worktree = this.provisionWorktree(reconId);
    const merged: string[] = [];
    for (const slice of slices) {
      const ok = this.succeeds(
        [
          "-c",
          `user.name=${this.author.name}`,
          "-c",
          `user.email=${this.author.email}`,
          "merge",
          "--no-ff",
          "--no-verify",
          "-m",
          `triad: merge slice ${slice.id}`,
          slice.branch,
        ],
        worktree.path
      );
      if (!ok) {
        const files = this.git(["diff", "--name-only", "--diff-filter=U"], worktree.path, true)
          .split("\n")
          .filter(Boolean);
        return { ok: false, merged, conflict: { sliceId: slice.id, files }, worktree };
      }
      merged.push(slice.id);
    }
    return { ok: true, merged, worktree };
  }

  abortMerge(worktreePath: string): void {
    this.git(["merge", "--abort"], worktreePath, true);
  }
}
