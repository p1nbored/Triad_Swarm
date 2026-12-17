import { writePlan, readPlan } from "../src/plan";
import assert from "node:assert/strict";
import test from "node:test";
import {
  existsSync,
  lstatSync,
  readFileSync,
  statSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { appendTranscript, readTranscript, mutateMembersDoc, BoardStore } from "../src/board_store";
import { boardRead, boardPost, boardWait, closeSwarm, initSwarm } from "../src/swarm_ops";
import { inspectMemberWorkspace } from "../src/workspace_mgr";
import { sandbox, git } from "./fixture";

test("init seeds native storage and safely refuses reused or unsafe IDs", (t) => {
  const { workspace, dir, roster, manage } = sandbox(t, true);
  assert.equal(roster().coordinator.model, "antigravity");
  assert.deepEqual(roster().coordinator.channels, ["*"]);
  assert(!existsSync(join(dir, "overview.json")));
  assert.throws(() => initSwarm({ workspace, swarmId: "test" }), /EEXIST/);
  assert.throws(() => initSwarm({ workspace, swarmId: "../escape" }));
  assert.match(readFileSync(join(workspace, ".git/info/exclude"), "utf8"), /^\/\.swarm\/$/m);
  assert.equal(git(workspace, "status", "--porcelain"), "");
  assert.equal(manage({ action: "status" }).action, "status");
});
test("models return suggestions or all twelve presets; only coordinator may rename", (t) => {
  const { manage, dir } = sandbox(t);
  const result = manage({ action: "models" });
  assert(result.action === "models");
  assert.equal(result.default_model, "opus-xhigh");
  assert.equal(result.models!.length, 10);
  const all = manage({ action: "models", all: true });
  assert(all.action === "models");
  assert.equal(all.models.length, 12);
  manage({ action: "add", name: "alice", brief: "Test" });
  assert.throws(() => manage({ action: "title", caller: "alice", title: "no" }), /coordinator/);
  manage({ action: "title", title: "First goal" });
  manage({ action: "title", title: "Revised title" });
  assert.equal(readPlan(dir), null);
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
  assert.equal(msgs.length, 2);
  assert(msgs.every((m) => m.kind === "brief"));
  assert.equal(roster()["worker-2"].last_read_seq, 1);
  for (const name of [
    "../bad",
    "A",
    "_bad",
    "a".repeat(25),
    "all",
    "main",
    "here",
    "user",
    "system",
    "coordinator",
    "coordinator-abc",
  ])
    assert.throws(() => manage({ action: "add", name, brief: "test" }));
  manage({ action: "add", name: "0_" + "a".repeat(22), brief: "valid" });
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
    manage({ action: "add", name: "isolated", workspace: mode, brief: "edit" });
    const m = roster().isolated,
      path = m.worktree_path!;
    assert.equal(git(path, "branch", "--show-current"), "swarm/test/isolated");
    assert.equal(statSync(join(path, ".git")).isDirectory(), mode === "branch");
    assert.equal(
      !!lstatSync(join(path, "node_modules"), { throwIfNoEntry: false })?.isSymbolicLink(),
      mode === "share",
    );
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
test("branch omits nested untracked dependency links and rejects tracked escapes without changing the source", (t) => {
  const { workspace, manage, roster, dir } = sandbox(t, true);
  const deps = ["node_modules", ".venv", "venv"];
  mkdirSync(join(workspace, "pkg"));
  for (const name of deps) {
    const dep = join(workspace, name);
    mkdirSync(dep);
    writeFileSync(join(dep, "sentinel"), "local");
    symlinkSync(dep, join(workspace, "pkg", name), "dir");
  }
  symlinkSync("../tracked", join(workspace, "pkg", "local"));
  manage({ action: "add", name: "copy", workspace: "branch", brief: "isolated" });
  const path = roster().copy.worktree_path!;
  for (const name of deps)
    assert.equal(lstatSync(join(path, "pkg", name), { throwIfNoEntry: false }), undefined);
  assert.equal(realpathSync(join(path, "pkg", "local")), join(path, "tracked"));
  git(workspace, "add", "-f", "pkg");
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
    "nested dependency links",
  );
  assert.throws(
    () => manage({ action: "add", name: "unsafe", workspace: "branch", brief: "isolated" }),
    /tracked symlink.*pkg/,
  );
  assert(!roster().unsafe);
  assert(!existsSync(join(dir, "worktrees", "unsafe")));
  assert.equal(new BoardStore(dir).readAll().length, 1);
  assert.equal(git(workspace, "status", "--porcelain"), "");
  for (const name of deps)
    assert.equal(readFileSync(join(workspace, "pkg", name, "sentinel"), "utf8"), "local");
});

test("non-git isolated copies exclude session files and never delete the caller directory", (t) => {
  const { manage, workspace, roster } = sandbox(t);
  writeFileSync(join(workspace, "file"), "original");
  for (const mode of ["share", "branch", "inherit"] as const) {
    manage({ action: "add", name: mode, workspace: mode, brief: "inspect" });
    assert.equal(roster()[mode].branch_name, null);
    const path = roster()[mode].worktree_path!;
    assert.equal(path === realpathSync(workspace), mode === "inherit");
    if (mode !== "inherit") {
      assert(!existsSync(join(path, ".swarm")));
      assert.equal(readFileSync(join(path, "file"), "utf8"), "original");
      writeFileSync(join(path, "file"), "changed");
    }
    manage({ action: "kill", name: mode });
    assert.equal(existsSync(path), mode === "inherit");
    assert.equal(readFileSync(join(workspace, "file"), "utf8"), "original");
    assert(existsSync(workspace));
  }
});
test("fork and model changes preserve transcript, resume only on matching runtime", (t) => {
  const { manage, dir, roster } = sandbox(t);
  manage({ action: "add", name: "parent", model: "opus", brief: "test" });
  appendTranscript(dir, "parent", { kind: "text", text: "past answer" });
  mutateMembersDoc(dir, (d) =>
    Object.assign(d.members.parent, { session_id: "abc", session_runtime: "claude" }),
  );
  manage({ action: "add", name: "kid", caller: "parent", fork: "parent", model: "sonnet", brief: "follow" });
  manage({ action: "add", name: "cross", fork: "parent", model: "astra", brief: "check" });
  assert.deepEqual(roster().kid.pending_fork_session, { runtime: "claude", session_id: "abc" });
  assert.equal(roster().cross.pending_fork_session, null);
  assert(readTranscript(dir, "kid").some((e) => e.text === "past answer"));
  assert.throws(
    () => manage({ action: "model", caller: "kid", name: "parent", model: "astra" }),
    /Permission/,
  );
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
  assert.match(roster().parent.pending_run!, /switched/);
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
  assert.throws(() => manage({ action: "model", name: "kid", model: "sonnet-medium" }), /killed/);
  assert.throws(() => manage({ action: "add", name: "kid", brief: "revive" }), /killed/);
  assert.throws(() => manage({ action: "add", caller: "kid", name: "new", brief: "bad" }), /killed/);
});
test("read pagination and swarm_wait parking, immediate wake, polling, timeout and close", async (t) => {
  const { manage, dir, roster } = sandbox(t);
  manage({ action: "add", name: "dev", brief: "test" });
  const opts = { swarmDir: dir, agent: "dev" };
  const post = (text: string) => boardPost({ swarmDir: dir, agent: "coordinator", text });
  assert((await boardWait({ ...opts, park: true })).parked);
  assert((await boardWait({ ...opts, timeoutMs: 0 })).parked);
  post("incidental");
  const timeout = await boardWait({ ...opts, timeoutMs: 5 });
  assert("timed_out" in timeout && timeout.timed_out);
  const wait = boardWait({ ...opts, timeoutMs: 1000, wakeMode: "mentions" });
  post("@dev respond");
  assert((await wait).woke);
  assert.equal(roster().dev.last_park_blocked_seq, 3);
  boardRead(opts);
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
test("coordinator plan validates roster, unique coverage and UTF8 bytes without writing an overview", (t) => {
  const { dir, manage } = sandbox(t);
  manage({ action: "add", name: "dev", brief: "develop" });
  const plan = {
    goal: { title: "Build a live demo", line: "Wire tests" },
    tasks: { dev: "API" },
    threads: [{ id: "t-api", title: "API", goal: "Deliver API", tasks: ["dev"] }],
  };
  assert.throws(() => writePlan(dir, plan, "dev"));
  writePlan(dir, plan, "coordinator");
  assert.deepEqual(readPlan(dir), plan);
  for (const bad of [
    { ...plan, status: "active" },
    { ...plan, tasks: { dev: "字".repeat(30000) } },
    { ...plan, threads: [...plan.threads, ...plan.threads] },
  ])
    assert.throws(() => writePlan(dir, bad, "coordinator"));
  assert.deepEqual(readPlan(dir), plan);
});
test("an inherited helper pins the retired parent checkout until both are retired", (t) => {
  const { workspace, manage, roster } = sandbox(t, true);
  manage({
    action: "add",
    name: "owner",
    model: "opus",
    effort: "xhigh",
    workspace: "share",
    brief: "build",
  });
  manage({ action: "add", name: "helper", caller: "owner", brief: "review" });
  assert.equal(roster().helper.model_alias, "opus-xhigh");
  assert.equal(roster().helper.reasoning_effort, "xhigh");
  manage({ action: "model", name: "helper", effort: "max" });
  assert.equal(roster().helper.reasoning_effort, "max");
  assert.equal(roster().helper.model, "claude-opus-5.5-max");
  assert.equal(roster().helper.worktree_path, roster().owner.worktree_path);
  manage({ action: "kill", name: "owner" });
  assert.equal(roster().helper.status, "waiting");
  const path = roster().helper.worktree_path!;
  assert.notEqual(path, realpathSync(workspace));
  assert(existsSync(path));
  manage({ action: "kill", name: "helper" });
  assert(!existsSync(path));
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

for (const mode of ["share", "branch"] as const) {
  test(mode + " snapshots staged, unstaged, untracked and deleted files", (t) => {
    const { manage, workspace, roster } = sandbox(t, true);
    const tracked = join(workspace, "tracked");
    writeFileSync(tracked, "index\n");
    git(workspace, "add", "tracked");
    writeFileSync(tracked, "working copy\n");
    mkdirSync(join(workspace, "new"));
    writeFileSync(join(workspace, "new", "some file"), "untracked");
    writeFileSync(join(workspace, "removed"), "delete");
    git(workspace, "add", "removed");
    git(
      workspace,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "will delete",
      "--",
      "removed",
    );
    git(workspace, "rm", "-f", "removed");
    const before = git(workspace, "status", "--porcelain");
    manage({ action: "add", name: "snapshot", workspace: mode, brief: "read" });
    const dir = roster().snapshot.worktree_path!;
    assert.equal(git(dir, "show", ":tracked"), "index");
    assert.equal(readFileSync(join(dir, "tracked"), "utf8"), "working copy\n");
    assert.equal(readFileSync(join(dir, "new", "some file"), "utf8"), "untracked");
    assert(!existsSync(join(dir, "removed")));
    assert.equal(git(dir, "status", "--porcelain"), before);
    assert.equal(git(workspace, "status", "--porcelain"), before);
    manage({ action: "kill", name: "snapshot" });
  });
}
test("share never resets an existing branch", (t) => {
  const { manage, workspace, roster } = sandbox(t, true);
  git(workspace, "branch", "swarm/test/existing");
  assert.throws(() => manage({ action: "add", workspace: "share", name: "existing", brief: "edit" }));
  assert(!roster().existing);
});

test("posting and reading a later channel do not consume earlier unread work", async (t) => {
  const { dir, manage } = sandbox(t);
  const opts = { swarmDir: dir, agent: "coordinator" };
  boardPost({ ...opts, agent: "user", text: "@coordinator first" });
  boardPost({ ...opts, text: "outgoing" });
  manage({ action: "channel", op: "create", channel: "ops" });
  boardPost({ ...opts, agent: "user", text: "second", channel: "ops" });
  assert.equal(boardRead({ ...opts, channel: "ops" }).last_read_seq, 0);
  assert.deepEqual(
    boardRead({ ...opts, unreadOnly: true, markRead: false }).messages.map((m) => m.text),
    ["@coordinator first"],
  );
  const wait = await boardWait({ ...opts, park: true });
  assert.deepEqual(
    wait.messages.map((m) => m.seq),
    [1],
  );
  assert.equal(boardRead({ ...opts, unreadOnly: true }).last_read_seq, 4);
  manage({ action: "add", name: "child", brief: "continue", fork: "coordinator" });
  assert.match(readTranscript(dir, "child")[0].text, /@coordinator first/);
  manage({ action: "kill", name: "child" });
  manage({ action: "add", name: "other", brief: "continue", fork: "child" });
  assert.match(readTranscript(dir, "other")[0].text, /@coordinator first/);
});
