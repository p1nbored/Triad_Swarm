import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { BoardStore, readMembersDoc } from "../src/board_store";
import { loadConfig } from "../src/config";
import { prepareTick, stalled } from "../src/monitor";
import { rolePrompt, userQuestionTarget } from "../src/roles";
import { boardPost, boardRead, boardWait, closeSwarm } from "../src/swarm_ops";
import { bin, git, sandbox } from "./fixture";

const appoint = {
  action: "add",
  role: "lead",
  name: "lead",
  model: "astra-xhigh",
  brief: "Lead",
} as const;

test("fresh and resumed role instructions follow delegation, live parents, replacement and handback", (t) => {
  const { dir, workspace, manage } = sandbox(t);
  const cfg = loadConfig();
  const prompt = (agent: string, reportTo?: string) =>
    rolePrompt(cfg, { agent, swarmDir: dir, cwd: workspace, reportTo, spec: cfg.models["opus-high"] });
  const ask = (agent: string) =>
    userQuestionTarget({ agent, swarmDir: dir, cwd: workspace, spec: cfg.models["opus-high"] });
  manage({ action: "add", name: "dev", brief: "Develop" });
  assert.equal(ask("dev"), "coordinator");
  assert.match(prompt("dev"), /Post @coordinator \[done\]/);
  manage(appoint);
  const lead = prompt("lead", "coordinator");
  assert.match(lead, /You are the lead of this run/);
  assert.match(lead, /role: "lead"/);
  assert.match(lead, /action:"plan"/);
  assert.equal(ask("lead"), "coordinator");
  assert.equal(ask("dev"), "lead");
  assert.match(lead, /@coordinator \[done\]/);
  assert.match(lead, /restricted macOS worker.*chrome-headless-shell/);
  assert.match(lead, /Launch vertical slices immediately/);
  assert.match(lead, /Split genuinely independent work into 2–5 balanced deliverables/);
  assert.match(lead, /For three or more, or on request, use a dedicated verifier/);
  assert.match(lead, /revert net regressions/);
  assert.match(lead, /Fetch clone branches locally before cleanup/);
  assert.match(lead, /leave monitor unanswered/);
  assert.match(lead, /never run watch_board\.mjs/);
  assert.match(lead, /# The Swarm UI's Overview/);
  assert.doesNotMatch(lead, /^disable-slash-command:/m);
  assert.doesNotMatch(lead, /Start your assigned slice/);
  assert.match(prompt("dev", "coordinator"), /Post @lead \[done\]/);
  manage({ action: "add", name: "helper", caller: "dev", brief: "Help" });
  manage({ action: "add", name: "monitor", caller: "lead", brief: "Observe" });
  manage({ action: "add", name: "test", caller: "lead", brief: "Verify" });
  assert.match(prompt("monitor"), /@lead directs the team/);
  assert.match(prompt("monitor"), /# You are the swarm's stall monitor/);
  assert.doesNotMatch(prompt("monitor"), /^disable-slash-command:/m);
  assert.match(prompt("helper"), /Post @dev \[done\]/);
  manage({ action: "kill", name: "dev", caller: "lead" });
  assert.match(prompt("helper", "dev"), /Post @lead \[done\]/);
  manage({ action: "kill", name: "lead" });
  assert.equal(ask("test"), "coordinator");
  assert.match(prompt("test", "lead"), /Post @coordinator \[done\]/);
  manage({ ...appoint, model: "sonnet-high" });
  assert.match(prompt("test", "lead"), /Post @lead \[done\]/);
  assert.match(prompt("monitor"), /@lead directs the team/);
});

test("lead closing summary suspends monitoring, ordinary worker results and handoffs do not", (t) => {
  const { dir, manage } = sandbox(t);
  manage(appoint);
  manage({ action: "add", caller: "lead", name: "monitor", brief: "Observe" });
  manage({ action: "add", caller: "lead", name: "dev", brief: "Develop" });
  const board = new BoardStore(dir);
  const d = readMembersDoc(dir);
  d.members.coordinator.status = "waiting";
  const tick = (agent: string, text: string) => {
    boardPost({ agent, swarmDir: dir, text });
    const all = board.readAll();
    return [stalled(d, "monitor", all), prepareTick(d, "monitor", all)];
  };
  assert.deepEqual(tick("dev", "@lead [done] #3 fixed"), [true, true]);
  assert.deepEqual(tick("lead", "[done] @dev verify #4"), [true, true]);
  assert.deepEqual(tick("lead", "@coordinator [done] #4 verified"), [false, false]);
  assert.equal(d.members.monitor.wake_mode, "anything");
  assert.deepEqual(tick("coordinator", "@lead new request"), [true, true]);
  assert.deepEqual(tick("lead", "[done] all verified"), [false, false]);
});

test("watch_board preserves the relay cursor across lead wakes, questions, closing and retirement", async (t) => {
  const { dir, manage, roster } = sandbox(t);
  const lead = { swarmDir: dir, agent: "lead" };
  const relay = { swarmDir: dir, agent: "coordinator" };
  const watch = async (since: number, timeout = 0, mode = "mentions") => {
    const script = resolve(__dirname, "../../skills/triad/scripts/watch_board.mjs");
    const args = [
      script,
      "--swarm-dir",
      dir,
      "--since-seq",
      String(since),
      "--timeout-sec",
      String(timeout),
      "--wake-mode",
      mode,
    ];
    return JSON.parse((await promisify(execFile)(process.execPath, args, { timeout: 8000 })).stdout);
  };
  manage(appoint);
  manage({ caller: "lead", action: "channel", op: "create", channel: "ops" });
  manage({ caller: "lead", action: "add", name: "dev", brief: "Verify", channels: ["ops"] });
  const start = boardRead({ ...relay, sinceSeq: 0 }).head_seq;
  assert((await boardWait({ ...relay, sinceSeq: start, park: true })).parked);
  const update = boardPost({ swarmDir: dir, agent: "dev", channel: "ops", text: "@lead #3 ready" });
  assert.deepEqual(update.woke_members, ["lead"]);
  assert((await boardWait({ ...lead, sinceSeq: start, park: true })).woke);
  assert.equal(boardRead({ ...lead, sinceSeq: start }).messages[0].seq, update.message.seq);
  assert.equal((await watch(start)).status, "watch_window_elapsed");
  assert.equal((await watch(start, 0, "anything")).status, "anything");
  assert.equal(roster().coordinator.last_read_seq, start);
  const pending = watch(start, 4);
  await delay(180);
  const question = boardPost({ ...lead, channel: "ops", text: "@coordinator confirm the scope" });
  const wake = await pending;
  assert.deepEqual(question.woke_members, ["coordinator"]);
  assert.equal(wake.status, "mentions");
  assert.equal(wake.head_seq, question.message.seq);
  assert.equal(roster().coordinator.status, "working");
  assert.equal(roster().coordinator.last_read_seq, start);
  assert((await boardWait({ ...relay, sinceSeq: start, park: true })).woke);
  assert.equal(boardRead({ ...relay, sinceSeq: start }).messages.at(-1)?.agent, "lead");
  const answer = boardPost({ ...relay, text: "@lead confirmed" });
  assert.deepEqual(answer.woke_members, ["lead"]);
  assert.equal((await watch(question.message.seq)).status, "watch_window_elapsed");
  assert((await boardWait({ ...lead, sinceSeq: question.message.seq, park: true })).woke);
  boardRead({ ...lead, sinceSeq: question.message.seq });
  const last = boardPost({ ...lead, text: "@coordinator [done] Verified." });
  assert.equal((await watch(answer.message.seq)).status, "mentions");
  assert((await boardWait({ ...lead, sinceSeq: answer.message.seq, park: true })).parked);
  boardRead({ ...relay, sinceSeq: answer.message.seq });
  manage({ action: "kill", name: "lead" });
  boardPost({ swarmDir: dir, agent: "dev", text: "@coordinator follow-up" });
  assert.equal((await watch(last.message.seq)).status, "mentions");
  await closeSwarm({ swarmDir: dir });
  assert.equal((await watch(last.message.seq)).status, "swarm_closed");
});

test("reappointing in share mode retains prior branches and creates a fresh checkout", (t) => {
  const { workspace, manage, roster } = sandbox(t, true);
  manage({ ...appoint, workspace: "share" });
  const first = roster().lead.branch_name!;
  manage({ action: "kill", name: "lead" });
  manage({ ...appoint, workspace: "share" });
  assert.notEqual(roster().lead.branch_name, first);
  assert.equal(git(workspace, "rev-parse", first), git(workspace, "rev-parse", "HEAD"));
  manage({ action: "kill", name: "lead" });
});

test("CLI call honors an explicit agent instead of attributing its request to the host", (t) => {
  const { root, dir, manage } = sandbox(t);
  manage(appoint);
  manage({ caller: "lead", action: "add", name: "dev", brief: "Test" });
  const file = resolve(root, "request.json");
  const call = (agent: string, name: string, args: object) => {
    writeFileSync(file, JSON.stringify({ name, args }));
    return JSON.parse(
      execFileSync(bin, ["call", "--swarm-dir", dir, "--agent", agent, "--payload-file", file], {
        encoding: "utf8",
        stdio: "pipe",
        timeout: 5000,
      }),
    ).data;
  };
  assert.throws(() => call("dev", "swarm", { action: "title", title: "Unauthorized" }));
  assert.equal(call("lead", "swarm", { action: "title", title: "Results" }).status, "titled");
  assert.throws(() => call("lead", "swarm", { action: "kill", name: "lead" }));
  assert.throws(() => call("coordinator", "swarm", { action: "title", title: "Override" }), /@lead/);
  assert.throws(
    () => execFileSync(bin, ["close", "--swarm-dir", dir, "--agent", "lead"], { stdio: "pipe" }),
    /Only the host/,
  );
  call("lead", "post_message", { text: "Checks complete" });
  assert.equal(new BoardStore(dir).readAll().at(-1)?.agent, "lead");
});

test("a worker MCP connection cannot claim the lead slot before appointment", (t) => {
  const { dir } = sandbox(t);
  assert.throws(
    () =>
      execFileSync(bin, ["mcp-worker", "--swarm-dir", dir, "--agent", "lead"], {
        input: "",
        stdio: "pipe",
        timeout: 5000,
      }),
    /Unknown member @lead/,
  );
});

test("worker MCP grants plan and title only to the fixed lead role, including legacy appointments", (t) => {
  const { dir, manage } = sandbox(t);
  manage(appoint);
  const file = resolve(dir, "members.json");
  const d = readMembersDoc(dir);
  for (const role of ["lead", "coordinator", "worker"]) {
    d.members.lead.role = role;
    writeFileSync(file, JSON.stringify(d));
    const output = execFileSync(bin, ["mcp-worker", "--swarm-dir", dir, "--agent", "lead"], {
      input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n",
      encoding: "utf8",
      timeout: 5000,
    });
    const tools = JSON.parse(output).result.tools;
    const schema = tools.find((tool: { name: string }) => tool.name === "swarm").inputSchema.properties;
    assert.equal("plan" in schema, role !== "worker");
    assert.equal("title" in schema, role !== "worker");
    assert.equal("role" in schema, false);
    assert.equal(schema.action.enum.includes("close"), false);
  }
});
