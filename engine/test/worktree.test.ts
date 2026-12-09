import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { DagPlan, DagSlice } from "../src/types";
import { GitError, GitWorkspace, computeWaves, globToRegExp, matchesAny, ownedPathViolations, pathsOverlap, runCommand, validateDag } from "../src/wave0_worktree";
import { git, makeRepo, writeFiles } from "./helpers";

const AUTHOR = { name: "Triad Swarm", email: "triad-swarm@localhost" };

function slice(id: string, patch: Partial<DagSlice> = {}): DagSlice {
  return { id, title: id, squad: "medium", depends_on: [], owned_paths: [`src/${id}/**`], spec: "do it", acceptance_criteria: [], ...patch };
}

function dag(slices: DagSlice[]): DagPlan {
  return { summary: "s", gates: { typecheck: null, build: null, lint: null, test: null }, wave0: { contracts: [], files: [] }, slices };
}

test("globs: ** spans directories, * and ? stay inside one segment", () => {
  assert.ok(globToRegExp("src/**/*.ts").test("src/a/b/c.ts"));
  assert.ok(globToRegExp("src/**/*.ts").test("src/c.ts"));
  assert.ok(!globToRegExp("src/*.ts").test("src/a/c.ts"));
  assert.ok(globToRegExp("src/?.ts").test("src/a.ts"));
  assert.ok(!globToRegExp("src/a.ts").test("src/aXts"), "dots are literal");
  assert.ok(matchesAny("src/api/user.ts", ["src/api"]), "a bare directory owns everything beneath it");
  assert.ok(matchesAny("./src/api/user.ts", ["src/api/"]));
  assert.ok(!matchesAny("src/apix/user.ts", ["src/api"]));
  assert.ok(matchesAny("anything/at/all.md", ["**"]));
});

test("owned_paths: files outside a slice's ownership are reported", () => {
  assert.deepEqual(ownedPathViolations(["src/api/a.ts", "src/ui/b.tsx", "README.md"], ["src/api/**", "*.md"]), ["src/ui/b.tsx"]);
  assert.deepEqual(ownedPathViolations(["src/api/a.ts"], ["src/api/**"]), []);
});

test("pathsOverlap: disjoint ownership is recognised, shared files are caught", () => {
  assert.ok(!pathsOverlap(["src/api/**"], ["src/ui/**"]));
  assert.ok(!pathsOverlap(["src/**/*.ts"], ["src/**/*.css"]));
  assert.ok(!pathsOverlap(["src/a.ts"], ["src/b.ts"]));
  assert.ok(pathsOverlap(["src/**"], ["src/ui/**"]));
  assert.ok(pathsOverlap(["src/api/user.ts"], ["src/api/**"]));
  assert.ok(pathsOverlap(["src/api"], ["src/api/user.ts"]));
  assert.ok(pathsOverlap(["**"], ["docs/x.md"]));
  assert.ok(!pathsOverlap(["src/api/user.ts"], ["src/ui/**"]));
});

test("DAG: waves are topological layers", () => {
  const waves = computeWaves([slice("a"), slice("b", { depends_on: ["a"] }), slice("c"), slice("d", { depends_on: ["b", "c"] })]);
  assert.deepEqual(waves.map((w) => w.map((s) => s.id)), [["a", "c"], ["b"], ["d"]]);
  assert.throws(() => computeWaves([slice("a", { depends_on: ["b"] }), slice("b", { depends_on: ["a"] })]), /cycle/);
});

