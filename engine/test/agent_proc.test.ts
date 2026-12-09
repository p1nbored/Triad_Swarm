import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { AgentRunner, buildClaudeArgs, buildCodexArgs, execAgent, extractJson, type AgentCall } from "../src/agent_proc";
import { ContextBudget } from "../src/beads_state";
import { QuotaWatchdog } from "../src/board_store";
import { assertAllowedArgs, buildCleanEnv, leakedKeyNames, loadConfig } from "../src/config";
import { ControlChannel, MissionAborted } from "../src/control";
import { mockCalls, mockSetup, tempDir, useMocks } from "./helpers";

const base = loadConfig();
const call = (patch: Partial<AgentCall> = {}): AgentCall => ({ agent: "be-astra", model: "astra", cwd: "/repo/wt", prompt: "[triad role=worker]", access: "readonly", timeoutMs: 10000, ...patch });

test("claude command line: subscription-safe flags, never --bare", () => {
  const readonly = buildClaudeArgs(base, call({ model: "fable", schema: { type: "object" } }));
  assert.deepEqual(readonly.slice(0, 6), ["-p", "--model", "fable", "--output-format", "stream-json", "--verbose"]);
  assert.ok(readonly.includes("--strict-mcp-config") && readonly.includes("--no-session-persistence"));
  assert.deepEqual(readonly.slice(readonly.indexOf("--permission-mode"), readonly.indexOf("--permission-mode") + 2), ["--permission-mode", "plan"]);
  assert.equal(readonly[readonly.indexOf("--json-schema") + 1], '{"type":"object"}');
  assert.ok(!readonly.includes("--allowedTools"), "a read-only call gets no write tools");
  assert.ok(!readonly.includes("--bare"));

  const worker = buildClaudeArgs(base, call({ model: "opus", access: "write", allowCommands: ["npm test && npm run lint"] }));
  assert.deepEqual(worker.slice(worker.indexOf("--permission-mode"), worker.indexOf("--permission-mode") + 2), ["--permission-mode", "acceptEdits"]);
  const tools = worker.slice(worker.indexOf("--allowedTools") + 1);
  assert.ok(tools.includes("Edit") && tools.includes("Bash(npm test)") && tools.includes("Bash(npm run lint *)"));
  assert.ok(tools.every((t) => !t.startsWith("--")), "--allowedTools is variadic and must come last");
  assert.ok(!worker.includes("--bare") && !worker.includes("--dangerously-skip-permissions"));

  const lead = buildClaudeArgs(base, call({ model: "fable", access: "write", subagents: { "ui-builder": { description: "Builds UI", prompt: "Build it", model: "opus" } } }));
  assert.deepEqual(JSON.parse(lead[lead.indexOf("--agents") + 1]), { "ui-builder": { description: "Builds UI", prompt: "Build it", model: "opus" } });
  assert.ok(lead.includes("--forward-subagent-text"));
  assert.ok(lead.slice(lead.indexOf("--allowedTools")).includes("Agent"));
});

test("codex command line: sandbox by access level, prompt on stdin, never the sandbox bypass", () => {
  const readonly = buildCodexArgs(base, call({ schema: { type: "object" } }), { lastMessage: "/tmp/last.txt", schema: "/tmp/schema.json" });
  assert.deepEqual(readonly, ["exec", "-m", "gpt-6.2-astra", "-s", "read-only", "--json", "--ephemeral", "-C", "/repo/wt", "-o", "/tmp/last.txt", "--output-schema", "/tmp/schema.json", "-"]);
  const worker = buildCodexArgs(base, call({ access: "write", skipGitCheck: true }), { lastMessage: "/tmp/last.txt" });
  assert.deepEqual(worker.slice(3, 5), ["-s", "workspace-write"]);
  assert.ok(worker.includes("--skip-git-repo-check"));
  assert.equal(worker.at(-1), "-");
  assert.ok(!worker.includes("--dangerously-bypass-approvals-and-sandbox") && !worker.includes("--full-auto"));
});

test("a forbidden flag in configuration is refused before anything is spawned", () => {
  const tampered = structuredClone({ models: base.models });
  tampered.models.runtimes.claude.base_args.push("--bare");
  tampered.models.runtimes.claude.forbidden_args = [];
  const cfg = { ...base, models: tampered.models };
  assert.throws(() => buildClaudeArgs(cfg, call({ model: "fable" })), /forbidden flag --bare/, "--bare is blocked even if models.json stops listing it");
  assert.throws(() => assertAllowedArgs(base, "codex", ["exec", "--dangerously-bypass-approvals-and-sandbox"]), /forbidden flag/);
  assert.doesNotThrow(() => assertAllowedArgs(base, "claude", ["-p", "--model", "fable"]));
});

