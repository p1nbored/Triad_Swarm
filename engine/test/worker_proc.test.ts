import { rolePrompt } from "../src/roles";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { loadConfig, resolveModel, buildCleanEnv, assertAllowedArgs } from "../src/config";
import {
  buildClaudeSdkOptions,
  buildCodexAppServerSpawnArgs,
  buildCodexThreadRequest,
  buildCodexTurnStartParams,
  execWorkerTurn,
  parseCodexConfigOverrides,
  reduceClaudeEvent,
  reduceCodexAppServerNotification,
} from "../src/worker_proc";
import { isPidAlive } from "../src/fsx";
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
test("configuration validates nested settings and resolves aliases, slugs, labels, efforts and defaults", (t) => {
  const cfg = loadConfig();
  for (const q of ["ASTRA-XHIGH", "GPT-6.3-ASTRA-XHIGH", "gpt-6.3 astra (xhigh)"])
    assert.equal(resolveModel(cfg, q).alias, "astra-xhigh");
  assert.equal(resolveModel(cfg, "GPT-6.3-ASTRA").alias, "astra-high");
  assert.equal(resolveModel(cfg, "astra").alias, "astra-high");
  assert.equal(resolveModel(cfg, "opus").alias, "opus-high");
  assert.equal(resolveModel(cfg).alias, "opus-xhigh");
  assert.equal(resolveModel(cfg, undefined, "fable-medium").alias, "fable-medium");
  assert.equal(resolveModel(cfg, "opus", undefined, "xhigh").alias, "opus-xhigh");
  const maxOpus = resolveModel(cfg, "opus", undefined, "max");
  assert.equal(maxOpus.spec.reasoning_effort, "max");
  assert.equal(maxOpus.spec.display_name, "Claude Opus 5.5 (Max)");
  assert.equal(maxOpus.spec.board_model, "claude-opus-5.5-max");
  const lowAstra = resolveModel(cfg, "astra-high", undefined, "low");
  assert.equal(lowAstra.spec.reasoning_effort, "low");
  assert.equal(lowAstra.spec.display_name, "GPT-6.3 Astra (Low)");
  assert.throws(() => resolveModel(cfg, "opus", undefined, "turbo"), /effort/);
  assert.throws(() => resolveModel(cfg, "missing"));
  const { root } = sandbox(t);
  const path = join(root, "models.json");
  const original = readFileSync(resolve(__dirname, "../../models.json"), "utf8");
  withEnv("SWARM_MODELS_FILE", path, () => {
    for (const [key, value] of [
      ["default_model", "missing"],
      ["models", { "opus-high": { ...cfg.models["opus-high"], reasoning_effort: "bad" } }],
      ["version", 1],
      ["concurrency", {}],
      ["auth_isolation", { strip_env: 1 }],
      ["auth_isolation", { strip_env: [] }],
      ["timeouts", {}],
    ] as const) {
      writeFileSync(path, JSON.stringify({ ...JSON.parse(original), [key]: value }));
      assert.throws(loadConfig, /models.json/);
    }
  });
});
test("binary overrides work; OAuth env and forbidden flags are enforced", () => {
  withEnv("SWARM_CLAUDE_BIN", "new", () => assert.equal(loadConfig().runtimes.claude.bin, "new"));
  const cfg = loadConfig();
  for (const k of cfg.auth_isolation.strip_env)
    withEnv(k, "test-only", () => {
      assert.equal(buildCleanEnv(cfg)[k], undefined);
      assert.equal(process.env[k], "test-only");
    });
  for (const [rt, flag] of [
    ["claude", "--bare"],
    ["codex", "--dangerously-bypass-approvals-and-sandbox"],
    ["codex", "--yolo"],
  ] as const)
    for (const s of [flag, flag + "=true"]) assert.throws(() => assertAllowedArgs(cfg, rt, [s]), /Forbidden/);
});
test("Claude SDK workers keep local settings, tools, plugins and skills alongside the board", async () => {
  const cfg = loadConfig();
  cfg.runtimes.claude.bin = "/my cli/claude";
  const turn = { agent: "dev", cwd: "/project", swarmDir: '/my "board"', spec: cfg.models["opus-high"] };
  const fresh = buildClaudeSdkOptions(cfg, turn);
  assert.equal(fresh.pathToClaudeCodeExecutable, cfg.runtimes.claude.bin);
  assert.equal(fresh.model, "opus");
  assert.equal(fresh.effort, "high");
  assert.equal(fresh.cwd, turn.cwd);
  assert.equal(fresh.permissionMode, "acceptEdits");
  assert.equal(fresh.persistSession, true);
  assert.equal(fresh.strictMcpConfig, false);
  assert.deepEqual(fresh.settingSources, ["user", "project", "local"]);
  assert.equal(fresh.skills, "all");
  assert.equal(fresh.allowedTools, undefined);
  assert.equal(fresh.disallowedTools, undefined);
  assert.equal(fresh.mcpServersDelivery, "argv");
  assert.deepEqual(fresh.mcpServers, {
    swarm_board: {
      command: process.execPath,
      args: [cfg.cliBundle, "mcp-worker", "--swarm-dir", turn.swarmDir, "--agent", "dev"],
    },
  });
  assert(fresh.canUseTool);
  const context = { signal: new AbortController().signal, toolUseID: "call", requestId: "request" };
  const input = { key: "value" };
  for (const tool of [
    ...cfg.runtimes.claude.worker_allowed_tools,
    ...["post_message", "read_board", "swarm_wait", "swarm"].map((name) => "mcp__swarm_board__" + name),
    "mcp__davinci_resolve__get_project",
    "mcp__plugin_figma__get_design_context",
    "mcp__claude_ai_calendar__get_event",
    "Skill",
    "Agent",
    "OtherPluginTool",
  ]) {
    assert.deepEqual(await fresh.canUseTool(tool, input, context), {
      behavior: "allow",
      updatedInput: input,
    });
  }
  assert.deepEqual(await fresh.canUseTool("AskUserQuestion", input, context), {
    behavior: "deny",
    message: "Non-interactive swarm worker: use post_message to ask @coordinator or peers instead.",
  });
  withEnv("ANTHROPIC_API_KEY", "test-only", () => {
    assert.equal(buildClaudeSdkOptions(cfg, turn).env?.ANTHROPIC_API_KEY, undefined);
  });
});