test("DAG validation: the rules the JSON Schema cannot express", () => {
  assert.deepEqual(validateDag(dag([slice("a"), slice("b", { depends_on: ["a"] })])), []);
  const problems = (slices: DagSlice[]): string => validateDag(dag(slices)).join("\n");
  assert.match(problems([slice("a"), slice("a")]), /duplicate slice id/);
  assert.match(problems([slice("a", { depends_on: ["ghost"] })]), /unknown slice "ghost"/);
  assert.match(problems([slice("a", { owned_paths: ["../outside/**"] })]), /escapes the workspace/);
  assert.match(problems([slice("a", { owned_paths: ["/etc/passwd"] })]), /escapes the workspace/);
  assert.match(problems([slice("a", { owned_paths: [".git/hooks/**"] })]), /may not own/);
  assert.match(problems([slice("a", { owned_paths: [".triad/**"] })]), /may not own/);
  assert.match(problems([slice("a", { owned_paths: ["src/**"] }), slice("b", { owned_paths: ["src/b/**"] })]), /owned_paths overlap/);
  assert.deepEqual(validateDag(dag([slice("a", { owned_paths: ["src/**"] }), slice("b", { owned_paths: ["src/b/**"], depends_on: ["a"] })])), [], "sequential slices may share paths");
  assert.match(problems([slice("a", { integration_paths: ["lib/wire.ts"] })]), /outside its owned_paths/);
  assert.match(problems([slice("a", { squad: "hardest", mode: "red_to_green" })]), /no repro_cmd/);
  assert.match(problems([slice("a", { squad: "multimodal" })]), /no raster_assets/);
  assert.match(problems([slice("a", { raster_assets: [{ path: "public/hero.png", brief: "b", engine: "dual" }] })]), /outside its owned_paths/);
  assert.match(problems([slice("a", { depends_on: ["b"] }), slice("b", { depends_on: ["a"] })]), /cycle/);
});

test("runCommand reports exit codes, output and timeouts", async () => {
  const repo = makeRepo();
  const pass = await runCommand("node test/run.js", repo, 10000);
  assert.equal(pass.ok, true);
  assert.match(pass.output, /all tests passed/);
  const fail = await runCommand("node -e \"console.error('boom'); process.exit(3)\"", repo, 10000);
  assert.deepEqual([fail.ok, fail.code], [false, 3]);
  assert.match(fail.output, /boom/);
  const slow = await runCommand("node -e \"setTimeout(() => {}, 30000)\"", repo, 300);
  assert.deepEqual([slow.ok, slow.timedOut], [false, true]);
});

