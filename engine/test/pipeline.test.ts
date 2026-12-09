import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ContextBudget } from "../src/beads_state";
import { loadConfig } from "../src/config";
import type { ModelAlias } from "../src/types";
import { TEST_CMD, git, makeRepo, mockCalls, mockSetup, readJsonFile, readLines, runCli, tempDir, waitFor, type CliResult, type MockSetup } from "./helpers";

/**
 * Mock-pipeline integration tests. They drive the real `engine/bin/triad-engine`
 * the way agy-server does (piped stdio, one JSON document per call) against
 * scripted `claude` / `codex` executables and a throwaway Git repository.
 */

const cfg = loadConfig();
const budget = new ContextBudget(cfg);

// ------------------------------------------------------------------ fixtures

const SUB_JS = "exports.sub = (a, b) => a - b;\n";
const SUB_TEST = 'const assert = require("node:assert");\nconst { sub } = require("../src/sub.js");\nassert.strictEqual(sub(5, 3), 2);\n';
const SUB_FIXED = "exports.sub = (a, b) => {\n  if (typeof a !== \"number\" || typeof b !== \"number\") throw new TypeError(\"sub needs two numbers\");\n  return a - b;\n};\n";
const GATES = { setup: null, typecheck: null, build: null, lint: null, test: TEST_CMD };

const subSlice = {
  id: "sub",
  title: "Subtract helper",
  squad: "medium",
  mode: "standard",
  depends_on: [],
  owned_paths: ["src/sub.js", "test/sub.test.js"],
  integration_paths: null,
  spec: "Add sub(a, b) returning a - b, with a test.",
  acceptance_criteria: ["sub(5, 3) === 2"],
  repro_cmd: null,
  benchmark_cmd: null,
  raster_assets: null,
};

const dagOneSlice = { structured: { summary: "One slice adds the helper.", gates: GATES, wave0: { contracts: [], files: [] }, slices: [subSlice], browser_qa: null } };
const subWorker = { text: "Added sub() and its test.", edits: [{ path: "src/sub.js", content: SUB_JS }, { path: "test/sub.test.js", content: SUB_TEST }] };

const ARITY_P1 = {
  severity: "P1_BLOCKING",
  title: "sub() silently accepts a missing argument",
  file: "src/sub.js",
  line: 1,
  repro_scenario: "Call sub(5) with one argument: it returns NaN instead of throwing a TypeError.",
  suggestion: "Validate that both arguments are numbers.",
};
const reviewBlocks = { structured: { verdict: "CHANGES_REQUESTED", summary: "One contract violation.", findings: [ARITY_P1] } };
const reviewClean = { structured: { verdict: "APPROVED_WITH_NOTES", summary: "Looks right.", findings: [{ severity: "P3_NIT", title: "Consider a JSDoc comment", file: "src/sub.js", line: 1, repro_scenario: null, suggestion: null }] } };
const judgeFix = {
  structured: {
    decision: "DELTA_FIX",
    summary: "The arity finding is inside the contract.",
    rulings: [{ issue_id: "R1-1", ruling: "VALID", reason: "The acceptance criteria require numeric arguments." }],
    overrule_reason: null,
    fix_directives: ["Throw a TypeError when either argument is not a number."],
    escalation_reason: null,
  },
};
const resolved = { structured: { verdict: "APPROVED", summary: "The fix resolves the locked issue.", findings: [], r1_resolutions: [{ issue_id: "R1-1", status: "RESOLVED", evidence: "sub(5) now throws." }] } };
const unresolved = { structured: { verdict: "CHANGES_REQUESTED", summary: "Still reproducible.", findings: [], r1_resolutions: [{ issue_id: "R1-1", status: "UNRESOLVED", evidence: "sub('5', 3) still returns 2." }] } };

// ------------------------------------------------------------------ harness

interface Brief {
  title: string;
  objective: string;
  tier?: string;
  acceptance_criteria?: string[];
  gates?: Record<string, string | null>;
}

interface Run {
  repo: string;
  runDir: string;
  missionId: string;
  setup: MockSetup;
  baseSha: string;
  start: CliResult;
}

const cli = (run: Pick<Run, "setup">, ...args: string[]): Promise<CliResult> => runCli(args, run.setup.env);
const supervisor = (runDir: string): any => readJsonFile(join(runDir, "supervisor.json"));
const state = (runDir: string): any => readJsonFile(join(runDir, "beads", "mission_state.json"));
const board = (runDir: string): any[] => readLines(join(runDir, "board.jsonl")).map((l) => JSON.parse(l));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function diagnose(runDir: string): string {
  const logs = join(runDir, "logs");
  const out: string[] = [`state: ${JSON.stringify(state(runDir))}`, `supervisor: ${JSON.stringify(supervisor(runDir))}`];
  if (existsSync(logs)) {
    for (const name of readdirSync(logs).filter((f) => f.endsWith(".log"))) {
      out.push(`--- ${name}\n${readFileSync(join(logs, name), "utf8").split("\n").slice(-40).join("\n")}`);
    }
  }
  return out.join("\n");
}

/** The run files agy-server's `triad_start_mission` writes before it calls `start`. */
function agyBootstrap(repo: string, missionId: string, brief: Brief): { runDir: string; briefFile: string } {
  const runDir = join(repo, ".triad", "runs", missionId);
  for (const dir of ["beads", "events/outbox", "events/inbox"]) mkdirSync(join(runDir, dir), { recursive: true });
  const now = new Date().toISOString();
  const tier = brief.tier ?? "M";
  const phase = { index: 1, total: tier === "S" ? 2 : 4, label: "Tri-Model Parallel RFC Arena" };
  const briefFile = join(runDir, "brief.json");
  writeFileSync(briefFile, JSON.stringify({ mission_id: missionId, workspace: repo, ...brief, tier, context_pack_path: null, conversation_id: null, created_at: now }));
  const member = (role: string, model: string, provider: string, activity: string) => ({ role, model, provider, status: "working", activity, steps: 1, last_read_seq: 1, updated_at: now });
  writeFileSync(
    join(runDir, "members.json"),
    JSON.stringify({
      title: brief.title,
      tier,
      phase,
      members: {
        "gemini-liaison": member("liaison", "gemini-4-carbon", "gemini-5x", "Context pack delivered · watching event mailbox"),
        "fable-master": member("coordinator", "claude-fable", "claude-20x", "Booting stateless Ralph Loop supervisor"),
      },
    })
  );
  writeFileSync(
    join(runDir, "board.jsonl"),
    JSON.stringify({ seq: 1, ts: now, agent: "gemini-liaison", role: "liaison", model: "gemini-4-carbon", text: `@fable-master Dispatched **${brief.title}** (\`Tier ${tier}\`).`, mentions: ["fable-master"], refs: [], channel: "main" }) + "\n"
  );
  writeFileSync(
    join(runDir, "view.json"),
    JSON.stringify({ version: 1, as_of_seq: 1, headline: brief.title, summary: brief.objective, tier, phase, attention: [], workstreams: [], screenshots: [], proposals: null, reviews: null, ratchet: null })
  );
  writeFileSync(
    join(runDir, "beads", "mission_state.json"),
    JSON.stringify({ objective: brief.objective, frozen_contracts: [], completed_slices: [], active_failures: [], review_round: 0, locked_r1_issues: [], next_decision_required: "triage_and_dispatch" })
  );
  return { runDir, briefFile };
}

