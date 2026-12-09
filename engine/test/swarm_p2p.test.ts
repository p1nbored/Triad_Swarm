import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { extractChannelMentions, mentionsOfRoster } from "../src/channels";
import { loadConfig } from "../src/config";
import { Mission } from "../src/mission";
import { ReactiveSwarm } from "../src/reactive_swarm";
import { swarmManage, swarmPost, swarmRead, swarmWait } from "../src/swarm_ops";
import { ENGINE_BIN, makeRepo, mockCalls, mockSetup, readJsonFile, tempDir, useMocks } from "./helpers";

const baseCfg = loadConfig();

test("channels & mentions: shard prefix @worker, @all, @#channel, and historical channel subscription replay", () => {
  const roster = ["fable-master", "worker-1", "worker-2", "be-astra"];
  const m1 = mentionsOfRoster("Hey @worker please sync with @be-astra", roster);
  assert.deepEqual(m1.mentions, ["worker-1", "worker-2", "be-astra"]);
  assert.equal(m1.all, false);

  const mAll = mentionsOfRoster("Heads up @all!", roster);
  assert.equal(mAll.all, true);

  assert.deepEqual(extractChannelMentions("Check @#api-design and @#main, ignore foo@#bar"), ["api-design", "main"]);

  const runDir = tempDir();
  swarmManage({
    cfg: baseCfg,
    runDir,
    caller: "fable-master",
    action: "add",
    name: "worker",
    n: 2,
    model: "opus",
    brief: "Implement assigned module.",
  });

  // Create #api channel and subscribe only worker-1
  swarmManage({
    cfg: baseCfg,
    runDir,
    caller: "fable-master",
    action: "channel",
    channelOp: "create",
    channel: "api",
    topic: "REST schema alignment",
    members: ["worker-1"],
  });

  // Post inside #api mentioning @#api
  const apiPost = swarmPost({
    runDir,
    agent: "fable-master",
    channel: "api",
    text: "@#api New OpenAPI contract is frozen.",
  });
  assert.ok(apiPost.woke_members.includes("worker-1"), "subscribed worker-1 is woken by @#api");
  assert.ok(!apiPost.woke_members.includes("worker-2"), "unsubscribed worker-2 is not woken by @#api");

  // worker-1 sees #api post; worker-2 does not see #api post unless directly @mentioned
  const w1Read = swarmRead({ runDir, agent: "worker-1", unreadOnly: true });
  assert.ok(w1Read.messages.some((m) => m.channel === "api" && m.text.includes("OpenAPI")));
  assert.equal(w1Read.last_read_seq, apiPost.message.seq);

  const w2Read = swarmRead({ runDir, agent: "worker-2", markRead: false });
  assert.ok(!w2Read.messages.some((m) => m.channel === "api"));

  // Direct @worker-2 inside #api DOES become visible to worker-2 and wakes it
  const crossPost = swarmPost({
    runDir,
    agent: "worker-1",
    channel: "api",
    text: "@worker-2 Can you expose the client type?",
  });
  assert.ok(crossPost.woke_members.includes("worker-2"));
  const w2After = swarmRead({ runDir, agent: "worker-2" });
  assert.ok(w2After.messages.some((m) => m.seq === crossPost.message.seq));

  // Archiving #api blocks further posts to #api
  swarmManage({
    cfg: baseCfg,
    runDir,
    caller: "fable-master",
    action: "channel",
    channelOp: "archive",
    channel: "api",
  });
  assert.throws(() => swarmPost({ runDir, agent: "worker-1", channel: "api", text: "late post" }), /archived/);
});

test("swarm_wait: unblocks immediately on @mention or wake_mode='anything', and supports 0-token park", async () => {
  const runDir = tempDir();
  swarmManage({
    cfg: baseCfg,
    runDir,
    caller: "fable-master",
    action: "add",
    name: "fe-peer",
    model: "fable",
    brief: "Build UI.",
  });
  // Drain initial brief
  const init = swarmRead({ runDir, agent: "fe-peer" });

  // Park mode returns immediately at 0 tokens
  const parked = await swarmWait({ runDir, agent: "fe-peer", park: true, wakeMode: "mentions" });
  assert.equal(parked.parked, true);
  assert.equal(parked.woke, false);

  // Live blocking wait woken concurrently by a peer @mention
  setTimeout(() => {
    swarmPost({ runDir, agent: "be-peer", text: "@fe-peer Payload is `{ items: string[] }`." });
  }, 180);

  const woke = await swarmWait({ runDir, agent: "fe-peer", sinceSeq: init.head_seq, timeoutMs: 4000, wakeMode: "mentions" });
  assert.equal(woke.woke, true);
  assert.equal(woke.parked, false);
  assert.ok(woke.messages.some((m) => m.agent === "be-peer" && m.text.includes("items: string[]")));

  // wake_mode: "anything" wakes on any visible post even without @fe-peer
  const base2 = woke.head_seq;
  setTimeout(() => {
    swarmPost({ runDir, agent: "be-peer", text: "General update on #main without mention." });
  }, 180);
  const wokeAny = await swarmWait({ runDir, agent: "fe-peer", sinceSeq: base2, timeoutMs: 4000, wakeMode: "anything" });
  assert.equal(wokeAny.woke, true);
  assert.ok(wokeAny.messages.some((m) => m.text.includes("General update")));
});

