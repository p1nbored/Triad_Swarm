import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const uri = "ui://triad-swarm/board.html";
const mock = join(root, "engine/test/fixtures/worker.cjs");
const watcher = join(root, "skills/triad/scripts/watch_board.mjs");

async function fixture(t) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "swarm-host-")));
  const workspace = join(tmp, "repo");
  const data = join(tmp, "data");
  mkdirSync(workspace);
  const clients = [];
  const dirs = new Set();
  t.after(async () => {
    try {
      for (const dir of dirs) {
        const doc = JSON.parse(readFileSync(join(dir, "members.json")));
        if (doc.status !== "closed" && doc.format_version === 2)
          execFileSync(join(root, "engine/bin/swarm-engine"), ["close", "--swarm-dir", dir]);
      }
    } finally {
      for (const client of clients) await client.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  async function connect(conversation = "") {
    const client = new Client({ name: "test-pane", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(root, "agy-server/dist/index.cjs"), "--plugin-root=" + root, "--data-dir=" + data],
        env: {
          PATH: process.env.PATH,
          SWARM_CONVERSATION_ID: conversation,
          TMPDIR: tmp,
          GIT_CEILING_DIRECTORIES: tmp,
          SWARM_CODEX_BIN: mock,
          SWARM_CLAUDE_BIN: mock,
          SWARM_TEST_CONTROL: tmp,
        },
      }),
    );
    clients.push(client);
    return client;
  }
  const client = await connect();
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    assert.ok(!res.isError, JSON.stringify(res.content));
    const value = res.structuredContent ?? res.content[0].text;
    if (value.swarm_dir) dirs.add(value.swarm_dir);
    if (value.board) dirs.add(value.board);
    return value;
  };
  return { tmp, workspace, data, client, call, connect };
}

test("nine tools expose the native pane entrypoints and exact visibility", async (t) => {
  const { client } = await fixture(t);
  const { tools } = await client.listTools();
  const names = [
    "swarm",
    "post_message",
    "read_board",
    "swarm_wait",
    "swarm_pane",
    "app_poll_swarm",
    "app_manage_swarm",
    "app_get_transcript",
    "app_load_media",
  ];
  assert.deepEqual(tools.map((t) => t.name).sort(), names.sort());
  for (const tool of tools) {
    assert.deepEqual(
      tool._meta.ui.visibility,
      tool.name === "swarm_pane" ? ["model", "app"] : [tool.name.startsWith("app_") ? "app" : "model"],
    );
  }
  const pane = tools.find((t) => t.name === "swarm_pane");
  assert.equal(pane._meta.ui.resourceUri, uri);
  assert.deepEqual(pane._meta["com.google.antigravity/ui"].entrypoints, [
    { type: "aux_pane", title: "Swarm" },
  ]);
  assert.equal(pane.inputSchema.required?.length ?? 0, 0);
  const schema = (name) => tools.find((t) => t.name === name).inputSchema;
  assert.deepEqual(schema("swarm_wait").required, ["since"]);
  assert.deepEqual(Object.keys(schema("read_board").properties).sort(), [
    "channel",
    "limit",
    "seqs",
    "since",
    "status",
  ]);
  assert.deepEqual(schema("app_manage_swarm").properties.action.enum, ["add", "model", "kill", "doctor"]);
  for (const [name, args] of [
    ["swarm_wait", {}],
    ["read_board", { since_seq: 0 }],
    ["app_manage_swarm", { action: "doctor", probe: true }],
    ["app_manage_swarm", { action: "close" }],
  ]) {
    assert((await client.callTool({ name, arguments: args })).isError);
  }
});

test("resource serves the built single-file Swarm app", async (t) => {
  const { client } = await fixture(t);
  const { resources } = await client.listResources();
  assert.deepEqual(
    resources.map((r) => r.uri),
    [uri],
  );
  const {
    contents: [res],
  } = await client.readResource({ uri });
  assert.equal(res.mimeType, "text/html;profile=mcp-app");
  assert.deepEqual(res._meta.ui.csp, {
    connectDomains: [],
    resourceDomains: ["https://fonts.googleapis.com", "https://fonts.gstatic.com"],
    frameDomains: [],
    baseUriDomains: [],
  });
  assert.equal(res.text, readFileSync(join(root, "ui/dist/board.html"), "utf8"));
  assert.match(res.text, /<title>Swarm<\/title>/);
});