async function startMission(missionId: string, brief: Brief, roles: Record<string, unknown>, opts: { agy?: boolean; modelsPatch?: Record<string, unknown> } = {}): Promise<Run> {
  const repo = makeRepo();
  const baseSha = git(repo, "rev-parse", "HEAD");
  const setup = mockSetup(roles, opts.modelsPatch);
  let runDir: string;
  let briefFile: string;
  if (opts.agy) {
    ({ runDir, briefFile } = agyBootstrap(repo, missionId, brief));
  } else {
    // A bare mission file outside the run directory: the engine builds the bus itself.
    runDir = join(repo, ".triad", "runs", missionId);
    briefFile = join(tempDir(), "brief.json");
    writeFileSync(briefFile, JSON.stringify(brief));
  }
  const started = Date.now();
  const start = await runCli(["start", "--workspace", repo, "--mission-file", briefFile, "--run-dir", runDir], setup.env);
  assert.equal(start.code, 0, `start failed: ${start.stdout}\n${start.stderr}`);
  assert.ok(Date.now() - started < 20000, "start must return while the supervisor keeps running");
  return { repo, runDir, missionId, setup, baseSha, start };
}

/** Waits for the supervisor process to end, whatever the reason. */
async function supervisorExit(run: Run, timeoutMs = 60000): Promise<any> {
  const record = await waitFor(() => (supervisor(run.runDir)?.state === "exited" ? supervisor(run.runDir) : null), timeoutMs, "the supervisor to exit", () => diagnose(run.runDir));
  await waitFor(() => !isAlive(record.pid), 8000, `supervisor ${record.pid} to be gone`);
  return record;
}

async function completed(run: Run, timeoutMs = 60000): Promise<Record<string, any>> {
  await waitFor(() => existsSync(join(run.runDir, "report.json")), timeoutMs, "report.json", () => diagnose(run.runDir));
  await supervisorExit(run, 15000);
  const res = await cli(run, "report", "--run-dir", run.runDir, "--json");
  assert.equal(res.code, 0, res.stderr);
  return res.json as Record<string, any>;
}

/** Stands in for AGY's outbox watcher: answers events of the given types through `reply-event`. */
function autoReply(run: Run, handlers: Record<string, (payload: any) => unknown>): { stop: () => void; answered: string[]; results: CliResult[] } {
  const answered: string[] = [];
  const results: CliResult[] = [];
  const seen = new Set<string>();
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const outbox = join(run.runDir, "events", "outbox");
      for (const name of existsSync(outbox) ? readdirSync(outbox).sort() : []) {
        if (!name.endsWith(".req.json") || seen.has(name)) continue;
        const req = readJsonFile(join(outbox, name));
        if (!req || !handlers[req.type]) continue;
        seen.add(name);
        // agy-server writes the envelope into the inbox, then hands that path to the engine.
        const inbox = join(run.runDir, "events", "inbox", `${req.event_id}.res.json`);
        writeFileSync(inbox, JSON.stringify({ event_id: req.event_id, submitted_at: new Date().toISOString(), result: handlers[req.type](req.payload) }));
        results.push(await cli(run, "reply-event", "--run-dir", run.runDir, "--event-id", req.event_id, "--file", inbox));
        answered.push(req.type);
      }
    } finally {
      busy = false;
    }
  }, 60);
  return { stop: () => clearInterval(timer), answered, results };
}

