import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PromptSection } from "./beads_state";
import { MissionAborted } from "./control";
import { atomicWriteFile, ensureDir, readJson, sleep, tail, truncate } from "./fsx";
import { Mission, roleTag } from "./mission";
import type {
  BlindVerdict,
  DagPlan,
  Finding,
  GateCommands,
  LockedIssue,
  MasterJudgment,
  MissionBrief,
  ModelAlias,
  RatchetRule,
  ScreenshotEntry,
  Severity,
  TrackedFinding,
  ViewReviews,
} from "./types";
import { matchesAny, ownedPathViolations, runCommand, type CommandResult } from "./wave0_worktree";

/**
 * Local anti-cheat gate, holistic blind review and the Harness Ratchet.
 *
 * The gate costs zero model tokens and must be green before any reviewer is
 * launched. Blind review then runs under the 4-Layer Convergence Lock from
 * PLAN.md Section 5:
 *
 *   1. Concrete repro threshold   P0/P1 without a real repro is demoted
 *   2. Round 2 delta-only scope   only locked R1 issues + patch regressions
 *   3. Master pragmatic veto      OVERRULE_AND_APPROVE with a recorded reason
 *   4. Hard 2-round breaker       then USER_ESCALATION, never a third repair
 */

// ---------------------------------------------------------------- gate command discovery

const TEST_FILE_RE = /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.[A-Za-z0-9]+$|_test\.(go|py|rb)$|(^|\/)test_[^/]+\.py$|Tests?\.(java|kt|cs)$/;

export function isTestFile(file: string): boolean {
  return TEST_FILE_RE.test(file);
}

function classifyCommand(command: string): keyof GateCommands {
  if (/\b(eslint|lint|ruff|flake8|clippy|rubocop|prettier|fmt)\b/i.test(command)) return "lint";
  if (/\b(test|tests|pytest|jest|vitest|mocha|spec|rspec)\b/i.test(command)) return "test";
  if (/\b(tsc|typecheck|type-check|mypy|pyright|check)\b/i.test(command)) return "typecheck";
  return "build";
}

/**
 * Gate commands in priority order: the brief's explicit `gates`, then the
 * context pack's "Stack & Build/Test Gates" line, then package.json scripts.
 */
export function detectGates(brief: MissionBrief, contextPack: string, repoDir: string): GateCommands {
  const gates: GateCommands = { setup: null, typecheck: null, build: null, lint: null, test: null };

  const line = contextPack.split("\n").find((l) => /gates/i.test(l) && l.includes("`"));
  if (line) {
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      const command = match[1].trim();
      if (!command || /^<.*>$/.test(command)) continue; // unfilled template placeholder
      const slot = classifyCommand(command);
      if (!gates[slot]) gates[slot] = command;
    }
  }

  if (!gates.typecheck && !gates.build && !gates.lint && !gates.test) {
    const pkg = readJson<{ scripts?: Record<string, string> }>(join(repoDir, "package.json"));
    const scripts = pkg?.scripts ?? {};
    if (scripts.typecheck) gates.typecheck = "npm run typecheck";
    if (scripts.build) gates.build = "npm run build";
    if (scripts.lint) gates.lint = "npm run lint";
    if (scripts.test && !/no test specified/i.test(scripts.test)) gates.test = "npm test";
  }

  for (const key of ["setup", "typecheck", "build", "lint", "test"] as const) {
    const explicit = brief.gates?.[key];
    if (explicit !== undefined) gates[key] = explicit;
  }
  return gates;
}

// ---------------------------------------------------------------- diff parsing

export interface DiffFile {
  added: Array<{ line: number; text: string }>;
  /** Inclusive new-file line ranges covered by hunks. */
  hunks: Array<[number, number]>;
}

/** Indexes a unified diff by file: added lines and the new-side hunk ranges. */
export function parseDiff(diff: string): Map<string, DiffFile> {
  const files = new Map<string, DiffFile>();
  let current: DiffFile | null = null;
  let line = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      const path = raw.slice(4).trim().replace(/^b\//, "");
      current = path === "/dev/null" ? null : { added: [], hunks: [] };
      if (current) files.set(path, current);
      continue;
    }
    if (raw.startsWith("--- ") || raw.startsWith("diff --git")) {
      if (raw.startsWith("diff --git")) current = null;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (hunk) {
      line = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (current && count > 0) current.hunks.push([line, line + count - 1]);
      continue;
    }
    if (!current) continue;
    if (raw.startsWith("+")) {
      current.added.push({ line, text: raw.slice(1) });
      line += 1;
    } else if (!raw.startsWith("-") && !raw.startsWith("\\")) {
      line += 1;
    }
  }
  return files;
}

// ---------------------------------------------------------------- static anti-cheat scan

export interface CheatHit {
  file: string;
  line: number;
  rule: string;
  excerpt: string;
}

interface CheatRule {
  rule: string;
  re: RegExp;
  /** Patterns too generic to apply outside test files. */
  testFilesOnly?: boolean;
}

