import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { appendTranscript, BoardStore, mutateMembersDoc, readMembersDoc, readTranscript } from "../src/board_store";
import { atomicWriteJson, isPidAlive, sleep } from "../src/fsx";
import { closeSwarm } from "../src/swarm_ops";
import { bin, sandbox } from "./fixture";

async function until<T>(label: string, read: () => T): Promise<NonNullable<T>> {
  const deadline = Date.now() + 6000;
  do {
    const value = read();
    if (value) return value;
    await sleep(20);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for " + label);
}
async function rig(
  t: TestContext,
  options: { stall?: number; idle?: number; limit?: number; timeout?: number } = {},
) {
  // Register shutdown before sandbox() registers deletion (node:test runs after hooks FIFO).
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => {
    await stop?.();
  });
  const s = sandbox(t, true);
  const { dir, root, roster } = s;
  const control = join(root, "control");
  mkdirSync(control);
  const models = JSON.parse(readFileSync(resolve(__dirname, "../../models.json"), "utf8"));
  Object.assign(models.timeouts, {
    idle_stall_ms: options.stall ?? 10000,
    daemon_idle_exit_ms: options.idle ?? 30000,
    worker_turn_ms: options.timeout ?? 10000,
  });
  if (options.limit) {
    models.concurrency.per_runtime.claude = options.limit;
    models.concurrency.per_runtime.codex = options.limit;
  }
  const file = join(root, "models.json");
  atomicWriteJson(file, models);
  const mock = resolve(__dirname, "../test/fixtures/worker.cjs");
  const env = {
    ...process.env,
    SWARM_CLAUDE_BIN: mock,
    SWARM_CODEX_BIN: mock,
    SWARM_MODELS_FILE: file,
    SWARM_TEST_CONTROL: control,
    ANTHROPIC_API_KEY: "test-only",
    OPENAI_API_KEY: "test-only",
  };
  function cli(cmd: string, ...args: string[]) {
    const out = execFileSync(bin, [cmd, "--swarm-dir", dir, ...args], {
      env,
      encoding: "utf8",
      timeout: 10000,
    });
    return out.trim() ? JSON.parse(out) : null;
  }
  stop = async () => {
    if (readMembersDoc(dir).status !== "closed") await closeSwarm({ swarmDir: dir });
    await until("daemon exit", () => !readMembersDoc(dir).daemon_pid);
  };
  const rpc = () => {
    const file = join(control, "rpc.jsonl");
    return existsSync(file)
      ? readFileSync(file, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  };
  const calls = (
    name: string,
  ): {
    args: string[];
    prompt: string;
    cwd: string;
    id: string;
    leaked: boolean;
    pid: number;
    method: string;
    threadId: string;
    sourceThreadId: string | null;
    serverPid: number;
    model: string;
    effort: string;
    resumed: string | null;
    forked: boolean;
    strictMcp: boolean;
    settingSources: string;
    permissionMode: string;
    permissionApproved: boolean | null;
    rolePrompt?: string;
    promptSnapshot?: boolean;
    permissionMessage?: string;
    permissionInput?: unknown;
    config: { mcp_servers?: { swarm_board: { args: string[] } } };
  }[] => {
    const file = join(control, name + ".calls");
    return existsSync(file)
      ? readFileSync(file, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  };
  const plan = (name: string, p: object) => atomicWriteJson(join(control, name + ".plan"), p);
  const release = (key: string) => writeFileSync(join(control, key), "");
  const waiting = (name: string, turn = 1) =>
    until(name + " waiting after turn " + turn, () => {
      const m = roster()[name];
      return m?.status === "waiting" && (m.turns ?? 0) >= turn && m.claimed_seq === undefined ? m : null;
    });
  const manageCli = (payload: object, agent = "coordinator") => {
    const file = join(control, "manage.json");
    atomicWriteJson(file, payload);
    return cli("manage", "--agent", agent, "--payload-file", file);
  };
  return {
    ...s,
    env,
    cli,
    calls,
    rpc,
    plan,
    release,
    waiting,
    manageCli,
    control,
    board: new BoardStore(dir),
  };
}

test("CLI starts one daemon, workers run concurrently, P2P MCP wakes persisted sessions and model changes resume", async (t) => {
  const r = await rig(t);
  for (const [name, model] of [
    ["alice", "opus"],
    ["bob", "astra"],
  ]) {
    r.plan(name, { gate: "begin" });
    r.manageCli({ action: "add", name, model, brief: "Investigate initial assignment", workspace: "share" });
  }
  await until("both live CLIs before release", () => r.calls("alice").length && r.calls("bob").length);
  assert.deepEqual(readdirSync(join(r.dir, "scratch")), []);
  assert.equal(r.roster().alice.active_pid, r.calls("alice")[0].pid);
  assert.equal(r.cli("ensure-daemon").started, false);
  r.cli("daemon"); // foreground duplicate exits while original stays alive
  r.release("begin");
  for (const name of ["alice", "bob"]) {
    const m = await r.waiting(name);
    assert.equal(m.session_id, r.calls(name)[0].id);
    assert.equal(m.session_runtime, name === "alice" ? "claude" : "codex");
    assert.equal(r.calls(name)[0].leaked, false);
    assert.equal(r.calls(name)[0].cwd, m.worktree_path);
    assert.deepEqual(
      readTranscript(r.dir, name).map((e) => e.kind),
      ["system", "prompt", "thinking", "text", "system"],
    );
    assert(!r.board.readAll().some((msg) => msg.agent === name));
  }
  assert(!r.roster().monitor);
  r.manageCli({ action: "channel", op: "create", channel: "team" });
  r.plan("alice", { post: "@bob check the peer request" });
  r.cli(
    "post",
    "--agent",
    "coordinator",
    "--text",
    "@alice contact your peer",
    "--wake",
    "--channel",
    "team",
  );
  await r.waiting("alice", 2);
  await r.waiting("bob", 2);
  const alice = r.calls("alice"),
    bob = r.calls("bob");
  assert(alice[1].args.includes("--resume=" + alice[0].id));
  assert.equal(alice[1].resumed, alice[0].id);
  assert.equal(alice[1].id, alice[0].id);
  for (const call of alice) {
    assert.equal(call.strictMcp, false);
    assert.equal(call.settingSources, "user,project,local");
    assert.equal(call.permissionMode, "acceptEdits");
    assert(call.args.includes("--permission-prompt-tool=stdio"));
    assert(call.args.includes("--setting-sources=user,project,local"));
    assert(call.args.includes("--effort=high"));
    assert(!call.args.includes("-p"));
    const config = JSON.parse(call.args[call.args.indexOf("--mcp-config") + 1]);
    assert.deepEqual(Object.keys(config.mcpServers), ["swarm_board"]);
    assert.equal(config.mcpServers.swarm_board.command, process.execPath);
  }
  assert.equal(bob[1].method, "thread/resume");
  assert.equal(bob[1].threadId, bob[0].id);
  assert.equal(bob[1].serverPid, bob[0].serverPid);
  assert.match(bob[1].prompt, /check the peer request/);
  assert(!bob[1].prompt.includes("Assignment:"));
  assert.equal(r.board.readAll().filter((m) => m.agent === "alice").length, 1);
  r.manageCli({ action: "model", name: "bob", model: "astra-xhigh" });
  await r.waiting("bob", 3);
  assert.equal(r.calls("bob")[2].effort, "xhigh");
  assert.match(r.calls("bob")[2].prompt, /switched to GPT-6\.3 Astra \(XHigh\)/);
  r.manageCli({ action: "model", name: "bob", model: "sonnet", effort: "max" });
  await r.waiting("bob", 4);
  const switched = r.calls("bob")[3];
  assert(switched.args.includes("--input-format") && !switched.resumed);
  assert(switched.args.includes("--effort=max"));
  assert.match(switched.prompt, /Recent transcript:[\s\S]*bob completed the request/);
  assert.deepEqual(readdirSync(join(r.dir, "scratch")), []);
});

test("Claude SDK approves user plugin tools and redirects questions on a fork", async (t) => {
  const r = await rig(t);
  r.plan("dev", { requestPermissionTool: "mcp__user_plugin__do_thing" });
  r.manageCli({ action: "add", name: "dev", model: "opus", brief: "Check plugin" });
  const source = await r.waiting("dev");
  assert.equal(source.error, null);
  const call = r.calls("dev")[0];
  assert.equal(call.permissionApproved, true);
  assert.deepEqual(call.permissionInput, { value: "test input" });
  r.plan("copy", { requestPermissionTool: "AskUserQuestion" });
  r.manageCli({ action: "add", name: "copy", model: "opus", fork: "dev", brief: "Ask a question" });
  const copy = await r.waiting("copy");
  assert.equal(copy.error, null);
  const fork = r.calls("copy")[0];
  assert.equal(fork.permissionApproved, false);
  assert.match(fork.permissionMessage!, /post_message.*@coordinator/);
  assert.equal(fork.resumed, source.session_id);
  assert(fork.forked && fork.args.includes("--fork-session"));
  assert.notEqual(copy.session_id, source.session_id);
});

test("quiet working task cannot emit synthetic stalls and kill cleans up after termination", async (t) => {
  const r = await rig(t, { stall: 180 });
  r.plan("slow", { gate: "never", child: true });
  r.manageCli({ action: "add", name: "slow", model: "opus", workspace: "share", brief: "Long running" });
  const child = await until("grandchild pid", () =>
    existsSync(join(r.control, "slow.child")) ? +readFileSync(join(r.control, "slow.child"), "utf8") : null,
  );
  const worker = r.roster().slow;
  await sleep(320);
  assert(!r.roster().monitor);
  assert(!r.board.readAll().some((m) => m.text.includes("[stall]")));
  r.manageCli({ action: "kill", name: "slow" });
  await until("whole process group terminated", () => !isPidAlive(child) && !isPidAlive(worker.active_pid));
  await until("cleanup", () => !existsSync(worker.worktree_path!));
  assert.equal(r.roster().slow.status, "killed");
});

for (const model of ["astra", "opus"]) {
  test(`${model} pauses on quota, retries a rejected fork once and retains sessions on failure`, async (t) => {
    const r = await rig(t);
    r.plan("dev", { quota: true });
    r.manageCli({ action: "add", name: "dev", model, brief: "Resolve quota" });
    const paused = await r.waiting("dev");
    assert(paused.quota_paused_at);
    assert(paused.error);
    for (const channel of ["hidden", "review"]) r.manageCli({ action: "channel", op: "create", channel });
    r.cli("post", "--agent", "coordinator", "--channel", "hidden", "--text", "invisible");
    await sleep(500);
    assert.equal(r.calls("dev").length, 1);
    r.cli("post", "--agent", "coordinator", "--text", "continue");
    const src = await r.waiting("dev", 2);
    assert.match(r.calls("dev")[1].prompt, /Resolve quota/);
    assert.equal(r.calls("dev").length, 2);
    assert.equal(src.quota_paused_at, undefined);
    r.plan("copy", { rejectSession: true });
    r.manageCli({ action: "add", name: "copy", model, brief: "Continue", fork: "dev" });
    await r.waiting("copy");
    const calls = r.calls("copy");
    assert.equal(calls.length, 2);
    if (model === "astra") {
      assert.equal(calls[0].method, "thread/fork");
      assert.equal(calls[0].sourceThreadId, src.session_id);
      assert.equal(calls[1].method, "thread/start");
    } else {
      assert.equal(paused.error, "429 rate limit");
      assert(calls[0].forked);
      assert.equal(calls[0].resumed, src.session_id);
      assert(!calls[1].forked && !calls[1].resumed);
    }
    assert.match(calls[1].prompt, /dev completed the request/);
    r.plan("copy", { fail: true });
    r.cli("post", "--agent", "coordinator", "--text", "@copy try again", "--channel", "review");
    const failed = await r.waiting("copy", 2);
    assert.match(failed.error!, /fixture failure/);
    assert.equal(
      readTranscript(r.dir, "copy").filter((e) => e.turn === 2 && e.text.includes("fixture failure")).length,
      1,
    );
    assert.equal(r.calls("copy").length, 3);
    assert.equal(failed.session_id, calls[1].id);
    assert.equal(failed.last_read_seq, failed.delivered_seq);
    assert.equal(failed.retry_after_seq, r.board.headSeq());
    assert.doesNotMatch(readFileSync(join(r.dir, "members.json"), "utf8"), /retry_after_seq/);
    assert(!r.board.readAll().some((m) => m.text.includes("fixture failure")));
    r.plan("copy", {});
    r.cli("post", "--agent", "coordinator", "--text", "ordinary board update");
    await sleep(550);
    assert.equal(r.calls("copy").length, 3);
    r.cli("post", "--agent", "coordinator", "--text", "@copy recover", "--channel", "review");
    const recovered = await r.waiting("copy", 3);
    assert.equal(recovered.delivered_seq, r.board.headSeq());
    assert.equal(recovered.retry_after_seq, undefined);
    assert.match(
      r.calls("copy")[3].prompt,
      /@copy try again[\s\S]+ordinary board update[\s\S]+@copy recover/,
    );
    assert.equal(r.board.readAll().at(-1)!.channel, "review");
  });
}

test("runtime limit holds a queued worker, idle exit stops workers and post --wake restarts the daemon", async (t) => {
  const r = await rig(t, { limit: 1, idle: 350 });
  for (const name of ["one", "two"]) {
    r.plan(name, { gate: "continue" });
    r.manage({ action: "add", name, brief: "Check limit" });
  }
  r.cli("ensure-daemon");
  await until("first entered gate", () => r.calls("one").length);
  assert.equal(r.calls("two").length, 0);
  assert.equal(r.roster().two.status, "waiting");
  r.release("continue");
  await r.waiting("two");
  await until("idle exit", () => !readMembersDoc(r.dir).daemon_pid);
  assert.equal(r.roster().one.status, "stopped");
  assert.equal(r.roster().two.status, "stopped");
  r.cli("post", "--agent", "coordinator", "--text", "@one resume", "--wake");
  await r.waiting("one", 2);
  assert(r.calls("one")[1].args.includes("--resume=" + r.calls("one")[0].id));
});

test("MCP supports framed UTF-8 and newline JSON-RPC and publishes exactly four tools", async (t) => {
  const r = await rig(t);
  r.manage({ action: "add", name: "framed", brief: "Test framing" });
  const args = ["mcp-worker", "--swarm-dir", r.dir, "--agent", "framed"];
  for (const framed of [false, true]) {
    const msgs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "post_message", arguments: { text: "您好 🐝" } },
      },
    ]
      .map((m) => JSON.stringify(m))
      .map((s) => (framed ? "Content-Length: " + Buffer.byteLength(s) + "\r\n\r\n" + s : s + "\n"));
    const raw = execFileSync(bin, args, { input: msgs.join(""), encoding: "utf8", env: r.env });
    const replies = raw
      .split(framed ? /Content-Length: \d+\r\n\r\n/ : "\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.deepEqual(
      replies.map((m) => m.id),
      [1, 2, 3],
    );
    assert.deepEqual(
      replies[1].result.tools.map((s: { name: string }) => s.name),
      ["post_message", "read_board", "swarm_wait", "swarm"],
    );
    for (const tool of replies[1].result.tools) {
      assert.deepEqual(tool.annotations, {
        readOnlyHint: ["read_board", "swarm_wait"].includes(tool.name),
        destructiveHint: tool.name === "swarm",
        openWorldHint: false,
      });
    }
    assert.equal(replies[2].result.structuredContent.status, "posted");
    assert.equal(r.board.readAll().at(-1)!.text, "您好 🐝");
  }
  const report = r.cli("doctor", "--no-probe", "--json");
  assert(report.ok);
  assert.equal(report.checks.length, 5);
  assert.equal(r.rpc().length, 0);
  const cfg = JSON.parse(readFileSync(r.env.SWARM_MODELS_FILE, "utf8"));
  cfg.models.other = { ...cfg.models["astra-high"], slug: "other" };
  atomicWriteJson(r.env.SWARM_MODELS_FILE, cfg);
  assert(r.cli("doctor", "--json").checks.every((c: { ok: boolean }) => c.ok));
  const claude = r.calls("doctor").filter((c) => !c.serverPid);
  assert.deepEqual(claude.map((c) => c.model).sort(), ["fable", "opus", "sonnet"]);
  for (const probe of claude) {
    assert.equal(probe.prompt, "Reply OK without using tools.");
    assert.equal(probe.permissionMode, "plan");
    assert.equal(probe.settingSources, "user,project,local");
    assert(probe.args.includes("--no-session-persistence"));
    assert(probe.args.includes("--permission-prompts=none"));
    assert(!probe.args.includes("--mcp-config"));
    assert(!probe.resumed && !probe.forked && !probe.strictMcp && !probe.leaked);
    assert(!isPidAlive(probe.pid));
  }
  const probes = r.calls("doctor").filter((c) => c.serverPid);
  assert.equal(probes.length, 2);
  assert.equal(probes[0].serverPid, probes[1].serverPid);
  assert(!isPidAlive(probes[0].serverPid));
  assert(probes.every((c) => !c.leaked && !c.config.mcp_servers));
  for (const { params } of r.rpc().filter((m) => m.method === "thread/start")) {
    assert.equal(params.sandbox, "read-only");
    assert.equal(params.ephemeral, true);
  }
});
test("concurrent CLI writers preserve consecutive sequences, cursors and board head", async (t) => {
  const r = await rig(t);
  await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      promisify(execFile)(
        bin,
        ["post", "--swarm-dir", r.dir, "--agent", "coordinator", "--text", "note " + i],
        {
          env: r.env,
        },
      ),
    ),
  );
  assert.deepEqual(
    r.board.readAll().map((m) => m.seq),
    Array.from({ length: 12 }, (_, i) => i + 1),
  );
  assert.equal(r.roster().coordinator.last_read_seq, 12);
  assert.equal(r.board.headSeq(), 12);
});
test("messages arriving during a turn survive turn completion and appear in the next delta exactly once", async (t) => {
  const r = await rig(t);
  r.plan("reader", { gate: "release" });
  r.manageCli({ action: "add", name: "reader", brief: "Check inbox" });
  await until("first prompt", () => r.calls("reader").length);
  r.cli("post", "--agent", "coordinator", "--text", "@reader second request");
  r.release("release");
  await r.waiting("reader", 2);
  const calls = r.calls("reader");
  assert.equal(calls.length, 2);
  assert.match(calls[1].prompt, /second request/);
  assert(!calls[1].prompt.includes("Check inbox"));
});
test("worker timeout terminates the child and leaves a visible error; close waits for daemon shutdown", async (t) => {
  const r = await rig(t, { timeout: 320 });
  r.plan("slow", { gate: "never", child: true });
  r.manageCli({ action: "add", name: "slow", brief: "Check timeout" });
  const m = await r.waiting("slow");
  assert.match(m.error!, /timed out/);
  assert.equal(m.active_pid, null);
  assert(!isPidAlive(r.calls("slow")[0].pid));
  const child = Number(readFileSync(join(r.control, "slow.child"), "utf8"));
  await until("timed-out grandchild exit", () => !isPidAlive(child));
  r.cli("close");
  const doc = readMembersDoc(r.dir);
  assert.equal(doc.status, "closed");
  assert.equal(doc.daemon_pid, null);
  assert(!existsSync(join(r.dir, "daemon.lock")));
});
test("SIGTERM stops an active daemon, releases its lock and leaves interrupted work available", async (t) => {
  const r = await rig(t);
  r.plan("active", { gate: "hold", child: true });
  r.manageCli({ action: "add", name: "active", brief: "Interrupt me" });
  const child = await until("running grandchild", () =>
    existsSync(join(r.control, "active.child"))
      ? Number(readFileSync(join(r.control, "active.child"), "utf8"))
      : null,
  );
  assert(isPidAlive(child));
  process.kill(readMembersDoc(r.dir).daemon_pid!, "SIGTERM");
  await until("stopped worker", () => r.roster().active.status === "stopped");
  assert.equal(readMembersDoc(r.dir).daemon_pid, null);
  assert(!isPidAlive(r.calls("active")[0].pid));
  await until("interrupted grandchild exit", () => !isPidAlive(child));
  r.release("hold");
  r.cli("ensure-daemon");
  await r.waiting("active", 2);
  assert.match(r.calls("active")[1].prompt, /Interrupt me/);
});

