import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, lstatSync, readFileSync, statSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  appendTranscript,
  readTranscript,
  mutateMembersDoc,
  readOverviewDoc,
  raiseAttention,
  BoardStore,
} from "../src/board_store";
import { boardRead, boardPost, boardWait, closeSwarm, initSwarm, updateOverview } from "../src/swarm_ops";
import { inspectMemberWorkspace } from "../src/workspace_mgr";
import { sandbox, git } from "./fixture";

test("init seeds native storage and safely refuses reused or unsafe IDs", (t) => {
  const { workspace, dir, roster, manage } = sandbox(t, true);
  assert.equal(roster().coordinator.model, "antigravity");
  assert.deepEqual(roster().coordinator.channels, ["*"]);
  assert.equal(readOverviewDoc(dir).as_of_seq, 0);
  assert.throws(() => initSwarm({ workspace, swarmId: "test" }), /EEXIST/);
  assert.throws(() => initSwarm({ workspace, swarmId: "../escape" }));
  assert.match(readFileSync(join(workspace, ".git/info/exclude"), "utf8"), /^\/\.swarm\/$/m);
  assert.equal(git(workspace, "status", "--porcelain"), "");
  assert.equal(manage({ action: "status" }).action, "status");
});
test("models return suggestions or all seven aliases; only coordinator may rename", (t) => {
  const { manage, dir } = sandbox(t);
  const result = manage({ action: "models" });
  assert(result.action === "models");
  assert.equal(result.default_model, "astra");
  assert.equal(result.models!.length, 5);
  const all = manage({ action: "models", all: true });
  assert(all.action === "models");
  assert.equal(all.models.length, 7);
  manage({ action: "add", name: "alice", brief: "Test" });
  assert.throws(() => manage({ action: "title", caller: "alice", title: "no" }), /coordinator/);
  manage({ action: "title", title: "First goal" });
  manage({ action: "title", title: "Revised title" });
  assert.equal(readOverviewDoc(dir).goal, "First goal");
  assert.equal(manage({ action: "status" }).title, "Revised title");
});
test("single, copy and task assignments appear on main and invalid names cannot partly provision", (t) => {
  const { manage, roster, dir, workspace } = sandbox(t);
  manage({ action: "add", name: "worker", n: 2, brief: "Inspect" });
  manage({ action: "add", name: "tasks", tasks: ["one", "two"], brief: "Check" });
  assert.equal(roster()["worker-1"].worktree_path, realpathSync(workspace));
  assert.match(roster()["tasks-2"].brief!, /two/);
  const msgs = new BoardStore(dir).readAll();
  assert(msgs.every((m) => m.channel === "main"));
  assert(msgs.some((m) => m.text === "@worker-2 Inspect"));
  for (const name of ["../bad", "all", "main", "here", "user", "system", "coordinator", "coordinator-abc"])
    assert.throws(() => manage({ action: "add", name, brief: "test" }));
  manage({ action: "add", name: "copy-2", brief: "Already here" });
  assert.throws(() => manage({ action: "add", name: "copy", n: 3, brief: "test" }));
  assert(!roster()["copy-1"]);
});
for (const mode of ["share", "branch"] as const) {
  test(mode + " isolates edits, symlinks only untracked dependencies and cleans up", (t) => {
    const { workspace, manage, roster } = sandbox(t, true);
    mkdirSync(join(workspace, "node_modules"));
    mkdirSync(join(workspace, "venv"));
    writeFileSync(join(workspace, "venv/tracked"), "tracked");
    git(workspace, "add", "-f", "venv/tracked");
    git(
      workspace,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "dependency",
    );
    manage({ action: "add", name: "isolated", workspaceMode: mode, brief: "edit" });
    const m = roster().isolated,
      path = m.worktree_path!;
    assert.equal(git(path, "branch", "--show-current"), "swarm/test/isolated");
    assert.equal(statSync(join(path, ".git")).isDirectory(), mode === "branch");
    assert(lstatSync(join(path, "node_modules")).isSymbolicLink());
    assert(!lstatSync(join(path, "venv")).isSymbolicLink());
    assert.equal(git(path, "status", "--porcelain"), "");
    writeFileSync(join(path, "tracked"), "edited");
    assert.deepEqual(inspectMemberWorkspace(path).changed_files, ["tracked"]);
    assert.equal(readFileSync(join(workspace, "tracked"), "utf8"), "base\n");
    manage({ action: "kill", name: "isolated" });
    assert(!existsSync(path));
    assert(!git(workspace, "worktree", "list", "--porcelain").includes(path));
  });
}
test("non-git share/branch fallback and inherit never delete the caller directory", (t) => {
  const { manage, workspace, roster } = sandbox(t);
  for (const mode of ["share", "branch", "inherit"] as const) {
    manage({ action: "add", name: mode, workspaceMode: mode, brief: "inspect" });
    assert.equal(roster()[mode].branch_name, null);
    manage({ action: "kill", name: mode });
    assert(existsSync(workspace));
  }
});
test("fork and model changes preserve transcript, resume only on matching runtime", (t) => {
  const { manage, dir, roster } = sandbox(t);
  manage({ action: "add", name: "parent", model: "opus", brief: "test" });
  appendTranscript(dir, "parent", { kind: "text", text: "past answer" });
  mutateMembersDoc(dir, (d) => Object.assign(d.members.parent, { session_id: "abc", session_runtime: "claude" }));
  manage({ action: "add", name: "kid", caller: "parent", fork: "parent", model: "sonnet", brief: "follow" });
  manage({ action: "add", name: "cross", fork: "parent", model: "astra", brief: "check" });
  assert.deepEqual(roster().kid.pending_fork_session, { runtime: "claude", session_id: "abc" });
  assert.equal(roster().cross.pending_fork_session, null);
  assert(readTranscript(dir, "kid").some((e) => e.text === "past answer"));
  assert.throws(() => manage({ action: "model", caller: "kid", name: "parent", model: "astra" }), /Permission/);
  manage({ action: "model", caller: "parent", name: "kid", model: "opus" });
  mutateMembersDoc(dir, (d) => {
    d.members.parent.status = "working";
  });
  assert.throws(() => manage({ action: "model", name: "parent", model: "sonnet" }), /working/);
  manage({ action: "model", caller: "parent", model: "sonnet" });
  assert.equal(roster().parent.session_id, "abc");
  manage({ action: "model", caller: "parent", model: "astra-xhigh" });
  assert.equal(roster().parent.session_id, null);
  assert.equal(roster().parent.provider, "codex");
  assert(readTranscript(dir, "parent").some((e) => e.text === "past answer"));
  assert(roster().parent.last_nudged_seq! > roster().parent.last_read_seq);
});
test("kill permissions, permanent names and independently owned helpers", (t) => {
  const { manage, roster } = sandbox(t);
  manage({ action: "add", name: "parent", brief: "test" });
  manage({ action: "add", name: "kid", caller: "parent", brief: "follow" });
  manage({ action: "add", name: "grandkid", caller: "kid", brief: "follow" });
  assert.throws(() => manage({ action: "kill", name: "coordinator" }));
  assert.throws(() => manage({ action: "kill", caller: "kid", name: "parent" }));
  manage({ action: "kill", caller: "parent", name: "kid" });
  assert.equal(roster().grandkid.status, "waiting");
  assert.throws(() => manage({ action: "model", name: "kid", model: "haiku" }), /killed/);
  assert.throws(() => manage({ action: "add", name: "kid", brief: "revive" }), /killed/);
  assert.throws(() => manage({ action: "add", caller: "kid", name: "new", brief: "bad" }), /killed/);
});
test("read pagination and board_wait parking, immediate wake, polling, timeout and close", async (t) => {
  const { manage, dir, roster } = sandbox(t);
  manage({ action: "add", name: "dev", brief: "test" });
  const opts = { swarmDir: dir, agent: "dev" };
  const post = (text: string) => boardPost({ swarmDir: dir, agent: "coordinator", text });
  assert((await boardWait({ ...opts, park: true })).woke);
  assert((await boardWait({ ...opts, timeoutMs: 0 })).parked);
  post("incidental");
  const timeout = await boardWait({ ...opts, timeoutMs: 5 });
  assert("timed_out" in timeout && timeout.timed_out);
  const wait = boardWait({ ...opts, timeoutMs: 1000, wakeMode: "mentions" });
  post("@dev respond");
  assert((await wait).woke);
  post("one");
  post("two");
  assert.equal(boardRead({ ...opts, unreadOnly: true, markRead: false }).messages.length, 2);
  boardRead({ ...opts, unreadOnly: true, limit: 1 });
  assert.deepEqual(
    boardRead({ ...opts, unreadOnly: true }).messages.map((m) => m.text),
    ["two"],
  );
  const pending = boardWait({ ...opts, timeoutMs: 1000 });
  await closeSwarm(opts);
  const stopped = await pending;
  assert("reason" in stopped && stopped.reason === "closed");
  assert.equal(roster().dev.status, "stopped");
});
test("overview tracks head, clears individual alerts and fits the byte cap", (t) => {
  const { dir } = sandbox(t);
  raiseAttention(dir, { id: "warn", kind: "info", title: "test" });
  boardPost({ swarmDir: dir, agent: "coordinator", text: "note" });
  const o = updateOverview({
    swarmDir: dir,
    goal: "goal",
    summary: "summary",
    groups: [{ id: "g", title: "Work", owners: ["dev"], status: "running", refs: [1] }],
    screenshots: [{ id: "s", path: "example.png", caption: "Example" }],
    clearAttentionId: "warn",
  });
  assert.equal(o.as_of_seq, 1);
  assert.equal(o.groups[0].refs![0], 1);
  assert.equal(o.screenshots[0].id, "s");
  assert.deepEqual(o.attention, []);
  updateOverview({ swarmDir: dir, summary: "字".repeat(70000) });
  assert(statSync(join(dir, "overview.json")).size <= 65536);
});