test("models and OAuth doctor work before init and empty pane/poll are usable", async (t) => {
  const { call, workspace } = await fixture(t);
  const { models } = await call("swarm", { action: "models", all: true });
  assert.deepEqual(models, Object.keys(JSON.parse(readFileSync(join(root, "models.json"))).models));
  assert.equal((await call("swarm", { action: "models" })).suggested.length, 10);
  assert.match((await call("swarm", { action: "status" })).status, /no swarm/);
  for (const probe of [undefined, false]) {
    const report = await call("app_manage_swarm", { action: "doctor", probe });
    assert(report.ok);
    assert.equal(report.checks.length, 5);
  }
  assert.equal((await call("swarm", { action: "doctor", probe: false })).ok, true);
  for (const tool of ["swarm_pane", "app_poll_swarm"])
    assert.equal((await call(tool, { workspace_dir: workspace })).has_swarm, false);
});

test("explicit selection stays local to one transport or trusted conversation", async (t) => {
  const { call, workspace, connect } = await fixture(t);
  const run = await call("swarm", { action: "new", workspace_dir: workspace, title: "First" });
  assert.equal(run.watcher_script, watcher);
  await call("swarm", { action: "title", title: "Second" });
  const other = await connect();
  const poll = async (c, args = {}) =>
    (await c.callTool({ name: "app_poll_swarm", arguments: args })).structuredContent;
  assert.equal((await poll(other)).has_swarm, false);
  assert.equal((await poll(other, { workspace_dir: workspace })).members_state.title, "Second");
  const bound = await connect("my-conversation");
  const r = await bound.callTool({ name: "swarm", arguments: { action: "new", workspace_dir: workspace } });
  const reader = await connect("my-conversation");
  assert.equal((await poll(reader)).swarm_id, r.structuredContent.swarm_id);
  assert(
    (await reader.callTool({ name: "app_poll_swarm", arguments: { swarm_dir: run.swarm_dir } })).isError,
  );
  assert.equal((await poll(other, { workspace_dir: workspace })).has_swarm, false);
});
test("native paging, filtered read, status, blocked wait, tail delta, history and rewrite guards", async (t) => {
  const { call, workspace, client } = await fixture(t);
  const { swarm_dir } = await call("swarm", { action: "new", workspace_dir: workspace });
  const post = (text) => call("post_message", { text });
  const initial = await post("one");
  assert.deepEqual(initial, { status: "posted", seq: 1, channel: "main" });
  const before = await call("app_poll_swarm");
  assert.equal(before.read_only, false);
  assert((await call("app_poll_swarm", { etag: before.etag })).not_modified);
  const native = (...args) =>
    execFileSync(join(root, "engine/bin/swarm-engine"), [
      "post",
      "--agent",
      "user",
      "--swarm-dir",
      swarm_dir,
      ...args,
    ]);
  native("--text", "@coordinator Second");
  const req = { since_seq: 1, known: 1, roster_key: before.roster_key, etag: before.etag };
  const delta = await call("app_poll_swarm", req);
  assert(delta.is_delta);
  assert.equal(delta.messages[0].seq, 2);
  assert.equal(delta.members_state.members[0].unread_count, 1);
  assert.match(await call("swarm_wait", { since: 2 }), /New board messages/);
  assert.match(await call("read_board", { status: true }), /parked on/);
  const read = await call("read_board", { since: 1 });
  assert.equal(read.messages.length, 1);
  assert.equal(read.head, 2);
  assert(read.messages[0].time);
  assert.match(await call("swarm_wait", { since: 2 }), /Waiting for mentions/);
  assert.equal((await call("swarm", { action: "status" })).members[0].state, "waiting");
  await post("three #1");
  const latest = await call("app_poll_swarm", { tail: 1 });
  assert.equal(latest.messages_offset, 2);
  assert.equal(latest.pinned_messages[0].seq, 1);
  const hist = { mode: "history", before: 2, before_seq: 3, roster_key: latest.roster_key };
  assert.deepEqual(
    (await call("app_poll_swarm", hist)).messages.map((x) => x.seq),
    [1, 2],
  );
  assert((await call("app_poll_swarm", { ...hist, before_seq: 2 })).stale);
  assert((await call("app_poll_swarm", { ...hist, from_seq: 99 })).not_found);
  assert(!(await call("app_poll_swarm", { since_seq: 1 })).is_delta);
  const file = join(swarm_dir, "board.jsonl");
  writeFileSync(file, readFileSync(file, "utf8").replace("one", "ONE"));
  assert(!(await call("app_poll_swarm", req)).is_delta);
  assert((await call("app_poll_swarm", hist)).stale);
  const current = await call("app_poll_swarm");
  await call("swarm", { action: "channel", op: "create", channel: "ops" });
  assert(
    !(await call("app_poll_swarm", { known: 3, since_seq: 3, roster_key: current.roster_key })).is_delta,
  );
  assert((await client.callTool({ name: "post_message", arguments: { text: "@#main hi" } })).isError);
  assert((await post("@missing")).warnings.length);
  assert.equal((await post("字".repeat(21000))).status, "posted");
  assert((await client.callTool({ name: "post_message", arguments: { text: "字".repeat(23000) } })).isError);
});
test("reserved main mentions in public assignments fail before provisioning any worker", async (t) => {
  const { call, client, workspace } = await fixture(t);
  const { swarm_dir } = await call("swarm", { action: "new", workspace_dir: workspace });
  for (const input of [{ brief: "@#main assign" }, { brief: "assign", tasks: ["first", "second @#MAIN!"] }]) {
    const res = await client.callTool({
      name: "swarm",
      arguments: { action: "add", name: "alice", workspace: "branch", ...input },
    });
    assert(res.isError);
    assert.match(res.content[0].text, /@#main/);
    assert.equal(readFileSync(join(swarm_dir, "board.jsonl"), "utf8"), "");
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(swarm_dir, "members.json"))).members), [
      "coordinator",
    ]);
    for (const dir of ["worktrees", "transcripts"]) assert.deepEqual(readdirSync(join(swarm_dir, dir)), []);
  }
});