test("auth isolation: every API key variable is stripped from the child environment", () => {
  const host = { PATH: "/usr/bin", HOME: "/home/dev", ANTHROPIC_API_KEY: "sk-ant-x", OPENAI_API_KEY: "sk-x", ANTHROPIC_AUTH_TOKEN: "t", CODEX_API_KEY: "c", CLAUDE_CODE_USE_BEDROCK: "1" };
  assert.deepEqual(leakedKeyNames(base, host).sort(), ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CODEX_API_KEY", "OPENAI_API_KEY"]);
  const clean = buildCleanEnv(base, host);
  assert.deepEqual(clean, { PATH: "/usr/bin", HOME: "/home/dev" });
  assert.deepEqual(leakedKeyNames(base, clean), []);
  assert.equal(host.ANTHROPIC_API_KEY, "sk-ant-x", "the host environment itself is not mutated");
});

test("extractJson tolerates fences and surrounding prose", () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('Here you go:\n```json\n{"a": [1, 2]}\n```\nDone.'), { a: [1, 2] });
  assert.deepEqual(extractJson('Sure. {"verdict": "APPROVED"} Hope that helps.'), { verdict: "APPROVED" });
  assert.equal(extractJson("no json here"), undefined);
  assert.equal(extractJson(""), undefined);
});

test("execAgent: both runtimes run with keys stripped, stream activity, and return structured output", async () => {
  const setup = mockSetup({
    review: { structured: { verdict: "APPROVED", summary: "clean", findings: [] } },
    worker: { text: "Implemented.", edits: [{ path: "src/new.js", content: "exports.x = 1;\n" }] },
  });
  const cfg = useMocks(setup);
  // Keys in the engine's own environment must not reach either CLI.
  process.env.ANTHROPIC_API_KEY = "sk-ant-should-be-stripped";
  process.env.OPENAI_API_KEY = "sk-openai-should-be-stripped";
  try {
    const scratch = tempDir();
    for (const model of ["fable", "astra"] as const) {
      const cwd = join(tempDir(), "wt");
      mkdirSync(cwd, { recursive: true });
      const activity: string[] = [];
      const schema = cfg.schemas.providerSchema("blind_verdict", ["reviewer", "model", "role", "round", "ts", "id", "r1_resolutions"]);
      const review = await execAgent(cfg, call({ agent: `rev-${model}`, model, cwd, prompt: "[triad role=review round=1]\nReview.", schema }), {
        scratchDir: scratch,
        hooks: { onActivity: (line) => activity.push(line) },
      });
      assert.equal(review.ok, true, review.error);
      assert.deepEqual(review.structured, { verdict: "APPROVED", summary: "clean", findings: [] });
      assert.ok(review.steps >= 1 && activity.length >= 1, "tool use is surfaced as live activity");
      assert.ok(review.usage?.input_tokens);

      const readonlyWrite = await execAgent(cfg, call({ agent: `ro-${model}`, model, cwd, prompt: "[triad role=worker slice=a]\nGo." }), { scratchDir: scratch });
      assert.equal(readonlyWrite.ok, true);
      assert.ok(!existsSync(join(cwd, "src", "new.js")), "a read-only call cannot write");

      const work = await execAgent(cfg, call({ agent: `w-${model}`, model, cwd, access: "write", prompt: "[triad role=worker slice=a]\nGo." }), { scratchDir: scratch });
      assert.equal(work.ok, true, work.error);
      assert.equal(work.text, "Implemented.");
      assert.equal(readFileSync(join(cwd, "src", "new.js"), "utf8"), "exports.x = 1;\n");
    }
    const calls = mockCalls(setup);
    assert.equal(calls.length, 6);
    assert.ok(calls.every((c) => c.leaked.length === 0), "an API key reached a child process");
    assert.ok(calls.every((c) => !c.argv.includes("--bare")));
    assert.deepEqual(calls.map((c) => c.runtime), ["claude", "claude", "claude", "codex", "codex", "codex"]);
    assert.deepEqual(calls.map((c) => c.readonly), [true, true, false, true, true, false]);
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
  }
});