test("a failed worker waiting on anything cannot wake itself with its own error notice", async (t) => {
  const r = await rig(t);
  r.manage({ action: "add", name: "listener", brief: "Listen" });
  mutateMembersDoc(r.dir, (d) => {
    d.members.listener.wake_mode = "anything";
  });
  r.plan("listener", { fail: true });
  r.cli("ensure-daemon");
  await r.waiting("listener");
  await sleep(300);
  assert.equal(r.calls("listener").length, 1);
  assert.equal(r.roster().listener.status, "waiting");
  assert.match(r.roster().listener.error!, /failure/);
  assert.equal(r.board.readAll().length, 1);
});

test("workers refuse stored API-key logins before inference", async (t) => {
  const r = await rig(t);
  r.release("key-login");
  for (const model of ["opus", "astra"]) {
    r.manageCli({ action: "add", name: model, model, brief: "Check" });
    assert.match((await r.waiting(model)).error!, /subscription login/);
    assert.equal(r.calls(model).length, 0);
  }
});

test("worker MCP passes effort aliases to helpers, guards active workers and preserves wake mode", async (t) => {
  const r = await rig(t);
  r.manageCli({ action: "add", name: "parent", brief: "Delegate" });
  await r.waiting("parent");
  function call(name: string, args: object) {
    const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
    return JSON.parse(
      execFileSync(bin, ["mcp-worker", "--swarm-dir", r.dir, "--agent", "parent"], {
        input: JSON.stringify(request) + "\n",
        encoding: "utf8",
        env: r.env,
      }),
    ).result;
  }
  for (const invalid of [{ tasks: [null] }, { n: "2" }, { effort: 1 }])
    assert(call("swarm", { action: "add", name: "bad", brief: "bad", ...invalid }).isError);
  assert(call("swarm_wait", { wake_mode: "bad", park: true }).isError);
  assert(call("read_board", { limit: -1 }).isError);
  r.plan("kid", { gate: "go" });
  const add = call("swarm", {
    action: "add",
    name: "kid",
    brief: "read",
    model: "astra",
    reasoning_effort: "low",
  });
  assert.equal(add.structuredContent.status, "added");
  assert.equal(r.roster().kid.reasoning_effort, "low");
  await until("kid running", () => r.calls("kid").length);
  assert.equal(r.calls("kid")[0].effort, "low");
  assert(call("swarm", { action: "model", name: "kid", effort: "max" }).isError);
  r.release("go");
  await r.waiting("kid");
  assert(!call("swarm", { action: "model", name: "kid", effort: "max" }).isError);
  await r.waiting("kid", 2);
  assert.equal(r.calls("kid")[1].effort, "max");
  const read = call("read_board", { since: 0 });
  assert.match(
    call("swarm_wait", { since: read.structuredContent.head, mentions_only: false }).content[0].text,
    /Waiting for any post/,
  );
  assert.equal(r.roster().parent.wake_mode, "anything");
  r.cli("post", "--agent", "user", "--text", "no mention", "--wake");
  await r.waiting("parent", 2);
  assert.match(r.calls("parent")[1].prompt, /no mention/);
});