test("git guard: integration branch, worktrees, owned-path revert, reconcile, fast-forward", () => {
  const repo = makeRepo();
  const head = git(repo, "rev-parse", "HEAD");
  const ws = new GitWorkspace(repo, "m-001", AUTHOR, ["node_modules"]);
  assert.equal(ws.assertRepo().head, head);
  ws.ensureExcluded();
  ws.ensureExcluded();
  const exclude = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
  assert.equal(exclude.match(/^\/\.triad\/$/gm)?.length, 1, "the exclude entry is written once");

  const created = ws.createIntegrationBranch();
  assert.deepEqual(created, { baseSha: head, created: true });
  assert.equal(ws.integrationBranch, "triad/m-001");
  assert.equal(ws.createIntegrationBranch().created, false);

  // Untracked dependency directories are shared into each worktree by symlink.
  mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");

  const a = ws.provisionWorktree("a");
  const b = ws.provisionWorktree("b");
  assert.equal(a.path, join(repo, ".triad", "worktrees", "a"));
  assert.equal(a.branch, "triad-wt/m-001/a");
  assert.equal(a.baseSha, head);
  assert.ok(existsSync(join(a.path, "node_modules", "dep", "index.js")));

  writeFiles(a.path, { "src/a.js": "exports.a = 1;\n", "README.md": "stray\n", "src/math.js": "exports.add = (a, b) => a - b;\n" });
  assert.deepEqual(ws.changedFiles(a.path, a.baseSha), ["README.md", "src/a.js", "src/math.js"]);
  const violations = ownedPathViolations(ws.changedFiles(a.path, a.baseSha), ["src/a.js"]);
  assert.deepEqual(violations, ["README.md", "src/math.js"]);
  ws.revertPaths(a.path, a.baseSha, violations);
  assert.deepEqual(ws.changedFiles(a.path, a.baseSha), ["src/a.js"]);
  assert.equal(readFileSync(join(a.path, "src", "math.js"), "utf8"), "exports.add = (a, b) => a + b;\n");
  assert.match(ws.diffAgainst(a.path, a.baseSha), /\+exports\.a = 1;/);

  const shaA = ws.commitAll(a.path, "triad(a): add a") as string;
  assert.equal(git(a.path, "log", "-1", "--format=%an <%ae>"), "Triad Swarm <triad-swarm@localhost>");
  assert.equal(ws.commitAll(a.path, "nothing"), null, "no empty commits");
  assert.ok(!git(a.path, "ls-files").includes("node_modules"), "the dependency symlink is never committed");

  writeFiles(b.path, { "src/b.js": "exports.b = 2;\n" });
  ws.commitAll(b.path, "triad(b): add b");

  const recon = ws.reconcile("_recon", [
    { id: "a", branch: a.branch },
    { id: "b", branch: b.branch },
  ]);
  assert.equal(recon.ok, true);
  assert.deepEqual(recon.merged, ["a", "b"]);
  assert.ok(existsSync(join(recon.worktree.path, "src", "a.js")) && existsSync(join(recon.worktree.path, "src", "b.js")));
  assert.equal(ws.integrationTip(), head, "integration does not move until the merged tree is verified");

  const merged = ws.head(recon.worktree.path);
  ws.fastForwardIntegration(merged);
  assert.equal(ws.integrationTip(), merged);
  assert.deepEqual(ws.filesBetween(head, merged), ["src/a.js", "src/b.js"]);
  assert.throws(() => ws.fastForwardIntegration(shaA), GitError, "moving integration backwards or sideways is refused");

  // The user's checkout is never touched.
  assert.equal(git(repo, "rev-parse", "HEAD"), head);
  assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  assert.equal(git(repo, "status", "--porcelain"), "");

  const scout = ws.syncToIntegration("_scout");
  assert.equal(scout.baseSha, merged);
  assert.ok(existsSync(join(scout.path, "src", "b.js")));

  ws.removeWorktree("a");
  ws.removeWorktree("b");
  ws.removeWorktree("_recon");
  ws.pruneSliceBranches();
  assert.equal(git(repo, "branch", "--list", "triad-wt/m-001/a"), "");
  assert.notEqual(git(repo, "branch", "--list", "triad-wt/m-001/_scout"), "", "a branch still checked out is kept");
});

test("git guard: a merge conflict is reported with the slice and files, and integration stays put", () => {
  const repo = makeRepo();
  const ws = new GitWorkspace(repo, "m-002", AUTHOR);
  const { baseSha } = ws.createIntegrationBranch();
  const a = ws.provisionWorktree("a");
  const b = ws.provisionWorktree("b");
  writeFiles(a.path, { "src/math.js": "exports.add = (a, b) => a + b + 0;\n" });
  writeFiles(b.path, { "src/math.js": "exports.add = (x, y) => x + y;\n" });
  ws.commitAll(a.path, "a");
  ws.commitAll(b.path, "b");
  const recon = ws.reconcile("_recon", [
    { id: "a", branch: a.branch },
    { id: "b", branch: b.branch },
  ]);
  assert.equal(recon.ok, false);
  assert.deepEqual(recon.merged, ["a"]);
  assert.deepEqual(recon.conflict, { sliceId: "b", files: ["src/math.js"] });
  ws.abortMerge(recon.worktree.path);
  assert.equal(ws.integrationTip(), baseSha);
});

test("git guard: refuses a directory that is not a repository or has no commits", () => {
  const repo = makeRepo();
  assert.throws(() => new GitWorkspace(join(repo, "missing"), "m", AUTHOR).assertRepo(), /does not exist/);
  const tracked = join(repo, "link");
  symlinkSync(repo, tracked);
  assert.doesNotThrow(() => new GitWorkspace(tracked, "m", AUTHOR).assertRepo());
});