test("swarm roster ownership: worker-spawned helpers, model switch, fork, share worktree, and kill", () => {
  const repo = makeRepo();
  const runDir = join(repo, ".triad", "runs", "roster-test");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, "brief.json"),
    JSON.stringify({ mission_id: "roster-test", workspace: repo, title: "Roster Test", objective: "Test swarm ops." })
  );

  // Coordinator adds two peer workers
  swarmManage({ cfg: baseCfg, runDir, workspace: repo, caller: "fable-master", action: "add", name: "fe-lead", model: "fable", brief: "Own frontend." });
  swarmManage({ cfg: baseCfg, runDir, workspace: repo, caller: "fable-master", action: "add", name: "be-lead", model: "astra", brief: "Own backend." });

  // fe-lead spawns its own isolated helper with workspace: "share" and fork: "fe-lead"
  const addedHelper = swarmManage({
    cfg: baseCfg,
    runDir,
    workspace: repo,
    caller: "fe-lead",
    action: "add",
    name: "css-helper",
    model: "sonnet",
    workspaceMode: "share",
    fork: "fe-lead",
    brief: "Write responsive grid styles.",
  });
  assert.deepEqual(addedHelper.added, ["css-helper"]);
  const helperWt = join(repo, ".triad", "worktrees", "member-css-helper");
  assert.equal(existsSync(helperWt), true, "share mode provisions an isolated git worktree");

  // Ownership check: be-lead CANNOT switch model or kill fe-lead's helper
  assert.throws(
    () => swarmManage({ cfg: baseCfg, runDir, workspace: repo, caller: "be-lead", action: "model", name: "css-helper", model: "opus" }),
    /only switch models on itself or helpers it added/
  );
  assert.throws(
    () => swarmManage({ cfg: baseCfg, runDir, workspace: repo, caller: "be-lead", action: "kill", name: "css-helper" }),
    /only kill helpers it added/
  );
  assert.throws(
    () => swarmManage({ cfg: baseCfg, runDir, workspace: repo, caller: "fe-lead", action: "title", title: "Hijack" }),
    /Only the coordinator/
  );

  // fe-lead CAN switch model on css-helper and kill css-helper
  const switched = swarmManage({
    cfg: baseCfg,
    runDir,
    workspace: repo,
    caller: "fe-lead",
    action: "model",
    name: "css-helper",
    model: "opus",
  });
  assert.equal(switched.model, "claude-opus");

  const killed = swarmManage({
    cfg: baseCfg,
    runDir,
    workspace: repo,
    caller: "fe-lead",
    action: "kill",
    name: "css-helper",
  });
  assert.equal(killed.killed, "css-helper");
  assert.equal(existsSync(helperWt), false, "kill cleans up the worker's share worktree");
  assert.throws(() => swarmPost({ runDir, agent: "css-helper", text: "ghost post" }), /killed/);
  assert.throws(
    () => swarmManage({ cfg: baseCfg, runDir, workspace: repo, caller: "fe-lead", action: "add", name: "css-helper", brief: "revive" }),
    /cannot be revived/
  );
});

test("mcp-board stdio server: speaks JSON-RPC 2.0 for tools/list and tools/call", async () => {
  const runDir = tempDir();
  swarmManage({ cfg: baseCfg, runDir, caller: "fable-master", action: "add", name: "mcp-worker", model: "opus", brief: "Test MCP." });

  const child = spawn(ENGINE_BIN, ["mcp-board", "--run-dir", runDir, "--agent", "mcp-worker"], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  const responses: Array<Record<string, any>> = [];
  let buf = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  const sendReq = (id: number, method: string, params: Record<string, unknown> = {}): void => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  };

  sendReq(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });
  sendReq(2, "tools/list");
  sendReq(3, "tools/call", { name: "swarm_post", arguments: { text: "@fable-master Ready from stdio MCP!" } });
  sendReq(4, "tools/call", { name: "swarm_read", arguments: { limit: 10 } });
  sendReq(5, "tools/call", { name: "swarm", arguments: { action: "status" } });
  child.stdin.end();

  const code = await new Promise<number | null>((res) => child.on("close", res));
  assert.equal(code, 0);
  assert.equal(responses.length, 5);
  assert.equal(responses[0].result.serverInfo.name, "triad_board");
  assert.deepEqual(
    responses[1].result.tools.map((t: any) => t.name),
    ["swarm_post", "swarm_read", "swarm_wait", "swarm"]
  );
  assert.equal(responses[2].result.isError, false);
  assert.equal(responses[2].result.structuredContent.message.agent, "mcp-worker");
  assert.ok(responses[3].result.structuredContent.messages.length >= 2);
  assert.ok(responses[4].result.structuredContent.members.some((m: any) => m.name === "mcp-worker"));
});