test("concurrent Codex workers share one server, isolate worktrees and MCP posts, resume and fork", async (t) => {
  const r = await rig(t);
  for (const name of ["first", "second"]) {
    r.plan(name, { gate: "start", post: "MCP from " + name });
    r.manage({ action: "add", name, model: "astra", workspace: "share", brief: "Inspect " + name });
  }
  r.cli("ensure-daemon");
  await until("concurrent Codex turns", () => r.calls("first").length && r.calls("second").length);
  const [a, b] = [r.calls("first")[0], r.calls("second")[0]];
  assert.equal(a.serverPid, b.serverPid);
  assert.equal(readMembersDoc(r.dir).codex_server_pid, a.serverPid);
  assert(isPidAlive(a.serverPid));
  assert.notEqual(a.threadId, b.threadId);
  assert.notEqual(a.cwd, b.cwd);
  const startup = r.rpc();
  assert.deepEqual(
    startup.slice(0, 3).map((m) => m.method),
    ["initialize", "initialized", "account/read"],
  );
  assert.deepEqual(startup[0].params, {
    clientInfo: { name: "triad-swarm", title: "Triad Swarm", version: "1.0.0" },
    capabilities: { experimentalApi: false, requestAttestation: false },
  });
  assert.deepEqual(startup[2].params, { refreshToken: false });
  assert.equal(startup.filter((m) => m.method === "initialize").length, 1);
  for (const [name, call] of [
    ["first", a],
    ["second", b],
  ] as const) {
    assert.equal(call.method, "thread/start");
    assert.equal(call.cwd, r.roster()[name].worktree_path);
    assert.equal(call.config.mcp_servers?.swarm_board.args.at(-1), name);
    assert.equal(r.roster()[name].active_pid, null);
    assert(!call.leaked);
    await until("live activity", () => r.roster()[name].activity === "Drafting response");
  }
  r.release("start");
  for (const name of ["first", "second"]) {
    const member = await r.waiting(name);
    assert.equal(member.session_id, r.calls(name)[0].threadId);
    assert(r.board.readAll().some((m) => m.agent === name && m.text === "MCP from " + name));
    assert.deepEqual(
      readTranscript(r.dir, name).map((e) => e.kind),
      ["system", "prompt", "thinking", "text", "system"],
    );
    r.plan(name, {});
  }
  assert.equal(r.rpc().filter((m) => m.method === "thread/unsubscribe").length, 2);
  r.cli("post", "--agent", "coordinator", "--text", "@first @second continue");
  for (const name of ["first", "second"]) {
    const member = await r.waiting(name, 2);
    const [start, resumed] = r.calls(name);
    assert.equal(resumed.method, "thread/resume");
    assert.equal(resumed.serverPid, a.serverPid);
    assert.equal(resumed.threadId, start.threadId);
    assert.equal(member.session_id, start.threadId);
    assert.equal(resumed.cwd, start.cwd);
    assert(!resumed.prompt.includes("Assignment:"));
  }
  r.manageCli({
    action: "add",
    name: "copy",
    model: "astra",
    brief: "Continue",
    fork: "first",
    workspace: "share",
  });
  const copy = await r.waiting("copy");
  const fork = r.calls("copy")[0];
  assert.equal(fork.method, "thread/fork");
  assert.equal(fork.sourceThreadId, a.threadId);
  assert.equal(fork.serverPid, a.serverPid);
  assert.equal(fork.cwd, copy.worktree_path);
  assert.equal(fork.config.mcp_servers?.swarm_board.args.at(-1), "copy");
  assert.notEqual(fork.threadId, a.threadId);
  assert.equal(copy.session_id, fork.threadId);
  assert.equal(r.rpc().filter((m) => m.method === "thread/unsubscribe").length, 5);
});

