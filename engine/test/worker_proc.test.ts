import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { loadConfig, resolveModel, buildCleanEnv, assertAllowedArgs } from "../src/config";
import { buildClaudeArgs, buildCodexArgs, reduceClaudeEvent, reduceCodexEvent } from "../src/worker_proc";
import { parseResumeAt, QuotaWatchdog } from "../src/board_store";
import { sandbox } from "./fixture";

function withEnv(key: string, value: string, fn: () => void) {
  const old = process.env[key];
  try {
    process.env[key] = value;
    fn();
  } finally {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  }
}
test("configuration validates nested settings and resolves aliases, slugs, labels and defaults", (t) => {
  const cfg = loadConfig();
  for (const q of ["ASTRA-XHIGH", "GPT-6.2-ASTRA-XHIGH", "codex 6.2 astra (xhigh)"])
    assert.equal(resolveModel(cfg, q).alias, "astra-xhigh");
  assert.equal(resolveModel(cfg, "GPT-6.2-ASTRA").alias, "astra");
  assert.equal(resolveModel(cfg).alias, "astra");
  assert.equal(resolveModel(cfg, undefined, "haiku").alias, "haiku");
  assert.throws(() => resolveModel(cfg, "missing"));
  const { root } = sandbox(t);
  const path = join(root, "models.json");
  const original = readFileSync(resolve(__dirname, "../../models.json"), "utf8");
  withEnv("SWARM_MODELS_FILE", path, () => {
    for (const [key, value] of [
      ["default_model", "missing"],
      ["version", 1],
      ["concurrency", {}],
      ["auth_isolation", { strip_env: 1 }],
      ["timeouts", {}],
    ] as const) {
      writeFileSync(path, JSON.stringify({ ...JSON.parse(original), [key]: value }));
      assert.throws(loadConfig, /models.json/);
    }
  });
});
test("new binary overrides win over legacy; OAuth env and forbidden flags are enforced", () => {
  withEnv("TRIAD_CLAUDE_BIN", "legacy", () =>
    withEnv("SWARM_CLAUDE_BIN", "new", () => assert.equal(loadConfig().runtimes.claude.bin, "new")),
  );
  const cfg = loadConfig();
  for (const k of cfg.auth_isolation.strip_env)
    withEnv(k, "test-only", () => {
      assert.equal(buildCleanEnv(cfg)[k], undefined);
      assert.equal(process.env[k], "test-only");
    });
  for (const [rt, flag] of [
    ["claude", "--bare"],
    ["codex", "--dangerously-bypass-approvals-and-sandbox"],
  ] as const)
    for (const s of [flag, flag + "=true"]) assert.throws(() => assertAllowedArgs(cfg, rt, [s]), /Forbidden/);
});
test("Claude fresh, resume, fork and read-only use the correct permission and MCP flags", () => {
  const cfg = loadConfig();
  const t = {
    agent: "dev",
    cwd: "/project",
    swarmDir: "/board",
    spec: { ...cfg.models.opus, reasoning_effort: "high" },
  };
  const fresh = buildClaudeArgs(cfg, t, "worker.json");
  for (const arg of [
    "-p",
    "--strict-mcp-config",
    "worker.json",
    "acceptEdits",
    "--allowedTools",
    "--effort",
    "high",
    ...cfg.runtimes.claude.worker_allowed_tools,
    ...["board_post", "board_read", "board_wait", "swarm"].map((n) => "mcp__swarm_board__" + n),
  ])
    assert(fresh.includes(arg));
  assert(!fresh.includes("--no-session-persistence"));
  assert(
    buildClaudeArgs(cfg, { ...t, resumeSessionId: "abc" }, "mcp")
      .join(" ")
      .includes("--resume abc"),
  );
  assert(
    buildClaudeArgs(cfg, { ...t, forkSessionId: "abc" }, "mcp")
      .join(" ")
      .includes("--resume abc --fork-session"),
  );
  const ro = buildClaudeArgs(cfg, { ...t, readonly: true }, "");
  assert(ro.includes("plan") && ro.includes("--no-session-persistence"));
  assert(!ro.includes("--allowedTools") && !ro.includes("--mcp-config"));
});
test("Codex encodes MCP args and effort as TOML and uses compatible resume/fork syntax", () => {
  const cfg = loadConfig();
  const t = { agent: "dev", cwd: "/with space", swarmDir: '/path/"quote"', spec: cfg.models["astra-xhigh"] };
  const args = buildCodexArgs(cfg, t, "msg");
  assert.deepEqual(args.slice(0, 10), [
    "exec",
    "-m",
    "gpt-6.2-astra",
    "-s",
    "workspace-write",
    "--json",
    "-C",
    t.cwd,
    "-o",
    "msg",
  ]);
  assert(args.includes('model_reasoning_effort="xhigh"') && args.includes('mcp_servers.swarm_board.command="node"'));
  assert.deepEqual(
    JSON.parse(
      args
        .find((s) => s.startsWith("mcp_servers.swarm_board.args="))!
        .split("=")
        .slice(1)
        .join("="),
    ),
    [cfg.cliBundle, "mcp-worker", "--swarm-dir", t.swarmDir, "--agent", "dev"],
  );
  for (const [key, cmd] of [
    ["resumeSessionId", "resume"],
    ["forkSessionId", "fork"],
  ]) {
    const a = buildCodexArgs(cfg, { ...t, [key]: "abc" }, "msg");
    assert.deepEqual(a.slice(0, 3), ["exec", cmd, "abc"]);
    assert(a.includes('sandbox_mode="workspace-write"') && !a.includes("-C") && !a.includes("-s"));
    assert.equal(a.at(-1), "-");
  }
  const ro = buildCodexArgs(cfg, { ...t, readonly: true }, "msg");
  assert(ro.includes("read-only") && ro.includes("--ephemeral") && ro.includes("--skip-git-repo-check"));
  assert(!ro.some((s) => s.includes("swarm_board")));
});
test("Claude structured events expose the session ID, tool summaries, thinking, text, retries and errors", () => {
  const r = reduceClaudeEvent({
    type: "assistant",
    session_id: "session",
    message: {
      content: [
        { type: "thinking", thinking: "consider" },
        { type: "tool_use", name: "Read", input: { file_path: "a" } },
        { type: "text", text: "done" },
      ],
    },
  });
  assert.equal(r.session_id, "session");
  assert.equal(r.text, "done");
  assert.deepEqual(
    r.events.map((e) => e.kind),
    ["thinking", "tool_use", "text"],
  );
  assert.match(r.events[1].text, /file_path/);
  assert.equal(reduceClaudeEvent({ type: "system", subtype: "api_retry" }).events[0].kind, "system");
  assert.equal(reduceClaudeEvent({ type: "result", is_error: true, result: "429" }).error, "429");
});
test("Codex structured events expose thread ID, commands, changed files, tool calls, text and errors", () => {
  assert.equal(reduceCodexEvent({ type: "thread.started", thread_id: "thread" }).session_id, "thread");
  for (const [type, kind] of [
    ["reasoning", "thinking"],
    ["command_execution", "command"],
    ["file_change", "file_change"],
    ["mcp_tool_call", "tool_use"],
    ["web_search", "tool_use"],
    ["agent_message", "text"],
  ]) {
    const r = reduceCodexEvent({
      type: "item.completed",
      item: { type, text: "test", command: "pwd", changes: [{ path: "a" }], tool: "read", query: "test" },
    });
    assert.equal(r.events[0].kind, kind);
    assert(r.events[0].text);
  }
  assert.equal(reduceCodexEvent({ type: "turn.failed", error: { message: "quota" } }).error, "quota");
});
test("quota gates honor retry-after, compound intervals, retry budget and runtime isolation", async () => {
  const zero = new Date(0);
  assert.equal(parseResumeAt("retry-after: 30", zero)?.valueOf(), 30000);
  assert.equal(parseResumeAt("try again in 1 minute and 2 seconds", zero)?.valueOf(), 62000);
  assert.equal(parseResumeAt("ordinary error"), null);
  const q = new QuotaWatchdog({ maxRetries: 1, backoffMs: [10] });
  assert(q.matches("429"));
  assert(!q.matches("error"));
  const hit = q.trip("claude", "dev", "429", 0)!;
  assert.equal(q.resumeTime("codex"), 0);
  await q.pauseFor(hit);
  assert.equal(q.trip("claude", "dev", "429", 1), null);
});