test("ReactiveSwarm: multi-hop peer @mention chain across Claude + Codex + PEER_BOARD_MENTION outbox", async () => {
  const setup = mockSetup({
    "peer_member:fe-peer": [
      { text: "@be-peer What port and JSON key does the health check return?" },
      { text: "Thanks! Wired UI to port 4100 `status: ok`, and pinging @gemini-liaison for browser QA check." },
    ],
    "peer_member:be-peer": {
      text: "@fe-peer Health check runs on port 4100 and returns `{ status: 'ok' }`.",
    },
  });
  const cfg = useMocks(setup);
  const repo = makeRepo();
  const runDir = join(repo, ".triad", "runs", "reactive-p2p");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, "brief.json"),
    JSON.stringify({
      mission_id: "reactive-p2p",
      workspace: repo,
      title: "Reactive P2P Hop Test",
      objective: "Verify multi-hop peer communication between Claude, Codex, and Antigravity.",
    })
  );

  const mission = new Mission(cfg, runDir, repo);
  mission.git.assertRepo();
  mission.git.ensureExcluded();
  mission.git.createIntegrationBranch("HEAD");
  mission.ensureMember("fable-master", "coordinator", "fable", "working");
  mission.ensureMember("gemini-liaison", "liaison", { board_model: "host-liaison", provider: "antigravity" }, "waiting");
  mission.flush();

  // Add be-peer first (and mark its initial brief read so we test waking it solely from fe-peer's @be-peer question!)
  swarmManage({ cfg, runDir, workspace: repo, caller: "fable-master", action: "add", name: "be-peer", model: "astra", brief: "Own backend API." });
  swarmRead({ runDir, agent: "be-peer" });

  // Add fe-peer (its public @fe-peer brief leaves fe-peer with 1 unread mention!)
  swarmManage({ cfg, runDir, workspace: repo, caller: "fable-master", action: "add", name: "fe-peer", model: "fable", brief: "Coordinate health endpoint with the backend peer." });

  const reactive = new ReactiveSwarm(mission);
  await reactive.drainUntilSettled();

  // Verify 3-hop chain executed automatically:
  // 1. fe-peer (Claude) woke on its brief -> asked @be-peer
  // 2. be-peer (Codex) woke on @be-peer -> answered @fe-peer
  // 3. fe-peer (Claude) woke on @fe-peer -> acknowledged and pinged @gemini-liaison
  // 4. @gemini-liaison emitted PEER_BOARD_MENTION in events/outbox/!
  const calls = mockCalls(setup);
  assert.deepEqual(
    calls.map((c) => [c.runtime, c.attrs.slice]),
    [
      ["claude", "fe-peer"],
      ["codex", "be-peer"],
      ["claude", "fe-peer"],
    ]
  );

  // Verify MCP config flags were injected for both Claude and Codex workers
  const claudeCall = calls[0];
  const codexCall = calls[1];
  assert.ok(claudeCall.argv.includes("--mcp-config"), "Claude worker receives --mcp-config");
  assert.ok(claudeCall.argv.includes("mcp__triad_board__swarm_post"), "Claude worker receives swarm_post permission");
  assert.ok(codexCall.argv.some((a) => a.includes("mcp_servers.triad_board.command=")), "Codex worker receives triad_board MCP config");

  // Verify PEER_BOARD_MENTION outbox event was emitted for Antigravity host
  const outboxEvents = mission.mailbox.list();
  assert.equal(outboxEvents.length, 1);
  assert.equal(outboxEvents[0].type, "PEER_BOARD_MENTION");
  assert.equal((outboxEvents[0].payload as any).agent, "gemini-liaison");

  // Verify persistent member memory beads were recorded
  const feBead = readJsonFile<any>(join(runDir, "beads", "members", "fe-peer.json"));
  assert.ok(feBead.entries.length >= 3);
});