for (const ignoreInterrupt of [false, true]) {
  const behavior = ignoreInterrupt ? "ignores" : "honors";
  test(`kill isolates a Codex worker that ${behavior} its interrupt from its active sibling`, async (t) => {
    const r = await rig(t);
    for (const name of ["target", "sibling"]) {
      r.plan(name, { gate: "hold", child: name === "target", ignoreInterrupt });
      r.manage({ action: "add", name, model: "astra", workspace: "share", brief: "Wait" });
    }
    r.cli("ensure-daemon");
    const childFile = join(r.control, "target.child");
    await until("both workers running", () => existsSync(childFile) && r.calls("sibling").length);
    const child = Number(readFileSync(childFile, "utf8"));
    const target = r.calls("target")[0];
    const sibling = r.calls("sibling")[0];
    assert.equal(target.serverPid, sibling.serverPid);
    assert.equal(r.roster().target.active_pid, null);
    r.manageCli({ action: "kill", name: "target" });
    await until("target unsubscribed", () => r.rpc().some((m) => m.method === "thread/unsubscribe"));
    await until("target child terminated", () => !isPidAlive(child));
    assert.deepEqual(
      r
        .rpc()
        .filter((m) => m.method === "turn/interrupt" || m.method === "thread/unsubscribe")
        .map((m) => [m.method, m.params.threadId]),
      [
        ["turn/interrupt", target.threadId],
        ["thread/unsubscribe", target.threadId],
      ],
    );
    assert(!existsSync(target.cwd));
    assert.equal(r.roster().target.status, "killed");
    assert.equal(r.roster().sibling.status, "working");
    assert(isPidAlive(sibling.serverPid));
    r.release("hold");
    assert.equal((await r.waiting("sibling")).session_id, sibling.threadId);
    assert(readTranscript(r.dir, "sibling").some((e) => e.text.includes("completed")));
    assert(!r.board.readAll().some((m) => m.agent === "target"));
    assert.equal(readMembersDoc(r.dir).codex_server_pid, sibling.serverPid);
  });
}