test("Claude doctor is read-only and never resumes, forks, installs a board or prompts", () => {
  const cfg = loadConfig();
  const turn = {
    agent: "doctor",
    cwd: "/project",
    swarmDir: "/board",
    spec: cfg.models["opus-high"],
    readonly: true,
    resumeSessionId: "ignored",
    forkSessionId: "also ignored",
  };
  const ro = buildClaudeSdkOptions(cfg, turn);
  assert.equal(ro.pathToClaudeCodeExecutable, cfg.runtimes.claude.bin);
  assert.equal(ro.permissionMode, "plan");
  assert.equal(ro.persistSession, false);
  assert.equal(ro.permissionPrompts, "none");
  assert.equal(ro.strictMcpConfig, false);
  assert.deepEqual(ro.settingSources, ["user", "project", "local"]);
  for (const key of ["mcpServers", "canUseTool", "skills", "resume", "forkSession"]) assert(!(key in ro));
  cfg.runtimes.claude.readonly_args = ["--permission-mode=acceptEdits"];
  assert.throws(() => buildClaudeSdkOptions(cfg, turn), /permission mode/);
});

test("Claude flags support booleans and values without overriding SDK or subscription policy", () => {
  const cfg = loadConfig();
  const runtime = cfg.runtimes.claude;
  const turn = { agent: "dev", cwd: "/project", swarmDir: "/board", spec: cfg.models["opus-high"] };
  runtime.base_args = ["--debug", "--add-dir", "/with space", "--append-system-prompt=a=b"];
  runtime.worker_args = ["--permission-mode=default"];
  const options = buildClaudeSdkOptions(cfg, turn);
  assert.equal(options.permissionMode, "default");
  assert.deepEqual(options.extraArgs, {
    debug: null,
    "add-dir": "/with space",
    "append-system-prompt": "a=b",
  });
  assert.throws(
    () => buildClaudeSdkOptions(cfg, { ...turn, spec: { ...turn.spec, reasoning_effort: "bad" } }),
    /effort/,
  );
  runtime.forbidden_args = [];
  for (const args of [
    ["--bare"],
    ["--bare=true"],
    ["--strict-mcp-config"],
    ["--dangerously-skip-permissions"],
    ["--allow-dangerously-skip-permissions"],
    ["--permission-mode", "bypassPermissions"],
    ["--permission-mode=bypassPermissions"],
  ]) {
    assert.throws(() => assertAllowedArgs(cfg, "claude", args), /Forbidden/);
    runtime.base_args = args;
    assert.throws(() => buildClaudeSdkOptions(cfg, turn), /Forbidden/);
  }
  for (const args of [
    ["--mcp-config", "other"],
    ["--setting-sources=user"],
    ["--allowedTools", "Bash"],
    ["--sdk-url=other"],
    ["--resume=other"],
    ["--debug", "--debug"],
    ["--__proto__"],
    ["-p"],
  ]) {
    runtime.base_args = args;
    assert.throws(() => buildClaudeSdkOptions(cfg, turn), /Forbidden|Invalid/);
  }
  runtime.base_args = [];
  for (const mode of ["bypassPermissions", "unknown"]) {
    runtime.worker_args = ["--permission-mode", mode];
    assert.throws(() => buildClaudeSdkOptions(cfg, turn), /Forbidden|Invalid/);
  }
});