test("subscription rejection leaves the claim unread until a new mention retries the entire delta", async (t) => {
  const { call, workspace, tmp } = await fixture(t);
  const { swarm_dir } = await call("swarm", { action: "new", workspace_dir: workspace });
  const runtime = () => JSON.parse(readFileSync(join(swarm_dir, ".runtime.json"))).current.members.alice;
  const roster = () => JSON.parse(readFileSync(join(swarm_dir, "members.json"))).members.alice;
  const prompts = () =>
    readFileSync(join(tmp, "alice.calls"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).prompt);
  async function afterTurn(turn) {
    for (let i = 0; i < 100; i++) {
      if (runtime().turns >= turn && runtime().claimed_seq === undefined && roster().status === "waiting") {
        const snap = await call("app_poll_swarm");
        return snap.members_state.members.find((m) => m.name === "alice");
      }
      await delay(60);
    }
    assert.fail("Timed out waiting for turn " + turn);
  }
  await call("swarm", { action: "add", name: "alice", model: "opus-high", brief: "Initial assignment" });
  await afterTurn(1);
  assert.equal(runtime().delivered_seq, 1);
  const marker = join(tmp, "key-login");
  writeFileSync(marker, "");
  await call("post_message", { text: "@alice check undelivered text" });
  const failed = await afterTurn(2);
  assert.match(failed.failure.text, /subscription login/);
  assert.equal(runtime().delivered_seq, 1);
  assert.equal(roster().last_read_seq, 1);
  assert.equal(failed.unread_count, 1);
  assert.doesNotMatch(
    (await call("app_poll_swarm", { mode: "raw" })).raw.members,
    /retry_after_seq|claimed_seq|delivered_seq/,
  );
  assert.equal(prompts().length, 1);
  rmSync(marker);
  await delay(650);
  assert.equal(runtime().turns, 2, "no retry on the same mention");
  await call("post_message", { text: "@alice please retry" });
  const recovered = await afterTurn(3);
  assert.equal(runtime().delivered_seq, 3);
  assert.equal(roster().last_read_seq, 3);
  assert.equal(recovered.unread_count, 0);
  assert.equal(prompts().length, 2);
  assert.deepEqual(prompts()[1].split("\n"), [
    "[#2 #main @coordinator] @alice check undelivered text",
    "[#3 #main @coordinator] @alice please retry",
  ]);
});