test("Codex timeout interrupts, unsubscribes and keeps the healthy server until close", async (t) => {
  const r = await rig(t, { timeout: 600 });
  r.plan("slow", { gate: "hold" });
  r.manageCli({ action: "add", name: "slow", model: "astra", brief: "Wait" });
  assert.match((await r.waiting("slow")).error!, /timed out/);
  const call = r.calls("slow")[0];
  assert.deepEqual(
    r
      .rpc()
      .slice(-2)
      .map((m) => m.method),
    ["turn/interrupt", "thread/unsubscribe"],
  );
  assert(isPidAlive(call.serverPid));
  r.cli("close");
  assert(!isPidAlive(call.serverPid));
  assert.equal(readMembersDoc(r.dir).codex_server_pid, null);
});

test("a wedged Codex turn resets the process after interrupt grace, then the next turn succeeds", async (t) => {
  const r = await rig(t, { timeout: 650 });
  r.plan("stuck", { gate: "never", ignoreInterrupt: true });
  r.manageCli({ action: "add", name: "stuck", model: "astra", brief: "Wait" });
  assert.match((await r.waiting("stuck")).error!, /timed out/);
  const pid = r.calls("stuck")[0].serverPid;
  await until("wedged server exit", () => !isPidAlive(pid) && !readMembersDoc(r.dir).codex_server_pid);
  assert(r.rpc().some((m) => m.method === "turn/interrupt"));
  r.plan("stuck", {});
  r.cli("post", "--agent", "coordinator", "--text", "@stuck retry");
  assert.equal((await r.waiting("stuck", 2)).error, null);
  assert.notEqual(r.calls("stuck")[1].serverPid, pid);
});