test("Codex starts stdio only, preserving safe base args and rejecting unsafe modes", () => {
  const cfg = loadConfig();
  cfg.runtimes.codex.base_args = ["--enable", "example"];
  assert.deepEqual(buildCodexAppServerSpawnArgs(cfg), [
    "app-server",
    "--listen",
    "stdio://",
    "--enable",
    "example",
  ]);
  cfg.runtimes.codex.forbidden_args = [];
  for (const flag of [
    "--yolo",
    "--dangerously-bypass-approvals-and-sandbox",
    "danger-full-access",
    "--sandbox=danger-full-access",
    "-sdanger-full-access",
    'sandbox_mode="danger-full-access"',
  ]) {
    cfg.runtimes.codex.base_args = [flag];
    assert.throws(() => buildCodexAppServerSpawnArgs(cfg), /Forbidden/);
  }
  for (const args of [
    ["-c", "forced_login_method=api"],
    ["--config=model_provider=local"],
    ["--listen=ws://localhost:3000"],
  ]) {
    cfg.runtimes.codex.base_args = args;
    assert.throws(() => buildCodexAppServerSpawnArgs(cfg), /Forbidden/);
  }
});

test("Codex dotted overrides support typed values and protect login, sandbox, board and object paths", () => {
  assert.deepEqual(
    parseCodexConfigOverrides([
      "features.search=true",
      "features.limit = 3",
      'label="key=value"',
      "items=[1,false]",
      "style='short'",
      "summary=auto",
      "forced_login_method=chatgpt",
      'model_provider="openai"',
    ]),
    {
      features: { search: true, limit: 3 },
      label: "key=value",
      items: [1, false],
      style: "short",
      summary: "auto",
      forced_login_method: "chatgpt",
      model_provider: "openai",
    },
  );
  for (const bad of [
    "bad",
    "=value",
    "a..b=true",
    "a.__proto__.inject=true",
    "constructor.prototype.x=1",
    'sandbox_mode="danger-full-access"',
    "forced_login_method=api",
    "model_provider=local",
    "mcp_servers.swarm_board.command=other",
    "approval_policy=on-request",
    "model_providers.openai.base_url=other",
  ])
    assert.throws(() => parseCodexConfigOverrides([bad]), /Codex/);
  assert.throws(() => parseCodexConfigOverrides(["features=false", "features.a=true"]), /Conflicting/);
});