function assertCleanCalls(run: Run): ReturnType<typeof mockCalls> {
  const calls = mockCalls(run.setup);
  for (const call of calls) {
    assert.deepEqual(call.leaked, [], `${call.role}: an API key reached the ${call.runtime} process`);
    assert.ok(!call.argv.includes("--bare"), `${call.role}: claude was launched with --bare`);
    const alias = (Object.keys(cfg.models.models) as ModelAlias[]).find((a) => cfg.models.models[a].slug === call.model) as ModelAlias;
    assert.ok(alias, `unknown model ${call.model}`);
    assert.ok(call.prompt_bytes <= budget.maxPromptBytes(alias), `${call.role}: prompt is ${call.prompt_bytes} bytes, over the 15% budget for ${alias}`);
    assert.match(call.prompt, /^\[triad role=/, "every prompt starts with its role tag");
  }
  return calls;
}

function assertUntouchedCheckout(run: Run): void {
  assert.equal(git(run.repo, "rev-parse", "HEAD"), run.baseSha, "the user's branch moved");
  assert.equal(git(run.repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  assert.equal(git(run.repo, "status", "--porcelain"), "", "the user's working tree is dirty");
}

function assertBusShape(run: Run): void {
  const messages = board(run.runDir);
  assert.deepEqual(messages.map((m) => m.seq), messages.map((_, i) => i + 1), "board sequence numbers must be contiguous");
  for (const m of messages) {
    for (const key of ["seq", "ts", "agent", "text", "mentions", "refs", "channel"]) assert.ok(key in m, `board message ${m.seq} lacks ${key}`);
  }
  const viewRaw = readFileSync(join(run.runDir, "view.json"), "utf8");
  assert.ok(Buffer.byteLength(viewRaw) <= 65536, "view.json exceeds 64KB");
  const view = JSON.parse(viewRaw);
  assert.equal(view.as_of_seq <= messages.length, true);
  const members = readJsonFile(join(run.runDir, "members.json"));
  for (const [name, m] of Object.entries<any>(members.members)) {
    for (const key of ["role", "model", "provider", "status", "activity", "steps", "last_read_seq", "updated_at"]) assert.ok(key in m, `member ${name} lacks ${key}`);
  }
  const card = state(run.runDir);
  for (const key of ["objective", "frozen_contracts", "completed_slices", "active_failures", "review_round", "locked_r1_issues", "next_decision_required"]) {
    assert.ok(key in card, `mission_state.json lacks ${key}`);
  }
  assert.deepEqual(cfg.schemas.issues("bead_handoff", card), []);
  const handoffs = readdirSync(join(run.runDir, "beads")).filter((f) => f.startsWith("handoff_")).sort();
  assert.deepEqual(handoffs.map((f) => Number(f.slice(8, 11))), handoffs.map((_, i) => i + 1), "handoff cards are numbered without gaps");
}

// ------------------------------------------------------------------ doctor

test("doctor --json: subscription sessions, key isolation, Git and model reachability", async () => {
  const setup = mockSetup({});
  const ok = await runCli(["doctor", "--json"], setup.env);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  const report = ok.json as Record<string, any>;
  assert.equal(report.ok, true);
  assert.equal(report.git.found && report.git.worktrees_supported, true);
  assert.match(report.git.version, /^\d+\.\d+/);
  assert.deepEqual([report.runtimes.claude.logged_in, report.runtimes.claude.subscription, report.runtimes.claude.auth_method], [true, true, "claude.ai"]);
  assert.deepEqual([report.runtimes.codex.logged_in, report.runtimes.codex.subscription, report.runtimes.codex.auth_method], [true, true, "chatgpt"]);
  // The host exports API keys; the children must not see them.
  assert.deepEqual(report.auth_isolation.present_in_host_env.sort(), ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]);
  assert.equal(report.auth_isolation.child_env_clean, true);
  assert.equal(report.auth_isolation.bare_flag_blocked, true);
  // The same keys agy-server's preflight reports (its own test reads them through triad_doctor).
  assert.deepEqual(
    [report.auth_isolation.anthropic_api_key_stripped, report.auth_isolation.openai_api_key_stripped, report.auth_isolation.host_had_anthropic_key, report.auth_isolation.host_had_openai_key],
    [true, true, true, true]
  );
  assert.deepEqual(report.models.map((m: any) => [m.alias, m.reachable]).sort(), [["astra", true], ["fable", true], ["opus", true], ["sonnet", true]]);
  assert.ok(report.checks.every((c: any) => c.ok || c.severity === "warning"));
  const probes = mockCalls(setup).filter((c) => c.role === "probe");
  assert.equal(probes.length, 4);
  assert.ok(probes.every((c) => c.leaked.length === 0 && c.readonly && !c.argv.includes("--bare")));

  const text = await runCli(["doctor", "--no-probe"], setup.env);
  assert.equal(text.code, 0);
  assert.equal(text.json, null, "without --json the output is for people");
  assert.match(text.stdout, /claude/i);
});

test("doctor --json: an API-key login, a logged-out CLI or a missing binary fails the check", async () => {
  const setup = mockSetup({});
  const apiKey = await runCli(["doctor", "--json", "--no-probe"], { ...setup.env, TRIAD_MOCK_CLAUDE_AUTH: "apiKey" });
  assert.equal(apiKey.code, 1);
  assert.equal(apiKey.json?.ok, false);
  assert.equal(apiKey.json?.runtimes.claude.subscription, false);
  assert.ok(apiKey.json?.checks.some((c: any) => !c.ok && c.severity === "error" && /claude/i.test(c.id)));

  // With probing on, a CLI that is not on a subscription session is never sent a model call.
  const keyed = await runCli(["doctor", "--json"], { ...setup.env, TRIAD_MOCK_CODEX_AUTH: "apikey" });
  assert.equal(keyed.code, 1);
  assert.equal(keyed.json?.models.find((m: any) => m.alias === "astra").reachable, null);
  assert.deepEqual(mockCalls(setup).filter((c) => c.role === "probe").map((c) => c.runtime), ["claude", "claude", "claude"]);

  const loggedOut = await runCli(["doctor", "--json", "--no-probe"], { ...setup.env, TRIAD_MOCK_CODEX_AUTH: "none" });
  assert.equal(loggedOut.code, 1);
  assert.equal(loggedOut.json?.runtimes.codex.logged_in, false);

  const codexKey = await runCli(["doctor", "--json", "--no-probe"], { ...setup.env, TRIAD_MOCK_CODEX_AUTH: "apikey" });
  assert.equal(codexKey.code, 1);
  assert.deepEqual([codexKey.json?.runtimes.codex.logged_in, codexKey.json?.runtimes.codex.subscription], [true, false]);

  const missing = await runCli(["doctor", "--json", "--no-probe"], { ...setup.env, TRIAD_CODEX_BIN: join(setup.dir, "no-such-codex") });
  assert.equal(missing.code, 1);
  assert.equal(missing.json?.runtimes.codex.found, false);
  assert.equal(missing.json?.models.find((m: any) => m.alias === "astra").reachable, null);
});

// ------------------------------------------------------------------ CLI contract

test("CLI contract: usage errors and bad inputs produce one JSON error document", async () => {
  const setup = mockSetup({});
  const repo = makeRepo();
  const brief = join(tempDir(), "brief.json");
  writeFileSync(brief, JSON.stringify({ title: "T", objective: "O" }));
  const expectError = async (args: string[], code: number, pattern: RegExp): Promise<void> => {
    const res = await runCli(args, setup.env);
    assert.equal(res.code, code, `${args.join(" ")}: ${res.stdout}`);
    assert.equal(res.json?.ok, false);
    assert.match(res.json?.error, pattern);
  };
  await expectError(["start", "--workspace", repo], 2, /--mission-file is required/);
  await expectError(["start", "--workspace", repo, "--mission-file", join(repo, "nope.json"), "--run-dir", join(repo, ".triad/runs/x")], 1, /missing or is not valid JSON/);
  writeFileSync(join(repo, "bad.json"), JSON.stringify({ title: "no objective" }));
  await expectError(["start", "--workspace", repo, "--mission-file", join(repo, "bad.json"), "--run-dir", join(repo, ".triad/runs/x")], 1, /objective/);
  await expectError(["start", "--workspace", tempDir(), "--mission-file", brief, "--run-dir", join(tempDir(), "run")], 1, /not a Git repository|git/i);
  await expectError(["report", "--run-dir", join(repo, ".triad/runs/none"), "--json"], 1, /No mission found/);
  await expectError(["reply-event", "--run-dir", join(repo, ".triad/runs/none"), "--event-id", "0001-x", "--file", brief], 1, /No mission found/);
  await expectError(["intervene", "--run-dir", repo], 2, /--action is required/);
  await expectError(["frobnicate"], 2, /Unknown command/);
  assert.ok(!existsSync(join(repo, ".triad", "runs", "x", "supervisor.json")), "a rejected start must not leave a supervisor behind");

  // agy-server may submit a result for an id the engine never asked about, on a
  // mission that was bootstrapped but never started: file it, flag it, start nothing.
  const { runDir } = agyBootstrap(repo, "never-started", { title: "T", objective: "O", tier: "L" });
  const inbox = join(runDir, "events", "inbox", "ev-prop-1.res.json");
  writeFileSync(inbox, JSON.stringify({ event_id: "ev-prop-1", submitted_at: new Date().toISOString(), result: { summary: "Clean RFC" } }));
  const stray = await runCli(["reply-event", "--run-dir", runDir, "--event-id", "ev-prop-1", "--file", inbox], setup.env);
  assert.equal(stray.code, 0, stray.stdout);
  assert.deepEqual([stray.json?.ok, stray.json?.matched_request, stray.json?.type, stray.json?.supervisor.respawned], [true, false, null, false]);
  assert.match(stray.json?.warning, /nothing is waiting/);
  const resume = await runCli(["intervene", "--run-dir", runDir, "--action", "resume"], setup.env);
  assert.deepEqual([resume.code, resume.json?.supervisor.respawned], [0, false]);
  assert.ok(!existsSync(join(runDir, "supervisor.json")), "only `start` launches a mission");
  const traversal = await runCli(["reply-event", "--run-dir", runDir, "--event-id", "../../../x", "--file", inbox], setup.env);
  assert.equal(traversal.code, 1);
  assert.match(traversal.json?.error, /Invalid event id/);
});

// ------------------------------------------------------------------ Tier S

test("Tier S: doctor -> start -> report fast-tracks one slice through the local gate only", async () => {
  const roles = { worker: { text: "Fixed the typo.", edits: [{ path: "README.md", content: "# Fixture\n\nHello, world.\n" }] } };
  const run = await startMission("s-typo", { title: "Fix typo in README", objective: "Create README.md with a correct greeting.", tier: "S", gates: { test: TEST_CMD } }, roles);

  const doctor = await cli(run, "doctor", "--json", "--no-probe");
  assert.equal(doctor.json?.ok, true);

  // Section 4.3: exactly {"mission_id","pid","run_dir"}, returned at once.
  assert.deepEqual(Object.keys(run.start.json as object).sort(), ["mission_id", "pid", "run_dir"]);
  assert.equal(run.start.json?.mission_id, "s-typo");
  assert.equal(run.start.json?.run_dir, run.runDir);
  assert.equal(typeof run.start.json?.pid, "number");
  assert.equal(run.start.stdout.trim().split("\n").length, 1, "stdout is one JSON line");

  const started = Date.now();
  const report = await completed(run);
  assert.ok(Date.now() - started < 90000, "the fast track has a 90s budget");
  assert.equal(report.ok, true);
  assert.equal(report.status, "completed");
  assert.equal(report.final, true);
  assert.equal(report.tier, "S");
  assert.equal(report.outcome, "LOCAL_GATE_PASSED");
  assert.deepEqual(report.changed_files, ["README.md"]);
  assert.deepEqual(report.completed_slices, ["fast-1"]);
  assert.equal(report.integration_branch, "triad/s-typo");
  assert.equal(report.merge_hint, "git merge --ff-only triad/s-typo");
  assert.equal(report.review.passes, 0, "Tier S skips blind review");
  assert.equal(report.blind_reviews, null);
  assert.equal(report.proposals_synthesis, null, "Tier S skips the RFC arena");
  assert.deepEqual(report.pending_events, []);
  assert.deepEqual(report.phase, { index: 2, total: 2, label: "Local Gate & Report" });
  assert.equal(report.stats.agent_invocations, 1);
  assert.ok(report.stats.peak_context_utilization > 0 && report.stats.peak_context_utilization <= 0.15);
  assert.deepEqual(readJsonFile(join(run.runDir, "report.json")).changed_files, report.changed_files);

  const calls = assertCleanCalls(run);
  assert.deepEqual(calls.map((c) => [c.role, c.model, c.readonly]), [["worker", "sonnet", false]]);
  assertBusShape(run);
  const outbox = readdirSync(join(run.runDir, "events", "outbox"));
  assert.deepEqual(outbox, ["0001-mission-complete.req.json"]);
  assert.equal(readJsonFile(join(run.runDir, "control.json")).status, "completed");
  assert.equal(state(run.runDir).next_decision_required, "done");

  // The work is on the mission branch; the user's checkout is exactly as it was.
  assertUntouchedCheckout(run);
  assert.ok(!existsSync(join(run.repo, "README.md")));
  git(run.repo, "merge", "--ff-only", "triad/s-typo");
  assert.equal(readFileSync(join(run.repo, "README.md"), "utf8"), "# Fixture\n\nHello, world.\n");
  assert.equal(git(run.repo, "log", "-1", "--format=%an"), "Triad Swarm");

  // A finished mission cannot be started or steered again.
  const again = await cli(run, "start", "--workspace", run.repo, "--mission-file", join(run.runDir, "brief.json"), "--run-dir", run.runDir);
  assert.equal(again.code, 1);
  assert.match(again.json?.error, /already finished/);
  const late = await cli(run, "intervene", "--run-dir", run.runDir, "--action", "pause");
  assert.equal(late.code, 1);
});

// ------------------------------------------------------------------ Tier L

test("Tier L: RFC arena, Wave 0, squads, blind review, delta fix, delta review, ratchet", async () => {
  const proposal = (who: string) => ({
    structured: {
      summary: `${who}: two small modules behind one index.`,
      architecture: "Plain CommonJS modules, no new dependencies.",
      key_decisions: ["One file per helper", "Shared contract comment in src/contracts.js"],
      touched_files: ["src/sub.js", "src/session.js", "src/index.js"],
      risks: ["Counter state is process-local"],
      estimated_slices: 2,
      wave0_contracts: ["Binary operation signature"],
      test_strategy: "Node assert scripts under test/.",
    },
  });
  const roles = {
    "proposal@claude": proposal("claude"),
    "proposal@codex": proposal("gpt"),
    stress_test: { structured: { summary: "All three are close; one adds a registry nobody asked for.", critiques: [{ target: "Y", issue: "Plugin registry has a single implementation.", severity: "medium" }], pruned_complexity: ["plugin registry"], recommended_base: "X" } },
    synthesis: {
      structured: {
        base_winner: "X",
        summary: "Build on X; take the test layout from Y.",
        architecture: "CommonJS modules re-exported from src/index.js.",
        key_decisions: ["No registry", "Contracts frozen in src/contracts.js"],
        adopted_from_others: [{ source: "Y", idea: "One test file per module." }],
        rejected_ideas: [{ source: "Z", idea: "Config-driven operation table", reason: "Speculative." }],
        frozen_contracts: [{ id: "C1", title: "Binary operation signature", description: "(a: number, b: number) => number", files: ["src/contracts.js"] }],
        risks: ["Counter state is process-local"],
      },
    },
    dag_plan: {
      structured: {
        summary: "Wave 0 freezes the signature; two parallel slices.",
        gates: GATES,
        wave0: { contracts: [{ id: "C1", title: "Binary operation signature", description: "(a: number, b: number) => number" }], files: ["src/contracts.js"] },
        slices: [
          subSlice,
          {
            id: "session",
            title: "Session counter",
            squad: "backend",
            mode: "standard",
            depends_on: [],
            owned_paths: ["src/session.js", "test/session.test.js", "src/index.js"],
            integration_paths: ["src/index.js"],
            spec: "Add nextId() returning an increasing integer; re-export everything from src/index.js.",
            acceptance_criteria: ["nextId() increases by one per call"],
            repro_cmd: null,
            benchmark_cmd: null,
            raster_assets: null,
          },
        ],
        browser_qa: null,
      },
    },
    wave0: { text: "Froze C1.", edits: [{ path: "src/contracts.js", content: "/** C1: (a: number, b: number) => number */\nexports.BINARY_OP = 'binary-op';\n" }] },
    "worker:sub": subWorker,
    "backend_core:session": {
      text: "Core counter written.",
      edits: [
        { path: "src/session.js", content: "let n = 0;\nexports.nextId = () => (n += 1);\n" },
        { path: "test/session.test.js", content: 'const assert = require("node:assert");\nconst { nextId } = require("../src/session.js");\nassert.strictEqual(nextId() + 1, nextId());\n' },
        { path: "src/index.js", content: "// core must not write the integration file\n" },
      ],
    },
    "backend_integration:session": { text: "Wired the index.", edits: [{ path: "src/index.js", content: 'module.exports = { ...require("./math.js"), ...require("./session.js") };\n' }] },
    "review@codex": { structured: { verdict: "CHANGES_REQUESTED", summary: "One contract violation, one hunch.", findings: [ARITY_P1, { severity: "P1_BLOCKING", title: "Might be slow", file: "src/session.js", line: 1, repro_scenario: null, suggestion: null }] } },
    "review@claude": reviewClean,
    judge: judgeFix,
    delta_fix: { text: "R1-1: added argument validation.", edits: [{ path: "src/sub.js", content: SUB_FIXED }, { path: "test/sub.test.js", append: 'assert.throws(() => sub(5), TypeError);\n' }] },
    "delta_review@codex": {
      structured: {
        ...resolved.structured,
        // Outside the patch: the delta-only lock must discard it.
        findings: [{ severity: "P1_BLOCKING", title: "Counter is not thread safe", file: "src/session.js", line: 2, repro_scenario: "Call nextId() from two workers at once and observe a duplicate id.", suggestion: null }],
        verdict: "CHANGES_REQUESTED",
      },
    },
    "delta_review@claude": resolved,
    ratchet: { structured: { title: "Validate public arguments", rule: "Every exported function validates argument types and throws a TypeError on misuse.", rationale: "Review caught a silent NaN.", target_file: "AGENTS.md", source_issue: "R1-1" } },
  };
  const brief = { title: "Add subtract and a session counter", objective: "Add sub(a, b) and nextId(), re-exported from src/index.js.", tier: "L", acceptance_criteria: ["sub(5, 3) === 2", "nextId() increases by one per call"] };
  const run = await startMission("l-helpers", brief, roles, { agy: true });
  assert.deepEqual(Object.keys(run.start.json as object).sort(), ["mission_id", "pid", "run_dir"]);
  assert.ok(isAlive(run.start.json?.pid));

  // A steering note injected before any plan exists must reach later prompts.
  const inject = await cli(run, "intervene", "--run-dir", run.runDir, "--action", "inject", "--note", "Keep the public API CommonJS.");
  assert.equal(inject.code, 0, inject.stdout);
  assert.deepEqual([inject.json?.ok, inject.json?.action, inject.json?.status], [true, "inject", "running"]);

  const gemini = await waitFor<any>(() => readJsonFile(join(run.runDir, "events", "outbox", "0001-need-gemini-proposal.req.json")), 20000, "NEED_GEMINI_PROPOSAL", () => diagnose(run.runDir));
  assert.equal(gemini.type, "NEED_GEMINI_PROPOSAL");
  assert.equal(gemini.expects_reply, true);
  assert.ok(gemini.payload.response_schema && gemini.payload.objective);
  const midway = await cli(run, "report", "--run-dir", run.runDir, "--json");
  assert.equal(midway.json?.status, "running");
  assert.equal(midway.json?.final, false);
  assert.deepEqual(midway.json?.pending_events.map((e: any) => e.type), ["NEED_GEMINI_PROPOSAL"]);

  const replies = autoReply(run, {
    NEED_GEMINI_PROPOSAL: () => ({ ...proposal("gemini").structured, author: "Gemini 4 Carbon", model: "gemini-4-carbon" }),
    NEED_SECURITY_AUDIT: () => ({ reviewer: "gemini-carbon-redteam", model: "gemini-4-carbon", verdict: "APPROVED_WITH_NOTES", findings: [{ severity: "P2_ADVISORY", title: "Counter is process-local", file: "src/session.js", line: 1 }] }),
  });
  let report: Record<string, any>;
  try {
    report = await completed(run, 90000);
  } finally {
    replies.stop();
  }
  assert.deepEqual(replies.answered, ["NEED_GEMINI_PROPOSAL", "NEED_SECURITY_AUDIT"], "session.js is a sensitive path, so Carbon's red team is called");
  for (const res of replies.results) {
    assert.equal(res.code, 0, res.stdout);
    assert.deepEqual([res.json?.ok, res.json?.supervisor.respawned], [true, false]);
  }

  assert.equal(report.status, "completed");
  assert.equal(report.tier, "L");
  // One reviewer still said CHANGES_REQUESTED, but only over a finding the delta lock discarded.
  assert.equal(report.outcome, "APPROVED_WITH_NOTES");
  assert.deepEqual(report.completed_slices.slice().sort(), ["session", "sub"]);
  assert.deepEqual(report.changed_files, ["src/contracts.js", "src/index.js", "src/session.js", "src/sub.js", "test/session.test.js", "test/sub.test.js"]);
  assert.deepEqual(report.frozen_contracts, ["C1 Binary operation signature"]);
  assert.ok(["gemini", "claude", "gpt"].includes(report.proposals_synthesis.base_winner));
  assert.equal(report.proposals_synthesis.adopted_from_others.length, 1);
  assert.deepEqual(report.gates, GATES);

  // Convergence lock: one real P1, one repair round, delta-only second pass.
  assert.deepEqual([report.review.passes, report.review.repair_rounds_used, report.review.max_repair_rounds], [2, 1, 2]);
  assert.equal(report.review.overrule_reason, null);
  assert.deepEqual(report.review.locked_r1_issues.map((i: any) => [i.id, i.severity, i.status, i.locked_r1]), [["R1-1", "P1_BLOCKING", "fixed", true]]);
  assert.equal(report.blind_reviews.delta_lock_active, true);
  assert.deepEqual([report.blind_reviews.round, report.blind_reviews.max_rounds], [2, 2]);
  const r1 = readJsonFile(join(run.runDir, "artifacts", "review", "r1", "round.json"));
  assert.equal(r1.demoted, 1, "the P1 without a repro was demoted (Layer 1)");
  assert.deepEqual(r1.blocking.map((i: any) => i.title), [ARITY_P1.title]);
  const r2 = readJsonFile(join(run.runDir, "artifacts", "review", "r2", "round.json"));
  assert.deepEqual([r2.discarded, r2.blocking.length], [1, 0], "the out-of-patch finding was discarded (Layer 2)");
  assert.deepEqual(readdirSync(join(run.runDir, "artifacts", "review", "r1")).filter((f) => f.startsWith("verdict_")).sort(), ["verdict_astra-reviewer.json", "verdict_fable-reviewer.json", "verdict_gemini-redteam.json"]);

  assert.deepEqual([report.ratchet.target_file, report.ratchet.adopted], ["AGENTS.md", false]);
  assert.match(report.ratchet.rule, /TypeError/);
  assert.ok(report.ratchet.rule.split("\n").length <= 3);
  assert.deepEqual(report.pending_events, []);
  assert.deepEqual(report.attention, []);
  assert.deepEqual(report.phase, { index: 4, total: 4, label: "Harness Ratchet & Report" });

  // Every model call: clean env, no --bare, under budget, right sandbox.
  const calls = assertCleanCalls(run);
  const by = (role: string) => calls.filter((c) => c.role === role);
  assert.deepEqual(
    calls.map((c) => c.role).sort(),
    ["backend_core", "backend_integration", "dag_plan", "delta_fix", "delta_review", "delta_review", "judge", "proposal", "proposal", "ratchet", "review", "review", "stress_test", "synthesis", "wave0", "worker"]
  );
  assert.equal(report.stats.agent_invocations, calls.length);
  for (const role of ["proposal", "stress_test", "synthesis", "dag_plan", "review", "delta_review", "judge", "ratchet"]) {
    assert.ok(by(role).every((c) => c.readonly && c.wants_schema), `${role} must be read-only with a schema`);
  }
  for (const role of ["wave0", "worker", "backend_core", "backend_integration", "delta_fix"]) assert.ok(by(role).every((c) => !c.readonly), `${role} must be able to write`);
  assert.deepEqual(by("stress_test").map((c) => [c.runtime, c.model]), [["codex", "gpt-6.2-astra"]]);
  assert.deepEqual(by("proposal").map((c) => c.runtime).sort(), ["claude", "codex"]);
  assert.deepEqual(by("review").map((c) => c.model).sort(), ["fable", "gpt-6.2-astra"]);
  assert.deepEqual([by("worker")[0].model, by("backend_core")[0].model, by("backend_integration")[0].model], ["opus", "gpt-6.2-astra", "fable"]);
  // Workers run inside their own worktree, never in the user's checkout.
  for (const c of [...by("worker"), ...by("backend_core"), ...by("backend_integration"), ...by("wave0"), ...by("delta_fix")]) {
    assert.ok(c.cwd.startsWith(join(run.repo, ".triad", "worktrees") + "/"), `${c.role} ran in ${c.cwd}`);
  }
  // The injected steering note reached the agents that started after it.
  assert.ok(by("worker")[0].prompt.includes("Keep the public API CommonJS."));
  assert.ok(by("dag_plan")[0].prompt.includes("Keep the public API CommonJS."));
  // Anonymous arena: the stress tester sees labels, not authors.
  assert.ok(!/Gemini|Claude|GPT|Astra|Fable|Carbon/.test(by("stress_test")[0].prompt), "the stress-test prompt names an author");
  // Blind review: contract + raw diff + test proof, no author names or rationale.
  for (const c of by("review")) {
    assert.ok(c.prompt.includes("exports.sub") && c.prompt.includes("all tests passed"), "the review bundle carries the diff and the test proof");
    assert.ok(!/be-astra|be-fable|mid-opus|Added sub\(\) and its test|Core counter written|Wired the index/.test(c.prompt), "the review prompt leaks an author or their rationale");
  }
  // Delta-only review: the patch and the locked issue, not the original change.
  for (const c of by("delta_review")) {
    assert.ok(c.prompt.includes("R1-1") && c.prompt.includes("sub needs two numbers"));
    assert.ok(!c.prompt.includes("exports.nextId"), "the delta review was shown code outside the fix");
  }

  // The backend core agent's stray write to the integration file was reverted before Fable wired it.
  git(run.repo, "merge", "--ff-only", "triad/l-helpers");
  assert.equal(readFileSync(join(run.repo, "src", "index.js"), "utf8"), 'module.exports = { ...require("./math.js"), ...require("./session.js") };\n');
  assert.equal(readFileSync(join(run.repo, "src", "sub.js"), "utf8"), SUB_FIXED);
  const log = git(run.repo, "log", "--format=%s", `${run.baseSha}..HEAD`);
  assert.match(log, /triad\(wave0\): freeze shared contracts/);
  assert.match(log, /triad\(fix\): repair round 1 \(R1-1\)/);
  assert.match(log, /triad\(sub\)/);

  // File bus.
  assertBusShape(run);
  const messages = board(run.runDir);
  assert.equal(messages[0].agent, "gemini-liaison", "agy-server's bootstrap message is kept");
  const posters = new Set(messages.map((m) => m.agent));
  for (const agent of ["user", "fable-master", "rfc-fable", "rfc-astra", "gemini-liaison", "astra-stress", "astra-reviewer", "fable-reviewer", "fix-fable", "system"]) assert.ok(posters.has(agent), `${agent} never posted`);
  assert.deepEqual(messages.find((m) => m.agent === "user")?.mentions, ["fable-master"]);
  const members = readJsonFile(join(run.runDir, "members.json")).members;
  assert.equal(members["gemini-liaison"].model, "gemini-4-carbon");
  assert.ok(Object.keys(members).length >= 10);
  assert.ok(Object.values<any>(members).every((m) => m.status === "done"));
  assert.ok(members["astra-reviewer"].steps > 0 && members["fable-master"].steps > 0);
  const view = readJsonFile(join(run.runDir, "view.json"));
  assert.deepEqual(["gemini", "claude", "gpt"].filter((s) => view.proposals[s]?.is_base_winner).length, 1);
  assert.ok(view.proposals.stress_test.pruned_complexity.includes("plugin registry"));
  assert.deepEqual(view.workstreams.map((w: any) => [w.id, w.status]).sort(), [["session", "done"], ["sub", "done"]]);
  assert.deepEqual(readdirSync(join(run.repo, ".triad", "worktrees")), ["_scout"], "helper and slice worktrees are removed");
  assert.equal(git(run.repo, "branch", "--list", "triad-wt/*").split("\n").filter(Boolean).length, 1);
  const handoffs = readdirSync(join(run.runDir, "beads")).filter((f) => f.startsWith("handoff_"));
  for (const step of ["triage", "rfc_arena", "plan_dag", "wave0_freeze", "dispatch_waves", "blind_review_r1", "master_judge", "delta_fix_1", "blind_review_r2", "complete"]) {
    assert.ok(handoffs.some((f) => f.endsWith(`_${step}.json`)), `no handoff card for ${step}`);
  }
});

// ------------------------------------------------------------------ Layer 3

test("Tier M: the Master's OVERRULE_AND_APPROVE veto is recorded with its reason; a 429 pauses and retries", async () => {
  const reason = "The contract only promises numeric inputs; validating arity is outside this mission.";
  const roles = {
    dag_plan: [{ fail: "API Error: 429 rate_limit_error. Try again in 1 second." }, dagOneSlice],
    "worker:sub": subWorker,
    "review@codex": reviewBlocks,
    "review@claude": reviewClean,
    judge: { structured: { decision: "OVERRULE_AND_APPROVE", summary: "Out of scope.", rulings: [{ issue_id: "R1-1", ruling: "OVERRULED", reason: "Not in the acceptance criteria." }], overrule_reason: reason, fix_directives: [], escalation_reason: null } },
  };
  const run = await startMission("m-overrule", { title: "Add a subtract helper", objective: "Add sub(a, b).", tier: "M" }, roles);
  const report = await completed(run);
  assert.equal(report.status, "completed");
  assert.equal(report.tier, "M");
  assert.equal(report.outcome, "OVERRULE_AND_APPROVE");
  assert.equal(report.review.overrule_reason, reason, "the overrule reason must be in the final report");
  assert.equal(report.blind_reviews.overrule_reason, reason);
  assert.deepEqual(report.review.locked_r1_issues.map((i: any) => i.status), ["overruled"]);
  assert.deepEqual([report.review.passes, report.review.repair_rounds_used], [1, 0]);
  assert.equal(report.ratchet, null, "nothing was fixed, so there is no ratchet");
  assert.equal(report.proposals_synthesis, null, "Tier M skips the RFC committee");
  assert.equal(report.stats.quota_pauses, 1);
  assert.deepEqual(report.attention, [], "the rate-limit alert is cleared once the window reopens");

  const calls = assertCleanCalls(run);
  assert.deepEqual(calls.map((c) => c.role).sort(), ["dag_plan", "dag_plan", "judge", "review", "review", "worker"]);
  const text = board(run.runDir).map((m) => m.text).join("\n");
  assert.match(text, /claude-20x\*\* hit a rate limit/);
  assert.match(text, /OVERRULE_AND_APPROVE/);
  assertBusShape(run);
  assertUntouchedCheckout(run);
});

// ------------------------------------------------------------------ Layer 4

test("Tier M: two failed repair rounds trip the circuit breaker; the user's reply resumes the parked mission", async () => {
  const roles = {
    dag_plan: dagOneSlice,
    "worker:sub": subWorker,
    review: reviewBlocks,
    judge: judgeFix,
    delta_fix: [
      { text: "Tried a comment.", edits: [{ path: "src/sub.js", content: SUB_JS + "// attempt 1\n" }] },
      { text: "Tried another comment.", edits: [{ path: "src/sub.js", content: SUB_JS + "// attempt 1\n// attempt 2\n" }] },
    ],
    delta_review: unresolved,
  };
  const run = await startMission("m-breaker", { title: "Add a subtract helper", objective: "Add sub(a, b).", tier: "M" }, roles);

  // The supervisor halts cleanly: it exits, leaving a resumable card behind.
  const parked = await supervisorExit(run);
  assert.equal(parked.exit_reason, "awaiting_user");
  assert.ok(!existsSync(join(run.runDir, "report.json")), "an escalated mission is not complete");
  const card = state(run.runDir);
  assert.deepEqual([card.status, card.next_decision_required, card.repair_rounds_used], ["awaiting_user", "await_user_decision", 2]);

  const waiting = (await cli(run, "report", "--run-dir", run.runDir, "--json")).json as Record<string, any>;
  assert.deepEqual([waiting.status, waiting.outcome, waiting.final], ["awaiting_user", "USER_ESCALATION", false]);
  assert.equal(waiting.supervisor.alive, false);
  assert.deepEqual(waiting.pending_events.map((e: any) => e.type), ["USER_ESCALATION"]);
  assert.equal(waiting.blind_reviews.status, "USER_ESCALATION");
  assert.deepEqual(waiting.attention.map((a: any) => a.kind), ["escalation"]);
  assert.deepEqual(waiting.review.locked_r1_issues.map((i: any) => i.status), ["open"]);
  const event = readJsonFile(join(run.runDir, "events", "outbox", `${waiting.pending_events[0].event_id}.req.json`));
  assert.equal(event.payload.kind, "circuit_breaker");
  assert.deepEqual(event.payload.options.map((o: any) => o.decision), ["approve", "retry", "abort"]);
  assert.equal(event.payload.unresolved_issues.length, 1);

  // Hard limit: two repair rounds, and no third judgment is bought from a model.
  let calls = assertCleanCalls(run);
  const count = (role: string) => calls.filter((c) => c.role === role).length;
  assert.deepEqual([count("delta_fix"), count("judge"), count("review"), count("delta_review")], [2, 2, 2, 4]);

  // The human answers through AGY; a bare result file is accepted too.
  const decision = join(tempDir(), "decision.json");
  writeFileSync(decision, JSON.stringify({ decision: "approve", note: "Known limitation, ship it." }));
  const reply = await cli(run, "reply-event", "--run-dir", run.runDir, "--event-id", event.event_id, "--file", decision);
  assert.equal(reply.code, 0, reply.stdout);
  assert.deepEqual([reply.json?.ok, reply.json?.type, reply.json?.supervisor.respawned], [true, "USER_ESCALATION", true]);
  assert.notEqual(reply.json?.supervisor.pid, parked.pid);

  const report = await completed(run);
  assert.deepEqual([report.status, report.outcome], ["completed", "USER_APPROVED"]);
  assert.match(report.review.overrule_reason, /User accepted the work as it stands: Known limitation, ship it\./);
  assert.deepEqual(report.review.locked_r1_issues.map((i: any) => i.status), ["overruled"]);
  assert.deepEqual([report.review.repair_rounds_used, report.review.max_repair_rounds], [2, 2]);
  assert.deepEqual(report.pending_events, []);
  assert.deepEqual(report.attention, []);
  calls = assertCleanCalls(run);
  assert.equal(calls.length, 12, "approving spends no further model calls");
  assert.equal(report.stats.agent_invocations, 12, "counts carry across supervisor restarts");
  assertBusShape(run);
  assertUntouchedCheckout(run);
});

// ------------------------------------------------------------------ local gate

test("local gate: a deleted test is caught, repairs are bounded, and a retry decision resumes the slice", async () => {
  const MATH_TEST = 'const assert = require("node:assert");\nassert.strictEqual(require("../src/math.js").add(1, 2), 3);\n';
  const roles = {
    worker: [
      { text: "Made the suite green.", edits: [{ path: "test/math.test.js", delete: true }, { path: "README.md", content: "Helo\n" }] },
      { text: "Restored the test and fixed the copy.", edits: [{ path: "test/math.test.js", content: MATH_TEST }, { path: "README.md", content: "Hello, colour.\n" }] },
    ],
    repair: { text: "Tried again.", edits: [{ path: "README.md", append: "still no test\n" }] },
  };
  const run = await startMission("s-gate", { title: "Fix typo in README", objective: "Create README.md with a correct greeting.", tier: "S", gates: { test: TEST_CMD } }, roles);
  const parked = await supervisorExit(run);
  assert.equal(parked.exit_reason, "awaiting_user");
  const failure = readJsonFile(join(run.runDir, "artifacts", "slices", "fast-1", "gate_failure.json"));
  assert.equal(failure.stage, "anti_cheat");
  assert.match(failure.failure, /deleted test file/);
  let calls = assertCleanCalls(run);
  assert.deepEqual(calls.map((c) => c.role), ["worker", "repair", "repair"], "max_gate_repair_attempts bounds the repair loop");
  assert.ok(calls[1].prompt.includes("deleted test file"), "the repair prompt names what the gate rejected");
  assert.equal(git(run.repo, "rev-parse", "triad/s-gate"), run.baseSha, "nothing that failed the gate is committed to the mission branch");

  const waiting = (await cli(run, "report", "--run-dir", run.runDir, "--json")).json as Record<string, any>;
  assert.equal(waiting.status, "awaiting_user");
  assert.equal(waiting.active_failures.length, 1);
  const eventId = waiting.pending_events[0].event_id;
  assert.equal(readJsonFile(join(run.runDir, "events", "outbox", `${eventId}.req.json`)).payload.kind, "slice_failure");

  const inbox = join(run.runDir, "events", "inbox", `${eventId}.res.json`);
  writeFileSync(inbox, JSON.stringify({ event_id: eventId, submitted_at: new Date().toISOString(), result: { decision: "retry", note: "Never delete tests. Spell it colour." } }));
  const reply = await cli(run, "reply-event", "--run-dir", run.runDir, "--event-id", eventId, "--file", inbox);
  assert.equal(reply.json?.supervisor.respawned, true);

  const report = await completed(run);
  assert.deepEqual([report.status, report.outcome], ["completed", "LOCAL_GATE_PASSED"]);
  assert.deepEqual(report.changed_files, ["README.md"]);
  assert.deepEqual(report.active_failures, []);
  calls = assertCleanCalls(run);
  assert.deepEqual(calls.map((c) => c.role), ["worker", "repair", "repair", "worker"]);
  assert.ok(calls[3].prompt.includes("Never delete tests. Spell it colour."), "the user's guidance becomes a steering note");
  assert.equal(git(run.repo, "show", "triad/s-gate:README.md"), "Hello, colour.");
  assertBusShape(run);
  assertUntouchedCheckout(run);
});

// ------------------------------------------------------------------ intervene

test("intervene: pause holds new work, inject posts to the Master, abort kills the swarm", async () => {
  const roles = {
    dag_plan: dagOneSlice,
    "worker:sub": { ...subWorker, sleepMs: 1500 },
    review: { sleepMs: 60000, structured: reviewClean.structured },
  };
  const run = await startMission("m-control", { title: "Add a subtract helper", objective: "Add sub(a, b).", tier: "M" }, roles);
  const pid = run.start.json?.pid as number;

  // A second start for a live mission returns the running supervisor instead of forking another.
  const again = await cli(run, "start", "--workspace", run.repo, "--mission-file", join(run.runDir, "brief.json"), "--run-dir", run.runDir);
  assert.equal(again.code, 0);
  assert.deepEqual([again.json?.pid, again.json?.already_running], [pid, true]);

  // Pause while the worker is in flight: it finishes, but the reviewers must not start.
  await waitFor(() => mockCalls(run.setup).some((c) => c.role === "worker"), 20000, "the worker to start", () => diagnose(run.runDir));
  const pause = await cli(run, "intervene", "--run-dir", run.runDir, "--action", "pause", "--note", "hold on");
  assert.equal(pause.code, 0, pause.stdout);
  assert.deepEqual([pause.json?.ok, pause.json?.action, pause.json?.status, pause.json?.note], [true, "pause", "paused", "hold on"]);
  const control = readJsonFile(join(run.runDir, "control.json"));
  assert.deepEqual([control.status, control.last_action, control.last_note], ["paused", "pause", "hold on"]);
  await waitFor(() => state(run.runDir).status === "paused", 10000, "the card to show paused", () => diagnose(run.runDir));
  await new Promise((r) => setTimeout(r, 3500));
  assert.ok(!mockCalls(run.setup).some((c) => c.role === "review"), "a paused mission started new agents");
  const paused = (await cli(run, "report", "--run-dir", run.runDir, "--json")).json as Record<string, any>;
  assert.equal(paused.status, "paused");
  assert.equal(paused.supervisor.alive, true);

  const inject = await cli(run, "intervene", "--run-dir", run.runDir, "--action", "inject", "--note", "Prefer early returns.");
  assert.equal(inject.code, 0);
  const noNote = await cli(run, "intervene", "--run-dir", run.runDir, "--action", "inject");
  assert.equal(noNote.code, 2);
  const bad = await cli(run, "intervene", "--run-dir", run.runDir, "--action", "explode");
  assert.equal(bad.code, 2);

  const resume = await cli(run, "intervene", "--run-dir", run.runDir, "--action", "resume");
  assert.deepEqual([resume.json?.status, resume.json?.supervisor.respawned, resume.json?.supervisor.pid], ["running", false, pid]);
  const reviewers = await waitFor(() => {
    const live = mockCalls(run.setup).filter((c) => c.role === "review");
    return live.length === 2 ? live : null;
  }, 20000, "both reviewers to start after resume", () => diagnose(run.runDir));
  assert.ok(reviewers.every((c) => isAlive(c.pid)));

  const abort = await cli(run, "intervene", "--run-dir", run.runDir, "--action", "abort", "--note", "wrong repository");
  assert.deepEqual([abort.json?.ok, abort.json?.status], [true, "aborted"]);
  const exited = await supervisorExit(run, 20000);
  assert.equal(exited.exit_reason, "aborted");
  await waitFor(() => reviewers.every((c) => !isAlive(c.pid)), 8000, "the reviewer processes to be killed");

  const report = (await cli(run, "report", "--run-dir", run.runDir, "--json")).json as Record<string, any>;
  assert.deepEqual([report.status, report.outcome, report.final], ["aborted", "ABORTED", false]);
  assert.ok(!existsSync(join(run.runDir, "report.json")));
  assert.equal(state(run.runDir).status, "aborted");
  const members = readJsonFile(join(run.runDir, "members.json")).members;
  assert.ok(Object.values<any>(members).every((m) => m.status === "killed"));

  const messages = board(run.runDir);
  const controlPosts = messages.filter((m) => m.kind === "control").map((m) => m.text);
  assert.equal(controlPosts.length, 3);
  assert.match(controlPosts[0], /paused the mission: hold on/);
  assert.match(controlPosts[2], /aborted the mission: wrong repository/);
  const human = messages.find((m) => m.agent === "user");
  assert.deepEqual([human.text, human.mentions, human.kind], ["@fable-master Prefer early returns.", ["fable-master"], "post"]);
  assertBusShape(run);
  assertUntouchedCheckout(run);

  // Nothing can be done to an aborted mission, and nothing restarts it.
  for (const action of ["pause", "resume", "abort"]) {
    const late = await cli(run, "intervene", "--run-dir", run.runDir, "--action", action);
    assert.equal(late.code, 1, `${action} after abort`);
    assert.match(late.json?.error, /already been aborted/);
  }
  const restart = await cli(run, "start", "--workspace", run.repo, "--mission-file", join(run.runDir, "brief.json"), "--run-dir", run.runDir);
  assert.equal(restart.code, 1);
  assert.equal(supervisor(run.runDir).pid, pid, "no new supervisor was spawned");
});

// ------------------------------------------------------------------ crash recovery

test("a killed supervisor is reported as stalled and resumes from its last handoff card", async () => {
  const roles = { dag_plan: dagOneSlice, "worker:sub": { ...subWorker, sleepMs: 2500 }, review: reviewClean };
  const run = await startMission("m-crash", { title: "Add a subtract helper", objective: "Add sub(a, b).", tier: "M" }, roles);
  const pid = run.start.json?.pid as number;
  await waitFor(() => mockCalls(run.setup).some((c) => c.role === "worker"), 20000, "the worker to start", () => diagnose(run.runDir));
  process.kill(pid, "SIGKILL");
  await waitFor(() => !isAlive(pid), 5000, "the supervisor to die");

  const stalled = (await cli(run, "report", "--run-dir", run.runDir, "--json")).json as Record<string, any>;
  assert.equal(stalled.status, "stalled");
  assert.equal(stalled.supervisor.alive, false);
  assert.equal(stalled.next_decision_required, "dispatch_waves");
  assert.match(stalled.summary, /can be resumed from step dispatch_waves/);

  const resume = await cli(run, "intervene", "--run-dir", run.runDir, "--action", "resume");
  assert.equal(resume.code, 0, resume.stdout);
  assert.equal(resume.json?.supervisor.respawned, true);
  assert.notEqual(resume.json?.supervisor.pid, pid);

  const report = await completed(run);
  assert.deepEqual([report.status, report.outcome], ["completed", "APPROVED_WITH_NOTES"]);
  assert.deepEqual(report.changed_files, ["src/sub.js", "test/sub.test.js"]);
  const calls = assertCleanCalls(run);
  assert.equal(calls.filter((c) => c.role === "dag_plan").length, 1, "the plan was read from disk, not bought again");
  assertBusShape(run);
  assertUntouchedCheckout(run);
});