test("Codex server exits on daemon idle and SIGTERM, preserving saved threads and pending work", async (t) => {
  const r = await rig(t, { idle: 500 });
  r.manageCli({ action: "add", name: "dev", model: "astra", brief: "Start" });
  const saved = (await r.waiting("dev")).session_id;
  await until("idle shutdown", () => !readMembersDoc(r.dir).daemon_pid);
  assert.equal(readMembersDoc(r.dir).codex_server_pid, null);
  assert(!isPidAlive(r.calls("dev")[0].serverPid));
  r.plan("dev", { gate: "hold" });
  r.cli("post", "--agent", "coordinator", "--text", "@dev pending request", "--wake");
  await until("resumed turn", () => r.calls("dev").length === 2);
  const active = r.calls("dev")[1];
  assert.equal(active.threadId, saved);
  process.kill(readMembersDoc(r.dir).daemon_pid!, "SIGTERM");
  await until("shutdown", () => !readMembersDoc(r.dir).daemon_pid);
  assert(!isPidAlive(active.serverPid));
  assert.equal(readMembersDoc(r.dir).codex_server_pid, null);
  assert.equal(r.roster().dev.status, "stopped");
  assert.deepEqual(
    r
      .rpc()
      .slice(-2)
      .map((m) => m.method),
    ["turn/interrupt", "thread/unsubscribe"],
  );
  r.release("hold");
  r.cli("ensure-daemon");
  assert.equal((await r.waiting("dev", 3)).session_id, saved);
  assert.match(r.calls("dev")[2].prompt, /pending request/);
});

