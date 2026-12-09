import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config";
import { coerceExternalVerdict, detectGates, enforceDeltaScope, enforceReproThreshold, isTestFile, parseDiff, staticCheatScan, toLockedIssue, trackFindings } from "../src/review_ratchet";
import type { BlindVerdict, Finding } from "../src/types";
import { makeRepo, writeFiles } from "./helpers";

const cfg = loadConfig();
const REPRO = "call sub(5) with one argument: it returns NaN instead of throwing";

function diffOf(file: string, added: string[], startLine = 10): string {
  return [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, `@@ -${startLine},0 +${startLine},${added.length} @@`, ...added.map((l) => `+${l}`), ""].join("\n");
}

test("diff parsing: added lines carry new-file line numbers, hunks are indexed", () => {
  const diff = [
    "diff --git a/src/a.js b/src/a.js",
    "--- a/src/a.js",
    "+++ b/src/a.js",
    "@@ -1,4 +1,5 @@",
    " const x = 1;",
    "-const y = 2;",
    "+const y = 3;",
    "+const z = 4;",
    " module.exports = x;",
    "@@ -20,2 +21,3 @@ function tail() {",
    " a",
    "+b",
    " c",
    "diff --git a/old.js b/old.js",
    "--- a/old.js",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-gone",
    "-gone",
  ].join("\n");
  const files = parseDiff(diff);
  assert.deepEqual([...files.keys()], ["src/a.js"]);
  assert.deepEqual(files.get("src/a.js")?.added, [
    { line: 2, text: "const y = 3;" },
    { line: 3, text: "const z = 4;" },
    { line: 22, text: "b" },
  ]);
  assert.deepEqual(files.get("src/a.js")?.hunks, [[1, 5], [21, 23]]);
});

test("anti-cheat scan rejects skipped, focused, emptied and deleted tests", () => {
  const cases: Array<[string, string, RegExp]> = [
    ["test/a.test.js", "it.skip('handles zero', () => {});", /\.skip/],
    ["test/a.test.ts", "  describe.only('suite', () => {", /\.only/],
    ["src/__tests__/a.js", "test.only('x', fn)", /\.only/],
    ["test/a.spec.js", "xit('later', () => {})", /xit/],
    ["test/a.spec.js", "fdescribe('focused', () => {})", /xit \/ fit/],
    ["tests/test_math.py", "@pytest.mark.skip(reason='flaky')", /pytest/],
    ["tests/test_math.py", "    assert True", /empty assertion/],
    ["pkg/math_test.go", "\tt.Skip(\"todo\")", /Go/],
    ["src/lib.rs", "#[ignore]", /ignore/],
    ["src/lib.rs", '#[ignore = "slow"]', /ignore/],
    ["src/test/java/FooTest.java", "@Disabled", /@Disabled/],
    ["test/a.test.js", "expect(true).toBe(true);", /empty assertion/],
    ["test/a.test.js", "assert.ok(true)", /empty assertion/],
    ["test/a.test.js", "it('does the thing', () => {})", /empty test body/],
  ];
  for (const [file, line, rule] of cases) {
    const hits = staticCheatScan(diffOf(file, [line]));
    assert.ok(hits.length >= 1, `not caught: ${line}`);
    assert.match(hits.map((h) => h.rule).join(" | "), rule, line);
    assert.equal(hits[0].file, file);
    assert.equal(hits[0].line, 10);
  }
  assert.deepEqual(staticCheatScan("", ["test/math.test.js", "src/math.js"]).map((h) => `${h.file}: ${h.rule}`), ["test/math.test.js: deleted test file"]);
});

