import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { BoardStore, mutateMembersDoc, readMembersDoc, readOverviewDoc, readTranscript } from "../src/board_store";
import { atomicWriteJson, isPidAlive, sleep } from "../src/fsx";
import { closeSwarm, boardPost } from "../src/swarm_ops";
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
async function rig(t: TestContext, options: { stall?: number; idle?: number; limit?: number; timeout?: number } = {}) {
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
  models.quota.backoff_ms = [400];
  if (options.limit) models.concurrency.per_runtime.codex = options.limit;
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
    const out = execFileSync(bin, [cmd, "--swarm-dir", dir, ...args], { env, encoding: "utf8", timeout: 10000 });
    return out.trim() ? JSON.parse(out) : null;
  }
  stop = async () => {
    if (readMembersDoc(dir).status !== "closed") await closeSwarm({ swarmDir: dir });
    await until("daemon exit", () => !readMembersDoc(dir).daemon_pid);
  };
  const calls = (
    name: string,
  ): { args: string[]; prompt: string; cwd: string; id: string; leaked: boolean; pid: number }[] => {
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
      return m?.status === "waiting" && m.steps >= turn ? m : null;
    });
  const manageCli = (payload: object) => {
    const file = join(control, "manage.json");
    atomicWriteJson(file, payload);
    return cli("manage", "--agent", "coordinator", "--payload-file", file);
  };
  return { ...s, env, cli, calls, plan, release, waiting, manageCli, control, board: new BoardStore(dir) };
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
      ["system", "prompt", "thinking", "text"],
    );
    assert(r.board.readAll().some((msg) => msg.agent === name && msg.text === name + " completed the request"));
  }
  assert(!r.roster().monitor);
  r.plan("alice", { post: "@bob check the peer request" });
  r.cli("post", "--agent", "coordinator", "--text", "@alice contact your peer", "--wake", "--channel", "team");
  await r.waiting("alice", 2);
  await r.waiting("bob", 2);
  const alice = r.calls("alice"),
    bob = r.calls("bob");
  assert(alice[1].args.join(" ").includes("--resume " + alice[0].id));
  assert.deepEqual(bob[1].args.slice(0, 3), ["exec", "resume", bob[0].id]);
  assert.match(bob[1].prompt, /check the peer request/);
  assert(!bob[1].prompt.includes("Assignment:"));
  assert.equal(r.board.readAll().filter((m) => m.agent === "alice").length, 2);
  r.manageCli({ action: "model", name: "bob", model: "astra-xhigh" });
  await r.waiting("bob", 3);
  assert(r.calls("bob")[2].args.includes('model_reasoning_effort="xhigh"'));
  assert.match(r.calls("bob")[2].prompt, /switched to Codex/);
  r.manageCli({ action: "model", name: "bob", model: "sonnet" });
  await r.waiting("bob", 4);
  const switched = r.calls("bob")[3];
  assert(switched.args.includes("-p") && !switched.args.includes("--resume"));
  assert.match(switched.prompt, /Recent transcript:[\s\S]*bob completed the request/);
  assert.deepEqual(readdirSync(join(r.dir, "scratch")), []);
});

test("monitor silently observes progress, posts one nudge per stalled head, kill removes group and worktree", async (t) => {
  const r = await rig(t, { stall: 180 });
  r.plan("slow", { gate: "never", child: true });
  r.manageCli({ action: "add", name: "slow", model: "opus", workspace: "share", brief: "Long running" });
  const child = await until("grandchild pid", () =>
    existsSync(join(r.control, "slow.child")) ? +readFileSync(join(r.control, "slow.child"), "utf8") : null,
  );
  const worker = r.roster().slow;
  await until("stuck attention", () => readOverviewDoc(r.dir).attention.some((a) => a.kind === "stuck"));
  assert.equal(r.roster().monitor.provider, "system");
  await sleep(320);
  const stalls = r.board.readAll().filter((m) => m.text.startsWith("[stall]"));
  assert.equal(stalls.length, 1);
  assert.match(stalls[0].text, /@coordinator/);
  r.manageCli({ action: "kill", name: "slow" });
  await until("whole process group terminated", () => !isPidAlive(child) && !isPidAlive(worker.active_pid));
  assert(!existsSync(worker.worktree_path!));
  assert.equal(r.roster().slow.status, "killed");
});