test("Codex crash reports stderr, clears the PID and respawns to resume the last good thread", async (t) => {
  const r = await rig(t);
  r.manageCli({ action: "add", name: "dev", model: "astra", brief: "Start" });
  const saved = (await r.waiting("dev")).session_id;
  r.plan("dev", { crashServer: true, child: true });
  r.cli("post", "--agent", "coordinator", "--text", "@dev crash");
  const failed = await r.waiting("dev", 2);
  assert.match(failed.error!, /exited with 17.*fixture crashed mid-turn/);
  assert.equal(readMembersDoc(r.dir).codex_server_pid, null);
  const child = Number(readFileSync(join(r.control, "dev.child"), "utf8"));
  await until("crash cleanup", () => !isPidAlive(child));
  assert.equal(failed.session_id, saved);
  r.plan("dev", { retry: true });
  r.cli("post", "--agent", "coordinator", "--text", "@dev recover");
  const recovered = await r.waiting("dev", 3);
  const [first, crash, next] = r.calls("dev");
  assert.equal(crash.serverPid, first.serverPid);
  assert.notEqual(next.serverPid, first.serverPid);
  assert.equal(next.threadId, saved);
  assert.equal(next.method, "thread/resume");
  assert.equal(recovered.error, null);
  assert.equal(recovered.quota_paused_at, undefined);
  assert(readTranscript(r.dir, "dev").some((e) => e.title === "API retry"));
});

test("Codex account/read enforces subscription even after a successful login pre-check", async (t) => {
  const r = await rig(t);
  r.release("key-account");
  r.manageCli({ action: "add", name: "dev", model: "astra", brief: "Check" });
  assert.match((await r.waiting("dev")).error!, /codex requires a subscription login/);
  assert.equal(r.calls("dev").length, 0);
  assert.equal(readMembersDoc(r.dir).codex_server_pid, null);
  assert.deepEqual(
    r.rpc().map((m) => m.method),
    ["initialize", "initialized", "account/read"],
  );
});

test("Codex replies to interactive server requests without granting permissions", async (t) => {
  const r = await rig(t);
  const expected = {
    "item/commandExecution/requestApproval": { decision: "decline" },
    "item/fileChange/requestApproval": { decision: "decline" },
    "item/permissions/requestApproval": { permissions: {}, scope: "turn" },
    "mcpServer/elicitation/request": { action: "decline", content: null, _meta: null },
    "item/tool/requestUserInput": { answers: {} },
    applyPatchApproval: { decision: "denied" },
    execCommandApproval: { decision: "denied" },
  };
  r.plan("dev", { requests: [...Object.keys(expected), "unknown/request"] });
  r.manageCli({ action: "add", name: "dev", model: "astra", brief: "Check" });
  assert.equal((await r.waiting("dev")).error, null);
  const replies = r.rpc().filter((m) => !m.method);
  assert.deepEqual(
    replies.slice(0, -1).map((m) => m.result),
    Object.values(expected),
  );
  assert.deepEqual(replies.at(-1).error, {
    code: -32601,
    message: "Non-interactive worker cannot handle interactive request",
  });
});