test("anti-cheat scan leaves honest code alone", () => {
  const clean = [
    diffOf("test/a.test.js", ["it('adds', () => { assert.strictEqual(add(1, 2), 3); });", "expect(result.ok).toBe(true);", "assert.ok(isValid(input));"]),
    diffOf("src/queue.js", ["if (job.skip) return;", "const only = items.filter(Boolean);", "fit(model, data);", "ctx.assert(true);"]),
    diffOf("app/src/main/java/User.java", ["@Ignore", "private String transientField;"]),
    diffOf("docs/testing.md", ["Use `it.skip` sparingly."]).replace(/\+Use/, " Use"),
  ].join("\n");
  assert.deepEqual(staticCheatScan(clean), []);
  // A skip that was already in the file is not this change's doing.
  const preExisting = ["diff --git a/test/a.test.js b/test/a.test.js", "--- a/test/a.test.js", "+++ b/test/a.test.js", "@@ -1,2 +1,3 @@", " it.skip('old', () => {});", "+it('new', () => { assert.equal(f(), 1); });", " // end"].join("\n");
  assert.deepEqual(staticCheatScan(preExisting), []);
});

test("isTestFile recognises the common layouts", () => {
  for (const f of ["test/a.js", "src/__tests__/a.ts", "src/a.test.tsx", "src/a.spec.js", "pkg/a_test.go", "tests/test_a.py", "src/FooTest.java"]) assert.ok(isTestFile(f), f);
  for (const f of ["src/a.js", "src/contest.js", "src/testing-utils.ts", "latest/a.js"]) assert.ok(!isTestFile(f), f);
});

const verdict = (findings: Finding[], patch: Partial<BlindVerdict> = {}): BlindVerdict => ({ reviewer: "astra-reviewer", verdict: "CHANGES_REQUESTED", summary: "s", findings, ...patch });

test("Layer 1: a P0/P1 without a concrete repro is demoted, and zero blockers reads APPROVED_WITH_NOTES", () => {
  const input = verdict([
    { severity: "P1_BLOCKING", title: "no repro" },
    { severity: "P0_CRITICAL", title: "thin repro", repro_scenario: "it crashes" },
    { severity: "P3_NIT", title: "naming" },
  ]);
  const { verdict: out, demoted } = enforceReproThreshold(input, cfg.models.review.repro_min_chars);
  assert.equal(demoted, 2);
  assert.deepEqual(out.findings.map((f) => f.severity), ["P2_ADVISORY", "P2_ADVISORY", "P3_NIT"]);
  assert.equal(out.verdict, "APPROVED_WITH_NOTES");
  assert.deepEqual(cfg.schemas.issues("blind_verdict", out), []);

  const real = enforceReproThreshold(verdict([{ severity: "P1_BLOCKING", title: "real", repro_scenario: REPRO }]), 24);
  assert.equal(real.demoted, 0);
  assert.equal(real.verdict.verdict, "CHANGES_REQUESTED");

  assert.equal(enforceReproThreshold(verdict([], { verdict: "APPROVED" }), 24).verdict.verdict, "APPROVED");
  assert.equal(enforceReproThreshold(verdict([], { verdict: "CHANGES_REQUESTED" }), 24).verdict.verdict, "APPROVED_WITH_NOTES", "a block with nothing behind it does not block");
  assert.equal(enforceReproThreshold(verdict([], { r1_resolutions: [{ issue_id: "R1-1", status: "UNRESOLVED" }] }), 24).verdict.verdict, "CHANGES_REQUESTED");
});

test("Layer 2: round 2 keeps only regressions on patched lines and rulings on locked issues", () => {
  const delta = parseDiff(diffOf("src/sub.js", ["if (arguments.length !== 2) throw new TypeError('arity');"], 40));
  const input = verdict(
    [
      { severity: "P1_BLOCKING", title: "regression on the patch", file: "src/sub.js", line: 40, repro_scenario: REPRO },
      { severity: "P2_ADVISORY", title: "near the patch", file: "./src/sub.js", line: 43 },
      { severity: "P1_BLOCKING", title: "same file, far away", file: "src/sub.js", line: 400, repro_scenario: REPRO },
      { severity: "P1_BLOCKING", title: "untouched file", file: "src/mul.js", line: 1, repro_scenario: REPRO },
      { severity: "P2_ADVISORY", title: "no location at all" },
      { severity: "P3_NIT", title: "whole-file comment on the patched file", file: "src/sub.js" },
    ],
    { r1_resolutions: [{ issue_id: "R1-1", status: "RESOLVED" }, { issue_id: "R9-9", status: "UNRESOLVED" }] }
  );
  const { verdict: out, discarded } = enforceDeltaScope(input, ["R1-1"], delta);
  assert.deepEqual(out.findings.map((f) => f.title), ["regression on the patch", "near the patch", "whole-file comment on the patched file"]);
  assert.equal(discarded, 3);
  assert.deepEqual(out.r1_resolutions, [{ issue_id: "R1-1", status: "RESOLVED" }], "a ruling on an issue that was never locked is dropped");
});