test("Codex v2 threads isolate prompts, cwd, MCP approvals, provider and read-only probes", () => {
  const cfg = loadConfig();
  cfg.runtimes.codex.config_overrides = ["features.test=true", "model_reasoning_effort=low"];
  const t = { agent: "dev", cwd: "/with space", swarmDir: '/path/"quote"', spec: cfg.models["astra-xhigh"] };
  const common = {
    cwd: t.cwd,
    model: t.spec.slug,
    modelProvider: "openai",
    approvalPolicy: "never",
    sandbox: "workspace-write",
  };
  const config = {
    features: { test: true },
    forced_login_method: "chatgpt",
    model_provider: "openai",
    model_reasoning_effort: "xhigh",
  };
  const worker = {
    ...common,
    developerInstructions: rolePrompt(cfg, t),
    config: {
      ...config,
      mcp_servers: {
        swarm_board: {
          command: process.execPath,
          args: [cfg.cliBundle, "mcp-worker", "--swarm-dir", t.swarmDir, "--agent", "dev"],
          default_tools_approval_mode: "approve",
          tools: Object.fromEntries(
            ["read_board", "post_message", "swarm_wait", "swarm"].map((name) => [
              name,
              { approval_mode: "approve" },
            ]),
          ),
        },
      },
    },
  };
  assert.deepEqual(buildCodexThreadRequest(cfg, t), {
    method: "thread/start",
    params: { ...worker, ephemeral: false },
  });
  for (const [key, method] of [
    ["resumeSessionId", "thread/resume"],
    ["forkSessionId", "thread/fork"],
  ])
    assert.deepEqual(buildCodexThreadRequest(cfg, { ...t, [key]: "abc" }), {
      method,
      params: { ...worker, threadId: "abc", excludeTurns: true },
    });
  assert.deepEqual(buildCodexThreadRequest(cfg, { ...t, readonly: true, resumeSessionId: "ignored" }), {
    method: "thread/start",
    params: { ...common, ephemeral: true, sandbox: "read-only", config },
  });
  assert.deepEqual(buildCodexTurnStartParams("abc", t, "hello\n🐝"), {
    threadId: "abc",
    model: t.spec.slug,
    cwd: t.cwd,
    approvalPolicy: "never",
    effort: "xhigh",
    input: [{ type: "text", text: "hello\n🐝", text_elements: [] }],
  });
  const noEffort = { ...t, spec: { ...t.spec, reasoning_effort: undefined } };
  assert.equal(buildCodexTurnStartParams("abc", noEffort, "").effort, null);
});