test("an inherited helper keeps a usable cwd after its parent worktree is removed", (t) => {
  const { workspace, manage, roster } = sandbox(t, true);
  manage({ action: "add", name: "owner", model: "opus", workspaceMode: "share", brief: "build" });
  manage({ action: "add", name: "helper", caller: "owner", brief: "review" });
  assert.equal(roster().helper.model_alias, "opus");
  assert.equal(roster().helper.worktree_path, roster().owner.worktree_path);
  manage({ action: "kill", name: "owner" });
  assert.equal(roster().helper.status, "waiting");
  assert.equal(roster().helper.worktree_path, realpathSync(workspace));
});
test("transcript pages retain order and bound individual events; board references remain addressable by seq", (t) => {
  const { dir } = sandbox(t);
  for (const text of ["first", "second", "long".repeat(5000)])
    appendTranscript(dir, "coordinator", { kind: "text", text, turn: 2 });
  assert.deepEqual(
    readTranscript(dir, "coordinator", { sinceIndex: 1, limit: 1 }).map((e) => e.text),
    ["second"],
  );
  assert.equal(readTranscript(dir, "coordinator", { sinceIndex: -1 })[0].text.length, 8192);
  const b = new BoardStore(dir);
  const first = b.append({ agent: "coordinator", text: "first" });
  const cursor = b.readFrom();
  b.append({ agent: "user", text: "@coordinator see #1, also #1" });
  const next = b.readFrom(cursor.nextOffset, first.seq);
  assert.equal(next.messages.length, 1);
  assert.deepEqual(next.messages[0].refs, [1]);
  assert.deepEqual(next.messages[0].mentions, ["coordinator"]);
  assert.equal(next.lastSeq, b.headSeq());
});