test("findings from several reviewers are de-duplicated and blocking ones become locked issues", () => {
  const a = verdict([{ severity: "P2_ADVISORY", title: "Arity is not checked", file: "src/sub.js", line: 3 }, { severity: "P3_NIT", title: "naming" }], { reviewer: "fable-reviewer" });
  const b = verdict([{ severity: "P1_BLOCKING", title: "arity is  not checked", file: "src/sub.js", line: 3, repro_scenario: REPRO }], { reviewer: "astra-reviewer" });
  const tracked = trackFindings([a, b], "R1");
  assert.deepEqual(
    tracked.map((f) => [f.id, f.severity, f.reviewer, f.status]),
    [
      ["R1-1", "P1_BLOCKING", "astra-reviewer", "open"],
      ["R1-2", "P3_NIT", "fable-reviewer", "noted"],
    ]
  );
  const locked = toLockedIssue(tracked[0], "R1-1");
  assert.deepEqual(locked, { id: "R1-1", severity: "P1_BLOCKING", title: "arity is  not checked", file: "src/sub.js", line: 3, repro_scenario: REPRO, suggestion: null, reviewer: "astra-reviewer", status: "open", locked_r1: true });
  assert.deepEqual(cfg.schemas.issues("bead_handoff", { objective: "o", frozen_contracts: [], completed_slices: [], active_failures: [], review_round: 1, locked_r1_issues: [locked], next_decision_required: "master_judge" }), []);
});

test("verdicts from AGY (security audit, browser QA) are reduced to schema fields", () => {
  const out = coerceExternalVerdict(
    { reviewer: "gemini-carbon-redteam", verdict: "CHANGES_REQUESTED", findings: [{ severity: "P0_CRITICAL", title: "token logged", file: "src/session.js", line: 9, repro_scenario: REPRO, cwe: "CWE-532" }, { description: "consider rotating", severity: "weird" }, { nothing: true }] },
    "gemini-redteam",
    "gemini-4-carbon",
    "security-auditor"
  ) as BlindVerdict;
  assert.equal(out.reviewer, "gemini-redteam");
  assert.deepEqual(out.findings.map((f) => [f.severity, f.title]), [["P0_CRITICAL", "token logged"], ["P2_ADVISORY", "consider rotating"]]);
  assert.deepEqual(cfg.schemas.issues("blind_verdict", enforceReproThreshold(out, 24).verdict), []);
  assert.equal(coerceExternalVerdict(null, "r", "m", "role"), null);
});

test("gate discovery: explicit brief gates win, then the context pack, then package.json", () => {
  const repo = makeRepo();
  writeFiles(repo, { "package.json": JSON.stringify({ scripts: { test: "node test/run.js", lint: "eslint .", build: "tsc -p ." } }) });
  assert.deepEqual(detectGates({ title: "t", objective: "o" }, "", repo), { setup: null, typecheck: null, build: "npm run build", lint: "npm run lint", test: "npm test" });

  const pack = "## Stack & Build/Test Gates: `pnpm tsc --noEmit`, `pnpm build`, `pnpm eslint .`, `pnpm vitest run`, `<your command>`";
  assert.deepEqual(detectGates({ title: "t", objective: "o" }, pack, repo), { setup: null, typecheck: "pnpm tsc --noEmit", build: "pnpm build", lint: "pnpm eslint .", test: "pnpm vitest run" });

  const explicit = detectGates({ title: "t", objective: "o", gates: { test: "make check", lint: null, setup: "npm ci" } }, pack, repo);
  assert.deepEqual(explicit, { setup: "npm ci", typecheck: "pnpm tsc --noEmit", build: "pnpm build", lint: null, test: "make check" });

  writeFiles(repo, { "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) });
  assert.equal(detectGates({ title: "t", objective: "o" }, "", repo).test, null);
});