test("startup recovery and close without a daemon reap an orphaned Codex process", async (t) => {
  for (const action of ["ensure-daemon", "close"]) {
    const r = await rig(t);
    const child = spawn(r.env.SWARM_CODEX_BIN, ["app-server", "--listen", "stdio://"], {
      env: r.env,
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    try {
      const pid = child.pid!;
      assert(isPidAlive(pid));
      mutateMembersDoc(r.dir, (d) => {
        d.codex_server_pid = pid;
      });
      r.cli(action);
      await until("orphan reaped", () => !isPidAlive(pid));
      assert.equal(readMembersDoc(r.dir).codex_server_pid, null);
    } finally {
      child.stdin.end();
    }
  }
});

for (const model of ["opus", "astra"]) {
  test(model + " successful park is terminal even if the provider tries to continue", async (t) => {
    const r = await rig(t);
    r.plan("sleeper", { park: 1 });
    r.manageCli({ action: "add", model, name: "sleeper", brief: "park" });
    const m = await r.waiting("sleeper");
    assert.equal(m.error, null);
    assert.equal(m.delivered_seq, 1);
    assert.equal(m.session_id, r.calls("sleeper")[0].id);
    assert.equal(r.board.headSeq(), 1);
    assert(readTranscript(r.dir, "sleeper").some((e) => e.text.includes("Parked by swarm_wait")));
    r.plan("sleeper", {});
    r.cli("post", "--agent", "coordinator", "--text", "@sleeper resume");
    await r.waiting("sleeper", 2);
    assert.equal(r.calls("sleeper").length, 2);
    assert.equal(r.board.headSeq(), 2);
  });
}
test("a failed claim stays gated across daemon restart and a model switch retries it once", async (t) => {
  const r = await rig(t);
  r.manageCli({ action: "add", name: "review", model: "astra", brief: "review" });
  await r.waiting("review");
  r.plan("review", { fail: true });
  r.cli("post", "--agent", "coordinator", "--text", "@review unfinished");
  assert.equal((await r.waiting("review", 2)).retry_after_seq, 2);
  process.kill(readMembersDoc(r.dir).daemon_pid!, "SIGTERM");
  await until("daemon exit", () => !readMembersDoc(r.dir).daemon_pid);
  r.plan("review", {});
  r.cli("ensure-daemon");
  await sleep(550);
  assert.equal(r.calls("review").length, 2);
  r.cli("post", "--agent", "coordinator", "--text", "@review restart");
  await r.waiting("review", 3);
  assert.match(r.calls("review")[2].prompt, /@review unfinished[\s\S]*@review restart/);
  r.plan("review", { fail: true });
  r.cli("post", "--agent", "coordinator", "--text", "@review retry on model change");
  assert.equal((await r.waiting("review", 4)).retry_after_seq, 4);
  r.plan("review", {});
  r.manageCli({ action: "model", name: "review", model: "opus" });
  const switched = await r.waiting("review", 5);
  assert.equal(switched.retry_after_seq, undefined);
  assert.equal(switched.delivered_seq, 4);
  assert.match(r.calls("review")[4].prompt, /@review retry on model change/);
  assert.equal(r.board.headSeq(), 4);
});

test("uncommitted claim recovers at restart and delivers once", async (t) => {
  const r = await rig(t);
  r.manage({ action: "add", name: "resume", brief: "recover" });
  mutateMembersDoc(r.dir, (d) => {
    const m = d.members.resume;
    m.claimed_seq = 1;
    m.status = "working";
    delete m.pending_run;
  });
  r.cli("ensure-daemon");
  const m = await r.waiting("resume");
  assert.equal(m.delivered_seq, 1);
  assert.equal(m.claimed_seq, undefined);
  assert.equal(r.calls("resume").length, 1);
  assert.match(r.calls("resume")[0].prompt, /interrupted/);
});

test("the lead wakes on worker reports and hands results back across Codex and Claude", async (t) => {
  const r = await rig(t);
  r.manageCli({ action: "add", role: "lead", model: "astra-xhigh", brief: "Lead" });
  await r.waiting("lead");
  const first = r.rpc().find((row) => row.method === "thread/start");
  assert.match(first.params.developerInstructions, /You are the lead of this run/);
  assert.equal(r.calls("lead")[0].effort, "xhigh");
  r.plan("dev", { post: "@lead [done] worker result" });
  r.plan("lead", { post: "@coordinator [done] integrated" });
  r.manageCli({ action: "add", name: "dev", model: "opus", brief: "Verify" }, "lead");
  await r.waiting("dev");
  await r.waiting("lead", 2);
  assert.equal(r.calls("lead")[1].method, "thread/resume");
  assert.match(r.calls("lead")[1].prompt, /worker result/);
  assert.equal(r.board.readAll().at(-1)?.agent, "lead");
  assert.equal(r.roster().coordinator.last_nudged_seq, r.board.headSeq());
  r.plan("lead", { post: "@coordinator ready on Claude" });
  r.manageCli({ action: "model", name: "lead", model: "sonnet-high" });
  const switched = await r.waiting("lead", 3);
  assert.equal(switched.role, "lead");
  assert.equal(switched.provider, "claude");
  assert.match(r.calls("lead")[2].rolePrompt!, /You are the lead of this run/);
  assert.match(r.calls("dev")[0].rolePrompt!, /Post @lead \[done\]/);
  assert.equal(r.calls("dev")[0].promptSnapshot, false);
  assert.match(r.board.readAll().at(-1)?.text ?? "", /ready on Claude/);
  r.manageCli({ action: "kill", name: "lead" });
  assert(!r.roster().dev.killed);
  r.plan("dev", { post: "@coordinator [done] handback" });
  r.cli("post", "--agent", "coordinator", "--text", "@dev report", "--wake");
  await r.waiting("dev", 2);
  assert.match(r.calls("dev")[1].rolePrompt!, /Post @coordinator \[done\]/);
  assert.equal(r.calls("lead").length, 3);

  // A fresh appointment may reuse the address, never its previous private history.
  appendTranscript(r.dir, "lead", { kind: "text", text: "Old appointment only" });
  const old = r.calls("lead")[0].config.mcp_servers!.swarm_board.args;
  assert.equal(old[old.indexOf("--appointment") + 1], switched.conversation_id);
  r.plan("lead", {});
  r.manageCli({ action: "add", role: "coordinator", model: "opus", brief: "New appointment" });
  const next = await r.waiting("lead");
  assert.notEqual(next.conversation_id, switched.conversation_id);
  assert.equal(next.role, "lead");
  assert(!r.calls("lead")[3].resumed);
  r.manageCli({ action: "model", name: "lead", model: "astra-high" });
  await r.waiting("lead", 2);
  assert.match(r.calls("lead")[4].prompt, /New appointment/);
  assert.doesNotMatch(r.calls("lead")[4].prompt, /Old appointment only/);
  const request = {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "swarm", arguments: { action: "title", title: "Stale process" } },
  };
  const stale = execFileSync(process.execPath, old, {
    input: JSON.stringify(request) + "\n", env: r.env, encoding: "utf8", timeout: 5000,
  });
  assert.equal(JSON.parse(stale).result.isError, true);
  assert.match(stale, /expired/);
  assert.notEqual(readMembersDoc(r.dir).title, "Stale process");
});