test("CLI worker add, live transcript, channel subscriptions, hot-swap, kill and close", async (t) => {
  const { call, workspace } = await fixture(t);
  await call("swarm", { action: "new", workspace_dir: workspace });
  const add = await call("swarm", {
    action: "add",
    workspace_dir: workspace,
    name: "reader",
    brief: "Read files",
    model: "opus",
    reasoning_effort: "low",
    workspace: "inherit",
  });
  assert.equal(add.name, "reader");
  assert(add.conversation_id);
  assert.equal(add.model_display_name, "Claude Opus 5.5 (Low)");
  async function waitForTurn() {
    for (let i = 0; i < 100; i++) {
      const snap = await call("app_poll_swarm");
      const worker = snap.members_state.members.find((m) => m.name === "reader");
      if (worker.status === "waiting" && worker.steps > 0) return snap;
      await delay(80);
    }
    assert.fail("Worker did not finish");
  }
  const initial = await waitForTurn();
  assert.equal(initial.daemon_alive, true);
  assert.equal(initial.default_model, "opus-high");
  assert.equal(initial.members_state.members.find((m) => m.name === "reader").reasoning_effort, "low");
  const page = await call("app_get_transcript", { member: "reader", since_index: 1, limit: 2 });
  assert.equal(page.offset, 1);
  assert.equal(page.events.length, 2);
  const full = await call("app_get_transcript", { member: "reader" });
  assert.ok(full.events.some((e) => e.kind === "thinking"));
  assert.deepEqual(page.events, full.events.slice(1, 3));
  assert.equal(full.total, full.events.length);
  await call("swarm", { action: "channel", op: "create", channel: "audit" });
  await call("post_message", { channel: "audit", text: "Private before subscription" });
  await call("swarm", { action: "channel", op: "subscribe", channel: "audit", name: "reader" });
  await call("post_message", { channel: "audit", text: "Visible after subscription" });
  const snap = await call("app_poll_swarm");
  assert.equal(snap.members_state.members.find((m) => m.name === "reader").unread_count, 1);
  await call("app_manage_swarm", { action: "model", name: "reader", model: "astra", effort: "xhigh" });
  const status = await call("swarm", { action: "status" });
  assert.match(status.members.find((m) => m.name === "reader").model, /astra-xhigh/);
  const raw = await call("app_poll_swarm", { mode: "raw" });
  assert.doesNotMatch(
    JSON.stringify([initial, raw, full]),
    /session_id|active_pid|daemon_pid|pending_fork_session|Inspecting assignment/,
  );
  assert.doesNotMatch(
    readFileSync(join(initial.swarm_dir, "members.json"), "utf8"),
    /session_id|_pid|pending_fork_session/,
  );
  await call("swarm", { action: "kill", name: "reader" });
  assert.equal(
    (await call("app_poll_swarm")).members_state.members.find((m) => m.name === "reader").status,
    "killed",
  );
  await call("swarm", { action: "close" });
  assert.equal((await call("app_poll_swarm")).daemon_alive, false);
});