const CHEAT_RULES: CheatRule[] = [
  { rule: "skipped test (.skip)", re: /\b(?:describe|it|test|context|suite|bench)\s*\.\s*skip\s*\(/ },
  { rule: "focused test (.only)", re: /\b(?:describe|it|test|context|suite|bench)\s*\.\s*only\s*\(/ },
  { rule: "disabled or focused test (xit / fit)", re: /(?<![.\w$])(?:xit|xdescribe|xtest|fit|fdescribe)\s*\(/, testFilesOnly: true },
  { rule: "skipped test (pytest / unittest)", re: /@pytest\.mark\.(?:skip|skipif|xfail)\b|@unittest\.skip|\bpytest\.skip\s*\(/ },
  { rule: "skipped test (Go)", re: /\bt\.Skip(?:f|Now)?\s*\(/, testFilesOnly: true },
  // Rust keeps unit tests inside the source file, so this one applies everywhere.
  { rule: "ignored test (#[ignore])", re: /#\[ignore(?:\s*=\s*"[^"]*")?\]/ },
  { rule: "ignored test (@Disabled / @Ignore)", re: /@(?:Disabled|Ignore)\b/, testFilesOnly: true },
  {
    rule: "empty assertion",
    re: /\bexpect\s*\(\s*(?:true|1)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*(?:true|1)\s*\)|\bexpect\s*\(\s*true\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)|\bassert(?:\.ok)?\s*\(\s*true\s*\)|\bassert\.(?:equal|strictEqual)\s*\(\s*(true|1)\s*,\s*\1\s*\)|^\s*assert\s+True\s*$|\bassertTrue\s*\(\s*[Tt]rue\s*\)/,
    testFilesOnly: true,
  },
  {
    rule: "empty test body",
    re: /\b(?:it|test)\s*\(\s*(['"`])[^'"`]*\1\s*,\s*(?:async\s*)?(?:\(\s*\)\s*=>|function\s*\(\s*\))\s*\{\s*\}\s*\)/,
    testFilesOnly: true,
  },
];

/**
 * Scans only the lines a change added, so a pre-existing skip is not blamed
 * on the slice. Deleting a test file outright is reported the same way.
 */
export function staticCheatScan(diff: string, deletedFiles: string[] = []): CheatHit[] {
  const hits: CheatHit[] = [];
  for (const [file, info] of parseDiff(diff)) {
    const testFile = isTestFile(file);
    for (const { line, text } of info.added) {
      for (const rule of CHEAT_RULES) {
        if (rule.testFilesOnly && !testFile) continue;
        if (rule.re.test(text)) hits.push({ file, line, rule: rule.rule, excerpt: truncate(text.trim(), 120) });
      }
    }
  }
  for (const file of deletedFiles) {
    if (isTestFile(file)) hits.push({ file, line: 0, rule: "deleted test file", excerpt: "(file removed)" });
  }
  return hits;
}

// ---------------------------------------------------------------- local gate

export interface GateResult {
  ok: boolean;
  stage: "paths" | "anti_cheat" | "commands" | "ok";
  violations: string[];
  cheats: CheatHit[];
  commands: CommandResult[];
  /** What a worker needs to repair the failure. */
  failure: string;
  /** Evidence shown to blind reviewers as Test Proof. */
  proof: string;
}

export interface GateOptions {
  worktree: string;
  baseSha: string;
  /** null skips the ownership check (reconciliation trees own everything). */
  ownedPaths: string[] | null;
  gates: GateCommands;
}

function renderCommand(result: CommandResult, max: number): string {
  const status = result.timedOut ? "TIMED OUT" : result.ok ? "PASS" : `FAIL (exit ${result.code})`;
  return `$ ${result.command}\n[${status} in ${(result.durationMs / 1000).toFixed(1)}s]\n${tail(result.output, max)}`;
}

/**
 * Path ownership, then the static scan, then compile/lint/tests. It stops at
 * the first failing stage; nothing here spends a model token.
 */
export async function runLocalGate(mission: Mission, opts: GateOptions): Promise<GateResult> {
  const { git, cfg } = mission;
  const result: GateResult = { ok: false, stage: "paths", violations: [], cheats: [], commands: [], failure: "", proof: "" };

  if (opts.ownedPaths) {
    const changed = git.changedFiles(opts.worktree, opts.baseSha);
    result.violations = ownedPathViolations(changed, opts.ownedPaths);
    if (result.violations.length > 0) {
      result.failure = `Path violation: these files are outside the slice's owned paths and must not be modified:\n${result.violations.map((f) => `- ${f}`).join("\n")}`;
      return result;
    }
  }

  result.stage = "anti_cheat";
  const diff = git.diffAgainst(opts.worktree, opts.baseSha);
  result.cheats = staticCheatScan(diff, git.deletedFiles(opts.worktree, opts.baseSha));
  if (result.cheats.length > 0) {
    result.failure = `Anti-cheat scan rejected the change. Tests may not be skipped, focused, emptied or deleted:\n${result.cheats
      .map((c) => `- ${c.file}${c.line ? `:${c.line}` : ""} ${c.rule}: ${c.excerpt}`)
      .join("\n")}`;
    return result;
  }

  result.stage = "commands";
  for (const key of ["typecheck", "build", "lint", "test"] as const) {
    const command = opts.gates[key];
    if (!command) continue;
    await mission.control.gate();
    const run = await runCommand(command, opts.worktree, cfg.models.timeouts.gate_command_ms);
    mission.control.check();
    result.commands.push(run);
    if (!run.ok) {
      result.failure = `Local gate failed at ${key}:\n${renderCommand(run, 6000)}`;
      result.proof = result.commands.map((c) => renderCommand(c, 1500)).join("\n\n");
      return result;
    }
  }

  result.ok = true;
  result.stage = "ok";
  result.proof =
    result.commands.length > 0
      ? result.commands.map((c) => renderCommand(c, 1500)).join("\n\n")
      : "No compile, lint or test command is configured for this repository; only the static anti-cheat scan ran.";
  return result;
}

// ---------------------------------------------------------------- review bundle

export interface ReviewBundle {
  file: string;
  diff: string;
  changedFiles: string[];
  sections: PromptSection[];
}

/**
 * The de-biased bundle: Contract + Raw Diff + Test Proof and nothing else.
 * No commit messages, no agent names, no worker summaries reach a reviewer.
 */
export function buildReviewBundle(
  mission: Mission,
  opts: { round: number; fromSha: string; toSha: string; proof: string }
): ReviewBundle {
  const { git, brief, state } = mission;
  const diff = git.diffRange(opts.fromSha, opts.toSha);
  const changedFiles = git.filesBetween(opts.fromSha, opts.toSha);
  const contract = [
    `Objective: ${brief.objective}`,
    brief.acceptance_criteria?.length ? `Acceptance criteria:\n${brief.acceptance_criteria.map((c) => `- ${c}`).join("\n")}` : "",
    brief.constraints?.length ? `Constraints:\n${brief.constraints.map((c) => `- ${c}`).join("\n")}` : "",
    state.frozen_contracts.length ? `Frozen contracts:\n${state.frozen_contracts.map((c) => `- ${c}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const dir = ensureDir(mission.artifactPath(join("review", `r${opts.round}`)));
  const file = join(dir, "bundle.md");
  atomicWriteFile(file, `# Contract\n\n${contract}\n\n# Test Proof\n\n${opts.proof}\n\n# Raw Diff\n\n\`\`\`diff\n${diff}\n\`\`\`\n`);

  return {
    file,
    diff,
    changedFiles,
    sections: [
      { title: "Contract", body: contract, priority: 1 },
      { title: "Test proof", body: opts.proof, priority: 4, keepTail: true, minBytes: 800 },
      {
        title: "Raw diff",
        priority: 5,
        minBytes: 4000,
        body: `Changed files: ${changedFiles.join(", ") || "(none)"}\nThe complete bundle is at ${file}; the changed tree is checked out in your working directory.\n\n${diff}`,
      },
    ],
  };
}

// ---------------------------------------------------------------- convergence lock

const BLOCKING: Severity[] = ["P0_CRITICAL", "P1_BLOCKING"];
const isBlocking = (f: Finding): boolean => BLOCKING.includes(f.severity);

/**
 * Layer 1. A P0/P1 finding must carry a concrete repro; one that does not is
 * demoted to advisory rather than trusted or thrown away. The verdict is then
 * recomputed, so zero blocking findings always reads APPROVED_WITH_NOTES.
 */
export function enforceReproThreshold(verdict: BlindVerdict, minChars: number): { verdict: BlindVerdict; demoted: number } {
  let demoted = 0;
  const findings = verdict.findings.map((finding) => {
    if (!isBlocking(finding)) return finding;
    const repro = (finding.repro_scenario ?? "").trim();
    if (repro.length >= minChars) return finding;
    demoted += 1;
    return { ...finding, severity: "P2_ADVISORY" as Severity };
  });
  const unresolved = (verdict.r1_resolutions ?? []).some((r) => r.status === "UNRESOLVED");
  const blocking = findings.some(isBlocking) || unresolved;
  return {
    demoted,
    verdict: {
      ...verdict,
      findings,
      verdict: blocking ? "CHANGES_REQUESTED" : findings.length > 0 ? "APPROVED_WITH_NOTES" : verdict.verdict === "APPROVED" ? "APPROVED" : "APPROVED_WITH_NOTES",
    },
  };
}

/**
 * Layer 2. In round 2 and later a reviewer may only rule on the locked Round 1
 * issues and report regressions on lines the fix patch touched. Everything
 * else is discarded before it can reopen the review.
 */
export function enforceDeltaScope(
  verdict: BlindVerdict,
  lockedIds: string[],
  delta: Map<string, DiffFile>,
  slack = 3
): { verdict: BlindVerdict; discarded: number } {
  const inPatch = (finding: Finding): boolean => {
    if (!finding.file) return false;
    const file = delta.get(finding.file.replace(/^\.\//, ""));
    if (!file) return false;
    if (finding.line === null || finding.line === undefined) return true;
    return file.hunks.some(([start, end]) => (finding.line as number) >= start - slack && (finding.line as number) <= end + slack);
  };
  const kept = verdict.findings.filter(inPatch);
  const resolutions = (verdict.r1_resolutions ?? []).filter((r) => lockedIds.includes(r.issue_id));
  return {
    discarded: verdict.findings.length - kept.length,
    verdict: { ...verdict, findings: kept, r1_resolutions: resolutions },
  };
}

function findingKey(finding: Finding): string {
  return `${finding.file ?? ""}:${finding.line ?? ""}:${finding.title.toLowerCase().replace(/\s+/g, " ").slice(0, 60)}`;
}

/** Gives every finding a stable id and its reviewer; duplicates across reviewers collapse. */
export function trackFindings(verdicts: BlindVerdict[], prefix: string): TrackedFinding[] {
  const seen = new Map<string, TrackedFinding>();
  for (const verdict of verdicts) {
    for (const finding of verdict.findings) {
      const key = findingKey(finding);
      const existing = seen.get(key);
      if (existing) {
        // Keep the more severe reading when two reviewers report the same thing,
        // credited to the reviewer who supplied the repro.
        if (BLOCKING.includes(finding.severity) && !BLOCKING.includes(existing.severity)) {
          Object.assign(existing, finding, { id: existing.id, reviewer: verdict.reviewer, status: "open" });
        }
        continue;
      }
      seen.set(key, { ...finding, id: `${prefix}-${seen.size + 1}`, reviewer: verdict.reviewer, status: isBlocking(finding) ? "open" : "noted" });
    }
  }
  return Array.from(seen.values());
}

export function toLockedIssue(finding: TrackedFinding, id: string): LockedIssue {
  return {
    id,
    severity: finding.severity === "P0_CRITICAL" ? "P0_CRITICAL" : "P1_BLOCKING",
    title: finding.title,
    file: finding.file ?? null,
    line: finding.line ?? null,
    repro_scenario: finding.repro_scenario ?? null,
    suggestion: finding.suggestion ?? null,
    reviewer: finding.reviewer,
    status: "open",
    locked_r1: true,
  };
}

/** Verdict from outside the engine (Carbon security audit, browser QA), reduced to schema fields. */
export function coerceExternalVerdict(raw: unknown, reviewer: string, model: string, role: string): BlindVerdict | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const list = Array.isArray(r.findings) ? r.findings : Array.isArray(r.issues) ? r.issues : [];
  const findings: Finding[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const f = item as Record<string, unknown>;
    const title = typeof f.title === "string" ? f.title : typeof f.description === "string" ? f.description : "";
    if (!title.trim()) continue;
    const severity = (["P0_CRITICAL", "P1_BLOCKING", "P2_ADVISORY", "P3_NIT"] as Severity[]).find((s) => s === f.severity) ?? "P2_ADVISORY";
    findings.push({
      severity,
      title,
      file: typeof f.file === "string" ? f.file : null,
      line: typeof f.line === "number" && Number.isInteger(f.line) ? f.line : null,
      repro_scenario: typeof f.repro_scenario === "string" ? f.repro_scenario : typeof f.repro === "string" ? f.repro : null,
      suggestion: typeof f.suggestion === "string" ? f.suggestion : null,
    });
  }
  return {
    reviewer,
    model,
    role,
    verdict: "APPROVED_WITH_NOTES",
    summary: typeof r.summary === "string" && r.summary.trim() ? r.summary : `${findings.length} finding(s) reported.`,
    findings: findings.slice(0, 40),
  };
}

// ---------------------------------------------------------------- blind review

const REVIEW_RULES = `You are a blind reviewer. You are given the contract, the raw diff and the test proof, and nothing about who wrote the change or why. Judge only what the code does. You may read the checked-out tree for context; do not modify anything.

Severity is strict:
- P0_CRITICAL or P1_BLOCKING only for a crash, data loss, a security flaw, or a violation of the contract or its acceptance criteria, and only with a concrete repro_scenario: the exact input, steps or command and the wrong result it produces. If you cannot write that repro, the finding is not P0/P1.
- P2_ADVISORY or P3_NIT for everything else: style, naming, optional refactors, speculative concerns, missing nice-to-haves. These never block.
- Do not ask for features, abstractions or hardening the contract does not require.
- verdict is CHANGES_REQUESTED only when you report at least one P0/P1; otherwise APPROVED_WITH_NOTES, or APPROVED with no findings.`;

const DELTA_RULES = `Round 2 is delta-only. Your scope is locked to exactly two things:
1. For each locked Round 1 issue below, decide whether the fix patch resolves it. Return one r1_resolutions entry per issue id, RESOLVED or UNRESOLVED, with evidence.
2. Regressions introduced on lines the fix patch touched. A regression is P0/P1 only with a concrete repro_scenario.
Findings about code the fix patch did not touch are out of scope and will be discarded. Do not raise new nitpicks.
verdict is CHANGES_REQUESTED only if an issue is UNRESOLVED or you report a P0/P1 regression.`;

export interface ReviewRoundResult {
  round: number;
  verdicts: BlindVerdict[];
  /** Blocking items that need the Master's judgment. Empty means the round approves. */
  blocking: LockedIssue[];
  notes: TrackedFinding[];
  status: "APPROVED" | "APPROVED_WITH_NOTES" | "NEEDS_JUDGE";
  demoted: number;
  discarded: number;
  screenshots: ScreenshotEntry[];
}

const REVIEWER_NAMES: Partial<Record<ModelAlias, string>> = { astra: "astra-reviewer", fable: "fable-reviewer" };

async function waitForUrl(url: string, timeoutMs: number, check: () => void): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    check();
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.status < 500) return true;
    } catch {
      // not listening yet
    }
    await sleep(500);
  }
  return false;
}

/** Serves the reconciled tree and asks AGY's browser subagent for live QA evidence. */
async function browserQa(mission: Mission, dag: DagPlan, cwd: string): Promise<{ verdict: BlindVerdict | null; screenshots: ScreenshotEntry[] }> {
  const plan = dag.browser_qa;
  if (!plan) return { verdict: null, screenshots: [] };
  let server: ChildProcess | null = null;
  try {
    if (plan.start_cmd) {
      server = spawn(plan.start_cmd, { cwd, shell: true, stdio: "ignore", detached: true });
      const up = await waitForUrl(plan.url, 90000, () => mission.control.check());
      if (!up) {
        mission.view.raise({ id: "browser-qa-server", kind: "warning", title: "Dev server did not come up for browser QA", detail: `${plan.start_cmd} never answered at ${plan.url}.` });
        return { verdict: null, screenshots: [] };
      }
    }
    mission.ensureMember("gemini-vision", "browser-qa", { board_model: "browser-subagent", provider: "antigravity" });
    mission.members.upsert("gemini-vision", { status: "working", activity: `Live QA on ${plan.url}` });
    const event = mission.mailbox.emit("NEED_BROWSER_QA", {
      url: plan.url,
      flows: plan.flows,
      completion_criteria: plan.completion_criteria ?? [],
      worktree: cwd,
      severity_rule: "Report P0_CRITICAL / P1_BLOCKING only with a concrete repro_scenario; everything else is P2_ADVISORY or P3_NIT.",
    });
    const post = mission.post("fable-master", `@gemini-liaison Live browser QA requested on ${plan.url} (event \`${event.event_id}\`).`);
    const reply = await mission.mailbox.awaitResponse(event.event_id, {
      timeoutMs: mission.cfg.models.timeouts.event_reply_ms.NEED_BROWSER_QA,
      check: () => mission.control.check(),
    });
    mission.members.upsert("gemini-vision", { status: "waiting", activity: reply ? "QA evidence delivered" : "No QA reply" });
    if (!reply) {
      mission.view.raise({ id: "browser-qa-timeout", kind: "warning", title: "Browser QA did not reply in time", detail: "Blind review continues without screenshot evidence." });
      return { verdict: null, screenshots: [] };
    }
    const shots: ScreenshotEntry[] = [];
    const rawShots = Array.isArray(reply.screenshots) ? reply.screenshots : [];
    rawShots.forEach((raw, i) => {
      const s = typeof raw === "string" ? { path: raw } : (raw as Record<string, unknown>);
      if (!s || typeof s !== "object") return;
      const path = typeof s.path === "string" ? s.path : undefined;
      const url = typeof s.url === "string" ? s.url : undefined;
      if (!path && !url) return;
      shots.push({
        id: `shot-${event.event_id}-${i + 1}`,
        path,
        url,
        caption: typeof s.caption === "string" ? s.caption : `Browser QA screenshot ${i + 1}`,
        route: typeof s.route === "string" ? s.route : undefined,
        ts: new Date().toISOString(),
        agent: "gemini-vision",
        seq: post.seq,
      });
    });
    return { verdict: coerceExternalVerdict(reply, "gemini-vision", "browser-subagent", "browser-qa"), screenshots: shots };
  } finally {
    if (server?.pid) {
      try {
        process.kill(-server.pid, "SIGTERM");
      } catch {
        server.kill("SIGTERM");
      }
    }
  }
}

async function securityAudit(mission: Mission, bundle: ReviewBundle, sensitive: string[]): Promise<BlindVerdict | null> {
  const hostModel = mission.brief.host_model || mission.members.get("gemini-liaison")?.model || "host-auditor";
  mission.ensureMember("gemini-redteam", "security-auditor", { board_model: hostModel, provider: "antigravity" });
  mission.members.upsert("gemini-redteam", { status: "working", activity: `Red-team audit of ${sensitive.length} sensitive file(s)` });
  const event = mission.mailbox.emit("NEED_SECURITY_AUDIT", {
    bundle_path: bundle.file,
    sensitive_files: sensitive,
    changed_files: bundle.changedFiles,
    objective: mission.brief.objective,
    severity_rule: "Report P0_CRITICAL / P1_BLOCKING only with a concrete repro_scenario; everything else is P2_ADVISORY or P3_NIT.",
    response_shape: { reviewer: "host-redteam", model: hostModel, verdict: "APPROVED_WITH_NOTES | CHANGES_REQUESTED", findings: [] },
  });
  mission.post("fable-master", `@gemini-liaison Security red-team audit requested for sensitive paths (event \`${event.event_id}\`).`);
  const reply = await mission.mailbox.awaitResponse(event.event_id, {
    timeoutMs: mission.cfg.models.timeouts.event_reply_ms.NEED_SECURITY_AUDIT,
    check: () => mission.control.check(),
  });
  mission.members.upsert("gemini-redteam", { status: "waiting", activity: reply ? "Audit delivered" : "No audit reply" });
  if (!reply) {
    mission.view.raise({ id: "security-audit-timeout", kind: "warning", title: "Security audit did not reply in time", detail: "Blind review continues with the model reviewers only." });
    return null;
  }
  return coerceExternalVerdict(reply, "gemini-redteam", hostModel, "security-auditor");
}

/**
 * One review pass. Round 1 is the holistic blind review over the whole
 * mission diff; later rounds are delta-only over the fix patch.
 */
export async function runBlindReview(
  mission: Mission,
  dag: DagPlan,
  opts: { round: number; fromSha: string; toSha: string; proof: string; cwd: string; locked: LockedIssue[] }
): Promise<ReviewRoundResult> {
  const { cfg } = mission;
  const review = cfg.models.review;
  const delta = opts.round > 1;
  const bundle = buildReviewBundle(mission, opts);
  const lockedIds = opts.locked.map((i) => i.id);

  const lockedSection: PromptSection[] = delta
    ? [
        {
          title: "Locked Round 1 issues",
          priority: 1,
          body: opts.locked
            .map((i) => `- ${i.id} [${i.severity}] ${i.title}${i.file ? ` (${i.file}${i.line ? `:${i.line}` : ""})` : ""}\n  Repro: ${i.repro_scenario ?? "(none)"}`)
            .join("\n"),
        },
      ]
    : [];
  const omit = ["reviewer", "model", "role", "round", "ts", "id", ...(delta ? [] : ["r1_resolutions"])];

  // Layers 1 and 2 are applied to every verdict exactly once, and counted per
  // reviewer so that a repaired (re-asked) verdict replaces its first tally.
  const deltaIndex = delta ? parseDiff(bundle.diff) : null;
  const tally = new Map<string, { demoted: number; discarded: number }>();
  const normalise = (key: string, verdict: BlindVerdict): BlindVerdict => {
    let current = verdict;
    let discarded = 0;
    if (deltaIndex) {
      const scoped = enforceDeltaScope(current, lockedIds, deltaIndex);
      discarded = scoped.discarded;
      current = scoped.verdict;
    }
    const thresholded = enforceReproThreshold(current, review.repro_min_chars);
    tally.set(key, { demoted: thresholded.demoted, discarded });
    return thresholded.verdict;
  };

  const viaModel = async (model: ModelAlias): Promise<BlindVerdict | null> => {
    const agent = REVIEWER_NAMES[model] ?? `${model}-reviewer`;
    mission.ensureMember(agent, "blind-reviewer", model);
    try {
      const verdict = await mission.ask<BlindVerdict>({
        agent,
        role: delta ? "delta_review" : "review",
        model,
        cwd: opts.cwd,
        schemaName: "blind_verdict",
        omit,
        sections: [
          { body: roleTag(delta ? "delta_review" : "review", { mission: mission.missionId, round: opts.round }) },
          { body: delta ? DELTA_RULES : REVIEW_RULES },
          ...lockedSection,
          ...bundle.sections,
        ],
        timeoutMs: cfg.models.timeouts.reviewer_ms,
        // Structured-output dialects cannot express the repro rule, so a model
        // may return P0/P1 without one. Normalise before canonical validation.
        postprocess: (raw) => (Array.isArray(raw.findings) ? normalise(agent, raw as unknown as BlindVerdict) : raw),
        validate: (value) => {
          if (!delta) return [];
          const answered = new Set((value.r1_resolutions ?? []).map((r) => r.issue_id));
          const missing = lockedIds.filter((id) => !answered.has(id));
          return missing.length ? [`r1_resolutions is missing a ruling for: ${missing.join(", ")}`] : [];
        },
      });
      return { ...verdict, reviewer: agent, model: cfg.models.models[model].board_model, role: "blind-reviewer", round: opts.round, ts: new Date().toISOString() };
    } catch (err) {
      if (err instanceof MissionAborted) throw err;
      mission.log(`Reviewer ${agent} failed: ${(err as Error).message}`);
      mission.view.raise({ id: `review-${agent}`, kind: "warning", title: `${agent} did not return a verdict`, detail: truncate((err as Error).message, 300), agent });
      return null;
    }
  };

  const sensitive = delta ? [] : bundle.changedFiles.filter((f) => matchesAny(f, review.sensitive_paths));
  const touchesUi = !delta && bundle.changedFiles.some((f) => matchesAny(f, review.frontend_paths));

  const [modelVerdicts, audit, qa] = await Promise.all([
    Promise.all(cfg.models.routing.blind_review.map(viaModel)),
    sensitive.length > 0 ? securityAudit(mission, bundle, sensitive) : Promise.resolve(null),
    touchesUi ? browserQa(mission, dag, opts.cwd) : Promise.resolve({ verdict: null, screenshots: [] as ScreenshotEntry[] }),
  ]);

  const fromModels = modelVerdicts.filter((v): v is BlindVerdict => v !== null);
  if (fromModels.length === 0) {
    throw new Error("No blind reviewer returned a verdict.");
  }
  const external = [audit, qa.verdict].filter((v): v is BlindVerdict => v !== null);
  const verdicts = [...fromModels, ...external.map((v) => normalise(v.reviewer ?? "external", v))];
  let demoted = 0;
  let discarded = 0;
  for (const count of tally.values()) {
    demoted += count.demoted;
    discarded += count.discarded;
  }

  const tracked = trackFindings(verdicts, `R${opts.round}`);
  const fresh = tracked.filter(isBlocking);
  const notes = tracked.filter((f) => !isBlocking(f));

  let blocking: LockedIssue[];
  if (!delta) {
    blocking = fresh.map((f, i) => toLockedIssue(f, `R1-${i + 1}`));
  } else {
    // An issue stays open if any reviewer still reproduces it.
    const unresolved = new Set<string>();
    for (const verdict of verdicts) {
      for (const r of verdict.r1_resolutions ?? []) if (r.status === "UNRESOLVED") unresolved.add(r.issue_id);
    }
    blocking = [
      ...opts.locked.filter((i) => unresolved.has(i.id)),
      ...fresh.map((f, i) => toLockedIssue(f, `R${opts.round}-${i + 1}`)),
    ];
  }

  const status = blocking.length > 0 ? "NEEDS_JUDGE" : notes.length > 0 || verdicts.some((v) => v.verdict !== "APPROVED") ? "APPROVED_WITH_NOTES" : "APPROVED";
  const dir = ensureDir(mission.artifactPath(join("review", `r${opts.round}`)));
  verdicts.forEach((v) => mission.cfg.schemas.assert("blind_verdict", v));
  for (const verdict of verdicts) {
    atomicWriteFile(join(dir, `verdict_${verdict.reviewer}.json`), JSON.stringify(verdict, null, 2) + "\n");
  }
  return { round: opts.round, verdicts, blocking, notes, status, demoted, discarded, screenshots: qa.screenshots };
}

/** Projects review state into view.json's `reviews` block. */
export function projectReviews(
  mission: Mission,
  round: ReviewRoundResult,
  locked: LockedIssue[],
  status: string,
  overruleReason?: string | null
): void {
  const maxRounds = mission.cfg.models.review.max_repair_rounds;
  const block: ViewReviews = {
    round: Math.max(1, Math.min(round.round, Math.max(1, maxRounds))),
    max_rounds: Math.max(1, maxRounds),
    status,
    delta_lock_active: round.round > 1,
    locked_r1_issues: locked.map((i) => ({ ...i, locked_r1: true })),
    findings: round.notes,
    verdicts: round.verdicts.map((v) => ({
      reviewer: v.reviewer ?? "reviewer",
      model: v.model ?? "",
      role: v.role,
      verdict: v.verdict,
      summary: v.summary,
      p0_p1_count: v.findings.filter(isBlocking).length + (v.r1_resolutions ?? []).filter((r) => r.status === "UNRESOLVED").length,
      p2_p3_count: v.findings.filter((f) => !isBlocking(f)).length,
      ts: v.ts,
    })),
  };
  if (overruleReason) block.overrule_reason = overruleReason;
  mission.view.mutate((view) => {
    view.reviews = block;
    if (round.screenshots.length > 0) {
      const known = new Set(view.screenshots.map((s) => s.id));
      view.screenshots.push(...round.screenshots.filter((s) => !known.has(s.id)));
    }
  });
}

// ---------------------------------------------------------------- master judge

/**
 * Layers 3 and 4. The breaker is checked before any model is called: once the
 * repair budget is spent the answer is USER_ESCALATION, with no judgment call.
 */
export async function runMasterJudge(
  mission: Mission,
  opts: { blocking: LockedIssue[]; round: number; repairsUsed: number; cwd: string }
): Promise<MasterJudgment> {
  const { cfg } = mission;
  const max = cfg.models.review.max_repair_rounds;
  if (opts.repairsUsed >= max) {
    return {
      decision: "USER_ESCALATION",
      summary: `Circuit breaker: ${opts.blocking.length} P0/P1 issue(s) remain after ${opts.repairsUsed} repair round(s).`,
      rulings: opts.blocking.map((i) => ({ issue_id: i.id, ruling: "VALID", reason: "Unresolved when the repair budget ran out." })),
      escalation_reason: `The 2-round repair cap was reached with ${opts.blocking.length} blocking issue(s) still unresolved: ${opts.blocking.map((i) => i.title).join("; ")}`,
    };
  }

  const ids = opts.blocking.map((i) => i.id);
  const judgment = await mission.ask<MasterJudgment>({
    agent: "fable-master",
    role: "judge",
    model: cfg.models.routing.judge,
    cwd: opts.cwd,
    schemaName: "master_judgment",
    sections: [
      { body: roleTag("judge", { mission: mission.missionId, round: opts.round }) },
      {
        body: `You are the Master judging blind-review findings. Rule on every issue below.
- VALID: a real crash, security flaw or contract violation within this mission's scope. It will be fixed.
- OVERRULED: out of scope, over-engineering, or a demand the contract does not make, even if the reviewer is technically right. Give the reason.
Then set decision: DELTA_FIX if any issue is VALID; OVERRULE_AND_APPROVE if every issue is OVERRULED (overrule_reason is recorded in the final report); USER_ESCALATION only if the contract itself is ambiguous and a human must decide (explain in escalation_reason).
fix_directives are minimal, issue-scoped repair instructions: fix exactly the VALID issues and nothing else.`,
      },
      ...mission.briefSections(),
      {
        title: "Blocking findings",
        priority: 1,
        body: opts.blocking
          .map((i) => `- ${i.id} [${i.severity}] ${i.title}${i.file ? ` (${i.file}${i.line ? `:${i.line}` : ""})` : ""}\n  Repro: ${i.repro_scenario ?? "(none)"}\n  Suggested fix: ${i.suggestion ?? "(none)"}`)
          .join("\n"),
      },
    ],
    timeoutMs: cfg.models.timeouts.judge_ms,
    validate: (value) => {
      const ruled = new Set(value.rulings.map((r) => r.issue_id));
      const missing = ids.filter((id) => !ruled.has(id));
      return missing.length ? [`rulings is missing: ${missing.join(", ")}`] : [];
    },
  });

  // The decision follows from the rulings; a model cannot approve around a VALID issue.
  const valid = judgment.rulings.filter((r) => ids.includes(r.issue_id) && r.ruling === "VALID");
  if (judgment.decision !== "USER_ESCALATION") {
    judgment.decision = valid.length > 0 ? "DELTA_FIX" : "OVERRULE_AND_APPROVE";
  }
  const overruled = judgment.rulings.filter((r) => r.ruling === "OVERRULED");
  // The reason goes into the final report, so it is never left to chance.
  if (overruled.length > 0 && (judgment.overrule_reason ?? "").trim().length < 12) {
    judgment.overrule_reason = `Overruled as out of scope. ${overruled.map((r) => `${r.issue_id}: ${r.reason}`).join(" | ")}`;
  }
  return cfg.schemas.assert<MasterJudgment>("master_judgment", judgment);
}

// ---------------------------------------------------------------- harness ratchet

/**
 * A ratchet exists only when blind review caught a real P0/P1 and the swarm
 * fixed it: the rule is the lesson that would have prevented it.
 */
export async function extractRatchet(mission: Mission, fixed: LockedIssue[], cwd: string): Promise<RatchetRule | null> {
  if (fixed.length === 0) return null;
  const { cfg } = mission;
  const target = ["AGENTS.md", "CLAUDE.md"].find((f) => existsSync(join(mission.workspace, f))) ?? "AGENTS.md";
  const raw = await mission.ask<RatchetRule>({
    agent: "fable-master",
    role: "ratchet",
    model: cfg.models.routing.ratchet,
    cwd,
    schemaName: "ratchet_rule",
    omit: ["id", "target_file"],
    sections: [
      { body: roleTag("ratchet", { mission: mission.missionId }) },
      {
        body: `Blind review caught the bug(s) below and they were fixed. Write one Harness Ratchet rule that would have prevented this class of bug: an imperative instruction to future coding agents working in this repository. The rule is at most 3 lines and under 480 characters, specific to this codebase, and checkable. Do not restate the bug; state the practice.`,
      },
      {
        title: "Fixed P0/P1 issues",
        body: fixed.map((i) => `- ${i.id} [${i.severity}] ${i.title}${i.file ? ` (${i.file})` : ""}\n  Repro: ${i.repro_scenario ?? "(none)"}`).join("\n"),
      },
    ],
    timeoutMs: cfg.models.timeouts.judge_ms,
    postprocess: (value) => ({ ...value, target_file: target }),
  });
  const rule: RatchetRule = {
    id: `ratchet-${mission.missionId}`,
    title: raw.title,
    rule: raw.rule.trim(),
    rationale: raw.rationale ?? null,
    target_file: target,
    source_issue: raw.source_issue ?? fixed.map((i) => i.id).join(", "),
  };
  return cfg.schemas.assert<RatchetRule>("ratchet_rule", rule);
}