test("execAgent: failures, rate limits and timeouts are reported, never thrown", async () => {
  const setup = mockSetup({
    worker: { fail: "tool crashed" },
    review: { fail: "API Error: 429 rate_limit_error, try again in 5 minutes" },
    judge: { sleepMs: 20000, text: "late" },
  });
  const cfg = useMocks(setup);
  const scratch = tempDir();
  const isQuota = (text: string): boolean => new RegExp(cfg.models.quota.pattern, "i").test(text);
  for (const model of ["opus", "astra"] as const) {
    const failed = await execAgent(cfg, call({ model, cwd: scratch, prompt: "[triad role=worker]" }), { scratchDir: scratch, isQuota });
    assert.equal(failed.ok, false);
    assert.match(failed.error ?? "", /tool crashed/);
    assert.equal(failed.quotaLimited, false);

    const limited = await execAgent(cfg, call({ model, cwd: scratch, prompt: "[triad role=review]" }), { scratchDir: scratch, isQuota });
    assert.equal(limited.ok, false);
    assert.equal(limited.quotaLimited, true, `${model}: a 429 must be recognised`);

    const started = Date.now();
    const slow = await execAgent(cfg, call({ model, cwd: scratch, prompt: "[triad role=judge]", timeoutMs: 400 }), { scratchDir: scratch, isQuota });
    assert.equal(slow.ok, false);
    assert.equal(slow.timedOut, true);
    assert.ok(Date.now() - started < 8000, "a timed-out agent is killed promptly");
  }
  const missing = { ...cfg, models: structuredClone(cfg.models) };
  process.env.TRIAD_CLAUDE_BIN = join(scratch, "no-such-binary");
  try {
    const gone = await execAgent(missing, call({ model: "fable", cwd: scratch }), { scratchDir: scratch });
    assert.equal(gone.ok, false);
    assert.match(gone.error ?? "", /not found|ENOENT|could not/i);
  } finally {
    process.env.TRIAD_CLAUDE_BIN = setup.env.TRIAD_CLAUDE_BIN;
  }
});

function runnerFor(cfg: ReturnType<typeof loadConfig>, dir: string, events: string[]) {
  const control = new ControlChannel(dir);
  const watchdog = new QuotaWatchdog({
    pattern: new RegExp(cfg.models.quota.pattern, "i"),
    backoffMs: [150],
    maxRetries: 2,
    onPause: (hit) => events.push(`pause:${hit.provider}:${hit.agent}`),
    onResume: (hit) => events.push(`resume:${hit.provider}`),
  });
  const runner = new AgentRunner(cfg, {
    control,
    watchdog,
    budget: new ContextBudget(cfg),
    scratchDir: join(dir, "logs"),
    hooks: { onStart: (c, attempt) => events.push(`start:${c.agent}:${attempt}`), onFinish: (c, o) => events.push(`finish:${c.agent}:${o.ok}`) },
  });
  return { control, watchdog, runner };
}

test("runner: a 429 holds the provider, then the same call is retried and succeeds", async () => {
  const setup = mockSetup({ worker: [{ fail: "429 Too Many Requests" }, { text: "second try worked" }] });
  const cfg = useMocks(setup);
  const dir = tempDir();
  const events: string[] = [];
  const { runner } = runnerFor(cfg, dir, events);
  const outcome = await runner.run(call({ agent: "be-astra", model: "astra", cwd: dir, access: "write", prompt: "[triad role=worker]" }));
  assert.equal(outcome.ok, true);
  assert.equal(outcome.text, "second try worked");
  assert.deepEqual(events, ["start:be-astra:0", "pause:codex-5x:be-astra", "resume:codex-5x", "start:be-astra:1", "finish:be-astra:true"]);
  assert.equal(runner.invocations, 2);
});

test("runner: a prompt over the 15% budget is refused before any process starts", async () => {
  const setup = mockSetup({ worker: { text: "never" } });
  const cfg = useMocks(setup);
  const dir = tempDir();
  const { runner } = runnerFor(cfg, dir, []);
  const limit = new ContextBudget(cfg).maxPromptBytes("sonnet");
  await assert.rejects(runner.run(call({ model: "sonnet", cwd: dir, prompt: "x".repeat(limit + 1) })), /15% context budget/);
  assert.equal(mockCalls(setup).length, 0);
  assert.equal(runner.invocations, 0);
});

test("runner: pause holds new launches, abort kills the running agent", async () => {
  const setup = mockSetup({ worker: { text: "ok" }, judge: { sleepMs: 30000, text: "never finishes" } });
  const cfg = useMocks(setup);
  const dir = tempDir();
  const events: string[] = [];
  const { runner, control } = runnerFor(cfg, dir, events);

  control.write({ status: "paused" });
  let done = false;
  const held = runner.run(call({ agent: "w1", model: "opus", cwd: dir, prompt: "[triad role=worker]" })).then((o) => {
    done = true;
    return o;
  });
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(done, false, "nothing launches while paused");
  assert.equal(mockCalls(setup).length, 0);
  control.write({ status: "running" });
  assert.equal((await held).ok, true);

  const started = Date.now();
  const doomed = runner.run(call({ agent: "w2", model: "fable", cwd: dir, prompt: "[triad role=judge]", timeoutMs: 60000 }));
  await new Promise((r) => setTimeout(r, 500));
  new ControlChannel(dir).write({ status: "aborted" }); // as `triad-engine intervene --action abort` does
  control.refresh();
  await assert.rejects(doomed, MissionAborted);
  assert.ok(Date.now() - started < 8000, "abort does not wait for the agent to finish on its own");
  await assert.rejects(runner.run(call({ agent: "w3", model: "opus", cwd: dir, prompt: "[triad role=worker]" })), MissionAborted);
});