test("quota backoff raises and clears alert; fork rejection falls back once and non-quota failure notifies owner", async (t) => {
  const r = await rig(t);
  r.plan("dev", { quota: true });
  r.manageCli({ action: "add", name: "dev", model: "astra", brief: "Resolve quota" });
  await until("429 alert", () => readOverviewDoc(r.dir).attention.find((a) => a.kind === "429" && a.resume_at));
  const src = await r.waiting("dev");
  assert.equal(r.calls("dev").length, 2);
  assert(!readOverviewDoc(r.dir).attention.some((a) => a.kind === "429"));
  r.plan("copy", { rejectSession: true });
  r.manageCli({ action: "add", name: "copy", model: "astra", brief: "Continue", fork: "dev" });
  await r.waiting("copy");
  const calls = r.calls("copy");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args.slice(0, 3), ["exec", "fork", src.session_id]);
  assert.equal(calls[1].args[1], "-m");
  assert.match(calls[1].prompt, /dev completed the request/);
  r.plan("copy", { fail: true });
  r.cli("post", "--agent", "coordinator", "--text", "@copy try again", "--channel", "review");
  const failed = await r.waiting("copy", 2);
  assert.match(failed.error!, /fixture failure/);
  assert.equal(r.calls("copy").length, 4);
  assert(readOverviewDoc(r.dir).attention.some((a) => a.kind === "error" && a.agent === "copy"));
  assert(r.board.readAll().some((m) => m.channel === "main" && m.text.includes("@coordinator Worker copy failed")));
  r.plan("copy", {});
  r.cli("post", "--agent", "coordinator", "--text", "@copy recover", "--channel", "review");
  await r.waiting("copy", 3);
  assert.equal(r.board.readAll().at(-1)!.channel, "review");
});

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
  assert.equal(r.calls("one")[1].args[1], "resume");
});

test("MCP supports framed UTF-8 and newline JSON-RPC and publishes exactly four tools", async (t) => {
  const r = await rig(t);
  const args = ["mcp-worker", "--swarm-dir", r.dir, "--agent", "coordinator"];
  for (const framed of [false, true]) {
    const msgs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "board_post", arguments: { text: "您好 🐝" } } },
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
      ["board_post", "board_read", "board_wait", "swarm"],
    );
    assert.equal(replies[2].result.structuredContent.message.text, "您好 🐝");
  }
  const report = r.cli("doctor", "--no-probe", "--json");
  assert(report.ok);
  assert.equal(report.checks.length, 5);
  assert(r.cli("doctor", "--json").checks.every((c: { ok: boolean }) => c.ok));
});
test("concurrent CLI writers preserve consecutive sequences, cursors and overview head", async (t) => {
  const r = await rig(t);
  await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      promisify(execFile)(bin, ["post", "--swarm-dir", r.dir, "--agent", "coordinator", "--text", "note " + i], {
        env: r.env,
      }),
    ),
  );
  assert.deepEqual(
    r.board.readAll().map((m) => m.seq),
    Array.from({ length: 12 }, (_, i) => i + 1),
  );
  assert.equal(r.roster().coordinator.last_read_seq, 12);
  assert.equal(readOverviewDoc(r.dir).as_of_seq, 12);
});
test("idle monitor detects an outstanding nudge even when no message currently wakes its recipient", async (t) => {
  const r = await rig(t, { stall: 150 });
  r.manage({ action: "add", name: "idle", brief: "Initial work" });
  const { message } = boardPost({ swarmDir: r.dir, agent: "coordinator", text: "unconsumed notification" });
  mutateMembersDoc(r.dir, (d) =>
    Object.assign(d.members.idle, { last_read_seq: message.seq - 1, last_nudged_seq: message.seq }),
  );
  r.cli("ensure-daemon");
  await until("idle stall", () => r.board.readAll().some((m) => m.agent === "monitor" && m.text.includes("idle")));
  assert.equal(r.calls("idle").length, 0);
});

test("messages arriving during a turn survive auto-post and appear in the next delta exactly once", async (t) => {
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
  r.plan("slow", { gate: "never" });
  r.manageCli({ action: "add", name: "slow", brief: "Check timeout" });
  const m = await r.waiting("slow");
  assert.match(m.error!, /timed out/);
  assert.equal(m.active_pid, null);
  assert(!isPidAlive(r.calls("slow")[0].pid));
  r.cli("close");
  const doc = readMembersDoc(r.dir);
  assert.equal(doc.status, "closed");
  assert.equal(doc.daemon_pid, null);
  assert(!existsSync(join(r.dir, "daemon.lock")));
});
test("SIGTERM stops an active daemon, releases its lock and leaves interrupted work available", async (t) => {
  const r = await rig(t);
  r.plan("active", { gate: "hold" });
  r.manageCli({ action: "add", name: "active", brief: "Interrupt me" });
  await until("running worker", () => r.calls("active").length);
  process.kill(readMembersDoc(r.dir).daemon_pid!, "SIGTERM");
  await until("stopped worker", () => r.roster().active.status === "stopped");
  assert.equal(readMembersDoc(r.dir).daemon_pid, null);
  assert(!isPidAlive(r.calls("active")[0].pid));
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
  assert.match(r.board.readAll().at(-1)!.text, /@coordinator Worker listener failed/);
});