test("watcher checks historical channel membership and ignores self, settled and control", async (t) => {
  const { call, workspace } = await fixture(t);
  const { swarm_dir } = await call("swarm", { action: "new", workspace_dir: workspace });
  const run = (mode = "mentions") =>
    JSON.parse(
      execFileSync(process.execPath, [
        watcher,
        "--swarm-dir",
        swarm_dir,
        "--timeout-sec",
        "0",
        "--since-seq",
        "0",
        "--wake-mode",
        mode,
      ]),
    );
  await call("post_message", { text: "@all" });
  await call("swarm", { action: "channel", op: "create", channel: "ops" });
  assert.equal(run().status, "watch_window_elapsed");
  execFileSync(join(root, "engine/bin/swarm-engine"), [
    "post",
    "--agent",
    "user",
    "--swarm-dir",
    swarm_dir,
    "--text",
    "@#ops update",
  ]);
  await call("swarm", { action: "channel", op: "archive", channel: "ops" });
  assert.equal(run().status, "mentions");
  assert.equal(run("anything").status, "anything");
  await call("swarm", { action: "close" });
  assert.equal(run().status, "swarm_closed");
});
test("oversized boards page by UTF-8 wire size across snapshots, deltas and history without closing stdio", async (t) => {
  const { call, client, workspace } = await fixture(t);
  const { swarm_dir } = await call("swarm", { action: "new", workspace_dir: workspace });
  await call("swarm", { action: "channel", op: "create", channel: "ops" });
  await call("post_message", { text: "first" });
  await call("post_message", { text: "second" });
  const small = await call("app_poll_swarm", { tail: 1 });
  assert.deepEqual(small.channel_counts, { main: 2, ops: 1 });
  assert.equal(small.non_control_count, 2);
  const file = join(swarm_dir, "board.jsonl");
  const rows = Array.from({ length: 165 }, (_, i) =>
    JSON.stringify({
      seq: i + 4,
      agent: "coordinator",
      ts: new Date().toISOString(),
      text: "字".repeat(21_666) + '"\\',
    }),
  );
  writeFileSync(file, readFileSync(file, "utf8") + rows.join("\n") + "\n");
  const poll = async (args) => {
    const page = await call("app_poll_swarm", args);
    assert(Buffer.byteLength(JSON.stringify(page)) <= 3_500_000);
    return page;
  };
  const full = await poll({});
  const delta = await poll({ known: 3, since_seq: 3, roster_key: small.roster_key });
  assert.equal(delta.is_delta, false);
  assert.equal(delta.messages_offset, full.messages_offset);
  assert(full.messages_offset > 0 && full.messages.length > 0);
  assert.equal(full.total_messages, 168);
  const seqs = full.messages.map((m) => m.seq);
  let before = full.messages_offset;
  while (before > 0) {
    const page = await poll({
      mode: "history",
      roster_key: full.roster_key,
      before,
      before_seq: seqs[0],
      limit: before,
    });
    assert(page.offset < before);
    assert.equal(page.offset + page.messages.length, before);
    seqs.unshift(...page.messages.map((m) => m.seq));
    before = page.offset;
  }
  assert.deepEqual(
    seqs,
    Array.from({ length: 168 }, (_, i) => i + 1),
  );
  const raw = await client.callTool({ name: "app_poll_swarm", arguments: { mode: "raw" } });
  assert(raw.isError);
  assert.match(raw.content[0].text, /Raw file exceeds MCP transport size limit/);
  assert.equal((await poll({ tail: 1 })).messages[0].seq, 168);
});

test("registered 8 MiB frame pages over stdio and rechecks registration and image bytes on every call", async (t) => {
  const { call, client, workspace } = await fixture(t);
  const { swarm_dir } = await call("swarm", { action: "new", workspace_dir: workspace });
  const path = join(workspace, "image.png");
  const png = Buffer.alloc(8 * 1024 * 1024, 171);
  Buffer.from("89504e470d0a1a0a", "hex").copy(png);
  writeFileSync(path, png);
  const roster = join(swarm_dir, "members.json");
  const d = JSON.parse(readFileSync(roster));
  d.members.photographer = { role: "worker", status: "waiting", model: "opus-high" };
  writeFileSync(roster, JSON.stringify(d));
  const file = join(swarm_dir, "board.jsonl");
  const post =
    JSON.stringify({
      agent: "photographer",
      seq: 1,
      ts: new Date().toISOString(),
      text: "Screenshot: " + path,
    }) + "\n";
  writeFileSync(file, post);
  assert.equal((await call("app_poll_swarm")).frames[0].path, path);
  const parts = [];
  let offset, mtime;
  do {
    const page = await call("app_load_media", { path, offset });
    assert.equal(page.mime_type, "image/png");
    assert.equal(page.total_bytes, png.length);
    assert.equal(page.offset, offset ?? 0);
    assert.equal(page.data_url, undefined);
    assert(Number.isFinite(page.mtime_ms));
    mtime ??= page.mtime_ms;
    assert.equal(page.mtime_ms, mtime);
    const bytes = page.next_offset - page.offset;
    assert(bytes > 0 && bytes <= 1_572_864);
    if (!page.complete) assert.equal(bytes % 3, 0);
    assert.equal(page.complete, page.next_offset === png.length);
    assert.equal(Buffer.byteLength(page.chunk_base64, "base64"), bytes);
    parts.push(page.chunk_base64);
    offset = page.next_offset;
  } while (offset < png.length);
  assert.equal(parts.length, 6);
  assert(Buffer.from(parts.join(""), "base64").equals(png));
  assert((await call("app_poll_swarm")).has_swarm);
  assert.equal((await call("app_load_media", { path, offset: 0, max_bytes: 8 })).next_offset, 6);
  async function reject(args) {
    assert((await client.callTool({ name: "app_load_media", arguments: { path, ...args } })).isError);
  }
  for (const args of [{ offset: -1 }, { offset: png.length }, { max_bytes: 2 }]) await reject(args);
  writeFileSync(file, "");
  await reject({ offset: 6 });
  writeFileSync(file, post);
  writeFileSync(path, Buffer.alloc(16));
  await reject({ offset: 6 });
  writeFileSync(path, Buffer.concat([png, Buffer.alloc(1)]));
  await reject({ offset: 6 });
  assert((await call("app_poll_swarm")).has_swarm);
});