test("Claude structured events expose the session ID, tool summaries, thinking, text, retries and errors", () => {
  const init = reduceClaudeEvent({ type: "system", subtype: "init", session_id: "new" });
  assert.equal(init.session_id, "new");
  assert.deepEqual(init.events, []);
  assert.equal(reduceClaudeEvent({ type: "error", message: "unavailable" }).error, "unavailable");
  assert.equal(reduceClaudeEvent({ type: "assistant", error: "rate_limit" }).error, "rate_limit");
  assert.equal(reduceClaudeEvent({ type: "result", subtype: "error", errors: ["failed"] }).error, "failed");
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
test("Codex transcript includes completed items exactly once and reports streaming activity separately", () => {
  const reduce = reduceCodexAppServerNotification;
  assert.equal(reduce("thread/started", { thread: { id: "thread" } }).session_id, "thread");
  for (const method of [
    "item/started",
    "item/agentMessage/delta",
    "item/reasoning/summaryTextDelta",
    "item/mcpToolCall/progress",
  ]) {
    const r = reduce(method, { item: { type: "reasoning" }, delta: "draft" });
    assert(r.activity);
    assert.deepEqual(r.events, []);
  }
  const item = (fields: object) => reduce("item/completed", { item: fields });
  assert.deepEqual(item({ type: "reasoning", summary: [] }).events, []);
  for (const [fields, kind, text, title] of [
    [{ type: "reasoning", summary: ["a", "b"], content: ["ignore"] }, "thinking", "a\nb"],
    [{ type: "reasoning", summary: [], content: ["c"] }, "thinking", "c"],
    [{ type: "reasoning", text: "fallback" }, "thinking", "fallback"],
    [{ type: "commandExecution", command: "pwd", aggregatedOutput: "/tmp" }, "command", "pwd\n/tmp"],
    [{ type: "fileChange", changes: [{ path: "a" }] }, "file_change", '[{"path":"a"}]'],
    [{ type: "mcpToolCall", server: "board", tool: "read", arguments: {} }, "tool_use", "{}", "board.read"],
    [
      { type: "dynamicToolCall", namespace: "ns", tool: "tool", arguments: { n: 1 } },
      "tool_use",
      '{"n":1}',
      "ns.tool",
    ],
    [{ type: "webSearch", query: "test" }, "tool_use", "test", "web_search"],
    [{ type: "plan", text: "steps" }, "thinking", "steps", "Plan"],
    [{ type: "agentMessage", text: "answer" }, "text", "answer"],
  ] as const) {
    const r = item(fields);
    assert.equal(r.events.length, 1);
    assert.equal(r.events[0].kind, kind);
    assert.equal(r.events[0].text, text);
    assert.equal(r.events[0].title, title);
    if (kind === "text") assert.equal(r.text, text);
  }
});

test("Codex turns distinguish retry, failure, completion, interruption and structured quota details", () => {
  const reduce = reduceCodexAppServerNotification;
  const error = { message: "brief", additionalDetails: "detail" };
  const retry = reduce("error", { error, willRetry: true });
  assert.equal(retry.events[0].kind, "system");
  assert.equal(retry.events[0].title, "API retry");
  assert(!retry.error);
  const fatal = reduce("error", { error, willRetry: false });
  assert.equal(fatal.events[0].kind, "error");
  assert.equal(fatal.error, "brief detail");
  const quota = new RegExp(loadConfig().quota.pattern, "i");
  for (const codexErrorInfo of [
    "usageLimitExceeded",
    "rateLimitExceeded",
    { httpConnectionFailed: { httpStatusCode: 429 } },
  ]) {
    const r = reduce("turn/completed", { turn: { status: "failed", error: { ...error, codexErrorInfo } } });
    assert.equal(r.status, "failed");
    assert.match(r.error!, /brief detail/);
    assert.match(r.error!, quota);
  }
  assert.equal(reduce("turn/completed", { turn: { status: "completed" } }).status, "completed");
  assert.match(reduce("turn/completed", { turn: { status: "interrupted" } }).error!, /interrupted/);
});

test("all twelve versioned presets transmit every effort on fresh, resumed and forked turns", () => {
  const cfg = loadConfig();
  assert.equal(cfg.version, 2);
  assert.equal(Object.keys(cfg.models).length, 12);
  for (const [family, label] of Object.entries({
    opus: "Claude Opus 5.5",
    sonnet: "Claude Sonnet 5.5",
    fable: "Claude Fable 5.2",
    astra: "GPT-6.3 Astra",
  })) {
    for (const preset of ["medium", "high", "xhigh"]) {
      const alias = family + "-" + preset;
      const base = cfg.models[alias];
      assert.equal(base.slug, family === "astra" ? "gpt-6.3-astra" : family);
      assert.equal(
        base.display_name,
        label + " (" + { medium: "Medium", high: "High", xhigh: "XHigh" }[preset] + ")",
      );
      for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
        const { spec } = resolveModel(cfg, alias, undefined, effort);
        assert.equal(spec.reasoning_effort, effort);
        for (const session of [{}, { resumeSessionId: "old" }, { forkSessionId: "source" }]) {
          const t = { spec, ...session, agent: "dev", cwd: "/tmp", swarmDir: "/board" };
          if (family === "astra") {
            const request = buildCodexThreadRequest(cfg, t);
            assert(!("disabledPluginIds" in request.params));
            assert.deepEqual(Object.keys(request.params.config.mcp_servers!), ["swarm_board"]);
            assert.equal(request.params.config.model_reasoning_effort, effort);
            assert.equal(request.params.model, spec.slug);
            assert.equal(
              request.method,
              t.forkSessionId ? "thread/fork" : t.resumeSessionId ? "thread/resume" : "thread/start",
            );
            assert.equal(buildCodexTurnStartParams("thread", t, "prompt").effort, effort);
          } else {
            const options = buildClaudeSdkOptions(cfg, t);
            assert.equal(options.model, spec.slug);
            assert.equal(options.effort, effort);
            assert.equal(options.resume, t.forkSessionId || t.resumeSessionId);
            assert.equal(options.forkSession, t.forkSessionId ? true : undefined);
          }
        }
      }
    }
  }
});

function workerFixture(t: TestContext) {
  const { root, dir, workspace } = sandbox(t);
  const previous = process.env.SWARM_TEST_CONTROL;
  process.env.SWARM_TEST_CONTROL = root;
  t.after(() => {
    if (previous === undefined) delete process.env.SWARM_TEST_CONTROL;
    else process.env.SWARM_TEST_CONTROL = previous;
  });
  const cfg = loadConfig();
  const bin = resolve(__dirname, "../test/fixtures/worker.cjs");
  cfg.runtimes.claude.bin = cfg.runtimes.codex.bin = bin;
  const turn = { agent: "dev", cwd: workspace, swarmDir: dir, prompt: "Check", timeoutMs: 3000 };
  return { cfg, turn, root };
}

test("Claude rethrows spawn and transcript callback failures after terminating the worker", async (t) => {
  const { cfg, turn, root } = workerFixture(t);
  writeFileSync(join(root, "dev.plan"), JSON.stringify({ gate: "never" }));
  for (const stage of ["spawn", "event"]) {
    const failure = new Error("failed at " + stage);
    let pid: number | undefined;
    await assert.rejects(
      execWorkerTurn(cfg, {
        ...turn,
        spec: cfg.models["opus-high"],
        onSpawn: (id) => {
          pid = id;
          if (stage === "spawn") throw failure;
        },
        onEvent: () => {
          throw failure;
        },
      }),
      (error) => error === failure,
    );
    assert(pid && !isPidAlive(pid));
  }
});

test("Claude validates the final SDK arguments and preserves stderr on unexpected exit", async (t) => {
  const { cfg, turn, root } = workerFixture(t);
  const request = { ...turn, spec: cfg.models["opus-high"] };
  cfg.runtimes.claude.forbidden_args.push("--model");
  const blocked = await execWorkerTurn(cfg, { ...request, onSpawn: () => assert.fail("should not spawn") });
  assert(!blocked.ok);
  assert.match(blocked.error!, /Forbidden claude flag: --model/);
  cfg.runtimes.claude.forbidden_args.pop();
  writeFileSync(join(root, "dev.plan"), JSON.stringify({ crashServer: true, child: true }));
  const crash = await execWorkerTurn(cfg, request);
  assert(!crash.ok && !crash.timedOut);
  assert.equal(crash.error, "fixture crashed mid-turn");
  assert(!isPidAlive(Number(readFileSync(join(root, "dev.child"), "utf8"))));
});

test("standalone Codex turns close their temporary server and never publish it as a worker PID", async (t) => {
  const { cfg, turn, root } = workerFixture(t);
  const result = await execWorkerTurn(cfg, {
    ...turn,
    spec: cfg.models["astra-high"],
    onSpawn: () => assert.fail("Worker cannot own a server PID"),
  });
  assert(result.ok, result.error);
  assert.equal(result.text, "dev completed the request");
  const call = JSON.parse(readFileSync(join(root, "dev.calls"), "utf8"));
  assert.equal(result.session_id, call.threadId);
  assert(!isPidAlive(call.serverPid));
});
