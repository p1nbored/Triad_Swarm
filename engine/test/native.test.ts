import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { existsSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { sandbox } from "./fixture";
import { loadConfig } from "../src/config";
import { nativeCall, toolsFor } from "../src/protocol";
import { rolePrompt } from "../src/roles";
import { boardPost, boardRead, boardWait } from "../src/swarm_ops";
import { BoardStore, mutateMembersDoc, readMembersDoc, stageBatch } from "../src/board_store";
import { inbox, projectMessages } from "../src/channels";
import { authorizeAlert, prepareTick, monitorDue, stalled, TICK_MS } from "../src/monitor";

test("worker instructions only route area work to an active home channel", (t) => {
  const { dir, workspace, manage } = sandbox(t);
  const cfg = loadConfig();
  const prompt = () =>
    rolePrompt(cfg, { swarmDir: dir, cwd: workspace, agent: "dev", spec: cfg.models["opus-high"] });
  for (const channel of ["ops", "docs"]) manage({ action: "channel", op: "create", channel });
  manage({ action: "add", name: "dev", brief: "test", channels: ["ops", "docs"] });
  assert.match(prompt(), /home channel #ops/);
  manage({ action: "channel", op: "archive", channel: "ops" });
  assert.match(prompt(), /home channel #docs/);
  manage({ action: "channel", op: "archive", channel: "docs" });
  assert.doesNotMatch(prompt(), /home channel/);
  assert.match(prompt(), /@mention is a wakeup doorbell, never a CC/);
  assert.match(prompt(), /index mod n == k/);
  assert.match(prompt(), /browser crashes on startup.*stop relaunching/);
  assert.match(prompt(), /restricted macOS worker.*Chrome or Chromium.*chrome-headless-shell/);
  assert.match(prompt(), /@coordinator \[done\]/);
});

test("native worker schemas, chronological paging, selection precedence and blocked sparse ack", async (t) => {
  const { dir, manage, roster } = sandbox(t);
  manage({ action: "add", name: "dev", brief: "work" });
  const opts = { swarmDir: dir, agent: "dev", cfg: loadConfig() };
  const call = (tool: string, args: Record<string, unknown> = {}) => nativeCall(opts, tool, args);
  assert.deepEqual(
    toolsFor()
      .map((t) => t.name)
      .sort(),
    ["post_message", "read_board", "swarm", "swarm_wait"],
  );
  for (const [tool, args] of [
    ["swarm_wait", {}],
    ["swarm_wait", { since: 2.5 }],
    ["read_board", { limit: 0 }],
    ["read_board", { since_seq: 0 }],
    ["read_board", { swarm_dir: dir }],
    ["post_message", { swarm_dir: dir, text: "wrong board" }],
    ["swarm_wait", { swarm_dir: dir, since: 0 }],
    ["post_message", { text: "@<name> hi" }],
    ["swarm", { action: "title", title: "bad" }],
  ] as const)
    await assert.rejects(call(tool, args));
  for (let i = 1; i <= 24; i++)
    boardPost({ swarmDir: dir, agent: "coordinator", text: i === 1 ? "@dev first" : "message " + i });
  const newest = await call("read_board");
  assert(typeof newest !== "string" && "messages" in newest && newest.messages);
  assert.equal(newest.messages.length, 20);
  assert.equal(newest.messages[0].seq, 6);
  assert.equal(newest.head, 25);
  assert.match(newest.note!, /#2/);
  assert.equal(roster().dev.last_read_seq, 1);
  assert.match(String(await call("swarm_wait", { since: 25 })), /New board/);
  assert.equal(roster().dev.last_park_blocked_seq, 2);
  const precise = await call("read_board", { seqs: [9, 2, 900], channel: "hidden", since: 999, limit: 1 });
  assert(typeof precise !== "string" && "messages" in precise && precise.messages);
  assert.deepEqual(
    precise.messages.map((m) => m.seq),
    [2, 9],
  );
  assert.equal(roster().dev.last_read_seq, 2);
  await call("read_board", { since: 2 });
  assert.match(String(await call("swarm_wait", { since: 25 })), /Waiting for mentions/);
  const table = await call("read_board", { status: true });
  assert.match(String(table), /tail_from_seq/);
  manage({ action: "kill", name: "dev" });
  for (const tool of toolsFor())
    await assert.rejects(
      call(tool.name, {
        ...(
          { swarm: { action: "status" }, post_message: { text: "bad" }, swarm_wait: { since: 0 } } as Record<
            string,
            object
          >
        )[tool.name],
      }),
      /killed/,
    );
});

test("a coordinator closing post parks until the next mention, without masking outstanding work", (t) => {
  const { dir, roster, manage } = sandbox(t);
  const post = (agent: string, text: string) => boardPost({ agent, swarmDir: dir, text });
  manage({ action: "add", name: "reader", brief: "Test" });
  post("coordinator", "[done] @reader please confirm");
  assert.equal(roster().coordinator.status, "working");
  post("reader", "@coordinator blocked");
  post("coordinator", "[done] premature");
  assert.equal(roster().coordinator.status, "working");
  boardRead({ swarmDir: dir, agent: "coordinator", sinceSeq: 0 });
  const last = post("coordinator", "[done] completed");
  assert.equal(roster().coordinator.status, "waiting");
  assert.equal(roster().coordinator.wait_since_seq, last.message.seq);
  post("reader", "@coordinator new feedback");
  assert.equal(roster().coordinator.status, "working");
});

test("home, historical channel visibility, permissions, inherited helper subscriptions and channel counts", async (t) => {
  const { dir, manage, roster } = sandbox(t);
  const call = (args: Record<string, unknown>) =>
    nativeCall({ swarmDir: dir, agent: "coordinator", host: true, cfg: loadConfig() }, "swarm", args);
  for (const topic of ["bad\nline", "@bad", "字".repeat(342)])
    await assert.rejects(call({ action: "channel", op: "create", channel: "ops", topic }));
  for (const ch of ["ops", "docs"]) await call({ action: "channel", op: "create", channel: ch });
  const added = await call({ action: "add", name: "dev", brief: "test", channels: ["ops", "docs"] });
  assert(typeof added !== "string" && "status" in added && added.status === "added");
  manage({ action: "add", caller: "dev", name: "kid", brief: "subset" });
  assert.deepEqual(roster().kid.channels, ["ops", "docs"]);
  assert.equal(boardPost({ swarmDir: dir, agent: "kid", text: "reply" }).message.channel, "ops");
  assert.throws(
    () => manage({ action: "channel", op: "archive", caller: "kid", channel: "ops" }),
    /Permission/,
  );
  assert.throws(
    () => manage({ action: "channel", op: "unsubscribe", caller: "kid", name: "dev", channel: "ops" }),
    /Permission/,
  );
  const post = boardPost({ swarmDir: dir, agent: "coordinator", text: "@dev @#ops work" }).message;
  await call({ action: "channel", op: "unsubscribe", channel: "ops", name: "kid" });
  await call({ action: "channel", op: "archive", channel: "ops" });
  const board = new BoardStore(dir).readAll();
  const row = projectMessages(roster(), board).find((p) => p.seq === post.seq)!;
  assert.deepEqual(row.mentions, ["dev"]);
  assert.deepEqual(row.via_channel, ["kid"]);
  assert(inbox("kid", roster().kid, board).waking.some((p) => p.seq === post.seq));
  assert.equal(boardPost({ swarmDir: dir, agent: "dev", text: "home now" }).message.channel, "docs");
  const list = await call({ action: "channel", op: "list" });
  assert(typeof list !== "string" && "channels" in list && list.channels);
  assert.equal(list.channels[0].archived, true);
  assert.equal(list.channels[1].members, 2);
});

test("batch add, private generation, retired fork, ownership preflight and idempotent batch recovery", async (t) => {
  const { dir, manage, roster } = sandbox(t);
  const board = new BoardStore(dir);
  assert.throws(() => manage({ action: "add", name: "x", tasks: ["one", "two"], n: 3 }));
  manage({ action: "add", name: "unit", tasks: ["one", "two"], n: 2, brief: "test" });
  assert.equal(board.headSeq(), 1);
  assert.equal(board.readAll()[0].kind, "brief");
  assert.match(roster()["unit-1"].brief!, /one/);
  assert.doesNotMatch(roster()["unit-1"].brief!, /two/);
  const wire = JSON.parse(readFileSync(board.file, "utf8"));
  assert.match(wire.time, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert(!("ts" in wire));
  assert(!("channel" in wire));
  manage({ action: "add", name: "unit-3", caller: "unit-1", brief: "help" });
  assert.throws(() => manage({ action: "kill", name: "unit", caller: "unit-1" }));
  assert(!roster()["unit-3"].killed);
  mutateMembersDoc(dir, (d) => {
    d.members["unit-1"].session_id = "PRIVATE-ID";
  });
  assert.equal(statSync(join(dir, ".runtime.json")).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(join(dir, "members.json"), "utf8"), /PRIVATE-ID|session_id|_pid/);
  manage({ action: "kill", name: "unit" });
  for (const n of ["unit-1", "unit-2", "unit-3"]) assert(roster()[n].killed);
  manage({ action: "add", name: "copy", brief: "follow", fork: "unit-1" });
  assert.equal(roster().copy.pending_fork_session?.session_id, "PRIVATE-ID");
  const msg = { agent: "coordinator", text: "recover", request_id: "recover-once" };
  const d = readMembersDoc(dir);
  d.title = "after restart";
  stageBatch(dir, d, msg);
  board.append(msg);
  mutateMembersDoc(dir, () => {});
  assert.equal(board.readAll().filter((p) => p.request_id === "recover-once").length, 1);
  assert.equal(readMembersDoc(dir).title, "after restart");
  assert(!existsSync(join(dir, ".pending.json")));
});

test("waiting-only model change has no public ping, stopped peer needs a wake", (t) => {
  const { dir, manage, roster } = sandbox(t);
  manage({ action: "add", name: "dev", brief: "work" });
  mutateMembersDoc(dir, (d) => {
    d.members.dev.status = "stopped";
  });
  const change = () => manage({ action: "model", name: "dev", model: "astra" });
  assert.throws(change, /stopped/);
  mutateMembersDoc(dir, (d) => {
    d.members.dev.status = "waiting";
    d.members.dev.quota_paused_at = 1;
  });
  change();
  assert.equal(roster().dev.quota_paused_at, undefined);
  assert.match(roster().dev.pending_run!, /switched/);
  assert.equal(new BoardStore(dir).headSeq(), 1);
});

test("isolated helper snapshots adder cwd, non-git copy and native disk-only read compatibility", (t) => {
  const { dir, workspace, manage, roster } = sandbox(t, true);
  manage({ action: "add", name: "parent", workspace: "share", brief: "feature" });
  writeFileSync(join(roster().parent.worktree_path!, "parent-only"), "dirty");
  manage({ action: "add", caller: "parent", name: "helper", workspace: "branch", brief: "fork" });
  assert.equal(readFileSync(join(roster().helper.worktree_path!, "parent-only"), "utf8"), "dirty");
  assert(!existsSync(join(workspace, "parent-only")));
  const file = join(dir, "members.json");
  writeFileSync(
    file,
    JSON.stringify({
      title: "old",
      members: {
        coordinator: {
          model: "m",
          role: "coordinator",
          wait_since: 2,
          wake_mode: "mentions",
          last_read_seq: 1,
        },
      },
    }),
  );
  const before = readFileSync(file, "utf8");
  assert.equal(readMembersDoc(dir).members.coordinator.wait_since_seq, 2);
  assert.equal(boardRead({ swarmDir: dir, agent: "coordinator", sinceSeq: 0 }).messages.length, 2);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.throws(() => boardPost({ swarmDir: dir, agent: "coordinator", text: "test" }), /read-only/);
});

test("three-minute singleton monitor gates, no alert during work, dedupe, quota coalescing and dormancy", async (t) => {
  const { dir, manage } = sandbox(t);
  manage({ action: "add", name: "monitor", brief: "observe" });
  manage({ action: "add", name: "reader", brief: "read" });
  assert.throws(() => manage({ action: "add", name: "monitor-2", brief: "duplicate" }));
  const d = readMembersDoc(dir),
    m = d.members.monitor,
    rows = new BoardStore(dir).readAll();
  const tick = (n: number) => prepareTick(d, "monitor", rows, n * TICK_MS);
  const alert = (text = "@reader [stall] #2 pending since 12:00") => authorizeAlert(d, "monitor", text, rows);
  tick(0);
  assert(!stalled(d, "monitor", rows));
  assert.throws(() => alert());
  d.members.coordinator.status = "waiting";
  d.members.reader.status = "stopped";
  assert(!monitorDue(m, TICK_MS - 1));
  assert(monitorDue(m, TICK_MS));
  m.quota_paused_at = 2;
  assert(!monitorDue(m, 9 * TICK_MS));
  delete m.quota_paused_at;
  tick(9);
  assert.equal(m.monitor?.tick, 2);
  assert.throws(() => alert("@all [stall] #2"));
  assert.throws(() => alert("@reader [stall] #2 @coordinator"));
  alert();
  assert.throws(() => alert());
  tick(10);
  tick(11);
  assert.throws(() => alert());
  tick(12);
  alert();
  tick(13);
  tick(14);
  tick(15);
  alert();
  tick(16);
  assert(m.monitor?.dormant);
  assert.equal(m.wake_mode, "anything");
  assert(!monitorDue(m, 17 * TICK_MS));
  rows.push({ ...rows[0], seq: 3, text: "@monitor resume" });
  assert(tick(18));
  rows.push({ ...rows[0], seq: 4, text: "[done] finished" });
  assert(!tick(19));
  assert.equal(m.wake_mode, "anything");
  assert((await boardWait({ swarmDir: dir, agent: "coordinator", sinceSeq: 2, park: true })).parked);
});