test("legacy read-only fallback, registered image boundaries and transcript privacy", async (t) => {
  const { call, workspace, tmp, client } = await fixture(t);
  const { swarm_dir } = await call("swarm", { action: "new", workspace_dir: workspace });
  const roster = join(swarm_dir, "members.json");
  await call("swarm", { action: "channel", op: "create", channel: "archive" });
  const current = await call("app_poll_swarm");
  const d = JSON.parse(readFileSync(roster));
  delete d.format_version;
  delete d.revision;
  writeFileSync(roster, JSON.stringify(d));
  const converted = await call("app_poll_swarm", { etag: current.etag });
  assert.equal(converted.read_only, true);
  assert.equal(converted.not_modified, false);
  const unchanged = await call("app_poll_swarm", { etag: converted.etag });
  assert.equal(unchanged.not_modified, true);
  assert.equal(unchanged.read_only, true);
  const listing = await call("swarm", { action: "channel", op: "list" });
  assert.deepEqual(
    listing.channels.map((c) => c.name),
    ["archive"],
  );
  assert.equal(readFileSync(roster, "utf8"), JSON.stringify(d));
  d.members.reader = {
    role: "worker",
    model: "astra",
    status: "waiting",
    session_id: "private-thread",
    active_pid: 77,
  };
  writeFileSync(roster, JSON.stringify(d));
  const legacy = { version: 1, goal: "Old", groups: [], screenshots: [], attention: [] };
  writeFileSync(join(swarm_dir, "overview.json"), JSON.stringify(legacy));
  const image = join(workspace, "registered.png"),
    unlisted = join(workspace, "unlisted.png"),
    esc = join(workspace, "escape.png");
  const sample = Buffer.from("89504e470d0a1a0a", "hex");
  for (const path of [image, unlisted, join(tmp, "outside.png")]) writeFileSync(path, sample);
  symlinkSync(join(tmp, "outside.png"), esc);
  const rows = [image, esc, unlisted, image].map((path, i) => ({
    seq: i + 1,
    agent: i === 2 ? "coordinator" : "reader",
    ts: new Date().toISOString(),
    text: "Screenshot: " + path + " | " + "x".repeat(100),
  }));
  writeFileSync(join(swarm_dir, "board.jsonl"), rows.map((x) => JSON.stringify(x)).join("\n") + "\n");
  const snap = await call("app_poll_swarm");
  assert.deepEqual(snap.overview, legacy);
  assert.deepEqual(
    snap.frames.map((f) => f.seq),
    [2, 4],
  );
  assert.equal(snap.frames[1].caption.length, 80);
  assert.deepEqual(await call("app_load_media", { path: image }), {
    ok: true,
    mime_type: "image/png",
    data_url: "data:image/png;base64," + sample.toString("base64"),
    total_bytes: sample.length,
    complete: true,
  });
  for (const path of [esc, unlisted, join(tmp, "outside.png")])
    assert((await client.callTool({ name: "app_load_media", arguments: { path } })).isError);
  writeFileSync(image, Buffer.alloc(8388609));
  assert((await client.callTool({ name: "app_load_media", arguments: { path: image } })).isError);
  const file = join(swarm_dir, "transcripts", "reader.jsonl");
  writeFileSync(
    file,
    [
      { kind: "thinking", text: "PRIVATE" },
      { kind: "command", text: "OPENAI_API_KEY=SECRET" },
    ]
      .map((v) => JSON.stringify(v))
      .join("\n") + "\n",
  );
  const tr = await call("app_get_transcript", { member: "reader" });
  assert.doesNotMatch(JSON.stringify(tr), /PRIVATE|SECRET/);
  const raw = await call("app_poll_swarm", { mode: "raw" });
  assert.doesNotMatch(JSON.stringify([raw, snap]), /private-thread|active_pid|session_id/);
  assert((await client.callTool({ name: "app_get_transcript", arguments: { member: "unknown" } })).isError);
  assert((await client.callTool({ name: "post_message", arguments: { text: "forbidden" } })).isError);
  const old = readFileSync(roster, "utf8");
  await call("read_board", { since: 0 });
  assert.equal(readFileSync(roster, "utf8"), old);
  const plan = {
    goal: { title: "Replace the old goal", line: "Read from plan" },
    tasks: { reader: "Read" },
    threads: [{ id: "t", title: "Read", goal: "Read", tasks: ["reader"] }],
  };
  writeFileSync(join(swarm_dir, "plan.json"), JSON.stringify(plan));
  const next = await call("app_poll_swarm", { etag: snap.etag });
  assert.deepEqual(next.plan, plan);
  assert.equal(next.overview, null);
  const view = join(swarm_dir, "view.json");
  writeFileSync(view, JSON.stringify({ version: 1, headline: "Watching" }));
  assert.equal((await call("app_poll_swarm")).view.json.headline, "Watching");
  writeFileSync(view, "{");
  assert.equal((await call("app_poll_swarm")).view.json.headline, "Watching");
});
test("plugin, packages, MCP and UI ship as 1.0.0 with the configured entrypoints", async (t) => {
  const { client } = await fixture(t);
  const json = (path) => JSON.parse(readFileSync(join(root, path)));
  const plugin = json("plugin.json");
  assert.equal(plugin.version, "1.0.0");
  for (const pkg of ["engine", "ui", "agy-server"]) {
    assert.equal(json(pkg + "/package.json").version, plugin.version);
    const lock = json(pkg + "/package-lock.json");
    assert.equal(lock.version, plugin.version);
    assert.equal(lock.packages[""].version, plugin.version);
  }
  assert.equal(client.getServerVersion().version, plugin.version);
  const logo = readFileSync(join(root, plugin.logo), "utf8");
  assert.match(logo, /^<svg /);
  assert.doesNotMatch(logo, /<script|<foreignObject|href=/i);
  const { triad_swarm } = json("mcp_config.json").mcpServers;
  assert.equal(triad_swarm.command, "node");
  assert.equal(triad_swarm.args[0], "${PLUGIN_ROOT}/agy-server/dist/index.cjs");
  assert.equal(triad_swarm.env.SWARM_UI_HTML, "${PLUGIN_ROOT}/ui/dist/board.html");
  assert.match(readFileSync(join(root, "rules/AGENTS.md"), "utf8"), /skills\/triad\/SKILL.md/);
  assert.match(readFileSync(join(root, "skills/triad/SKILL.md"), "utf8"), /swarm_wait/);
});

test("transcript-derived alerts respect error settling, quota, stuck, daemon background and observers", async (t) => {
  const { utimesSync } = await import("node:fs");
  const { call, workspace } = await fixture(t);
  const { swarm_dir } = await call("swarm", { action: "new", workspace_dir: workspace });
  const roster = join(swarm_dir, "members.json");
  const d = JSON.parse(readFileSync(roster));
  delete d.format_version;
  delete d.revision;
  function step(n, value, age = 0) {
    const file = join(swarm_dir, "transcripts", n + ".jsonl");
    writeFileSync(file, JSON.stringify(value) + "\n");
    const time = (Date.now() - age) / 1000;
    utimesSync(file, time, time);
  }
  for (const n of ["quota", "failed", "slow", "background", "monitor", "retired"]) {
    d.members[n] = {
      model: "m",
      provider: "codex",
      role: n === "monitor" ? "monitor" : "worker",
      status: "working",
      killed: n === "retired",
    };
    step(n, { type: "GENERIC", status: "DONE", background: n === "background", text: "working" }, 610000);
  }
  writeFileSync(roster, JSON.stringify(d));
  step("quota", { type: "ERROR_MESSAGE", error: "429 capacity exhausted" });
  step("failed", { type: "GENERIC", status: "ERROR", error: "error after tool" });
  const snap = await call("app_poll_swarm");
  assert.deepEqual(snap.system_attention.map((x) => x.kind).sort(), ["quota", "stuck"]);
  step("failed", { type: "GENERIC", status: "ERROR", error: "error after tool" }, 61000);
  const after = await call("app_poll_swarm", { etag: snap.etag });
  assert.equal(after.not_modified, false);
  assert.deepEqual(after.system_attention.map((x) => x.kind).sort(), ["error", "quota", "stuck"]);
  assert.equal(after.system_attention.find((x) => x.kind === "error").member, "failed");
});
