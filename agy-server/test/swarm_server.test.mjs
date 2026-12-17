import { test } from "node:test";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import assert from "node:assert/strict";
import fs, {
  appendFileSync,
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

async function fixture(t, env = {}) {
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
        cwd: tmp,
        args: [join(root, "agy-server/dist/index.cjs"), "--plugin-root=" + root, "--data-dir=" + data],
        env: {
          ...env,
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
    { type: "aux_pane", title: "Swarm", hideFloatingComposer: true },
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
    "swarm_dir",
  ]);
  for (const name of ["read_board", "post_message", "swarm_wait"]) {
    assert.equal(schema(name).properties.swarm_dir.type, "string");
    assert(!schema(name).required?.includes("swarm_dir"));
  }
  for (const name of ["swarm", "app_manage_swarm"])
    assert.deepEqual(schema(name).properties.role.enum, ["worker", "lead", "coordinator"]);
  const swarm = schema("swarm").properties;
  assert(swarm.action.enum.includes("plan"));
  assert.equal(swarm.plan.type, "object");
  assert.deepEqual(swarm.plan.required, ["goal", "tasks", "threads"]);
  assert.equal(swarm.plan.properties.tasks.additionalProperties.type, "string");
  assert.deepEqual(swarm.plan.properties.threads.items.required, ["id", "title", "goal", "tasks"]);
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

test("auxiliary pane opens with empty arguments, Overview and Graph enabled and Raw opt-in", async (t) => {
  const { call, client } = await fixture(t);
  const pane = await call("swarm_pane");
  assert.equal(pane.has_swarm, false);
  assert.equal(pane.builtin_overview, true);
  assert.equal(pane.graph_tab, true);
  assert.equal(pane.raw_tab, false);
  const raw = await client.callTool({ name: "app_poll_swarm", arguments: { mode: "raw" } });
  assert(raw.isError);
  assert.match(raw.content[0].text, /Raw tab disabled/);
  const enabled = await fixture(t, { SWARM_RAW_TAB: "1" });
  assert.equal((await enabled.call("swarm_pane")).raw_tab, true);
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
  assert(
    (await reader.callTool({ name: "post_message", arguments: { swarm_dir: run.swarm_dir, text: "wrong" } })).isError,
  );
  assert.equal((await poll(other, { workspace_dir: workspace })).has_swarm, false);
  const ambiguous = await other.callTool({ name: "swarm", arguments: { action: "status", workspace_dir: workspace } });
  assert.match(ambiguous.structuredContent.status, /Multiple runs.*swarm_dir/);
  assert((await other.callTool({ name: "swarm", arguments: { action: "title", title: "Wrong run" } })).isError);
  const opened = await other.callTool({ name: "swarm_pane", arguments: { swarm_dir: run.swarm_dir, tab: "board" } });
  assert.equal(opened.structuredContent.initial_tab, "feed");
  assert.equal(opened.structuredContent.member, "coordinator");
  const tick = await poll(other, { etag: opened.structuredContent.etag });
  assert(tick.not_modified);
  assert.equal(tick.swarm_id, run.swarm_id);
  assert.equal(tick.member, "coordinator");
  assert.equal((await call("swarm_pane", { tab: "feed" })).initial_tab, "feed");
});

test("multiplexed host routes interleaved calls by board and never falls back to the last selection", async (t) => {
  const { workspace, call, client } = await fixture(t);
  const create = (title) => call("swarm", { action: "new", workspace_dir: workspace, title });
  const a = await create("A");
  await call("post_message", { text: "first" });
  const b = await create("B");
  const left = { swarm_dir: a.swarm_dir }, right = { swarm_dir: b.swarm_dir };
  const [x, y] = await Promise.all([
    call("post_message", { ...left, text: "second" }),
    call("post_message", { ...right, text: "other" }),
  ]);
  assert.equal(x.seq, 2);
  assert.equal(y.seq, 1);
  assert.match(await call("swarm_wait", { ...left, since: 2 }), /Waiting/);
  assert.equal((await call("swarm", { action: "status", ...right })).members[0].state, "working");
  assert.equal((await call("swarm", { action: "status", ...left })).members[0].state, "waiting");
  assert.equal((await call("swarm_pane", right)).swarm_id, b.swarm_id);
  const initial = await call("swarm_pane", left);
  await call("swarm_pane", right);
  assert((await call("app_poll_swarm", { ...left, etag: initial.etag })).not_modified);
  for (const name of ["swarm_pane", "app_poll_swarm"]) assert(!(await call(name)).has_swarm);
  for (const [name, args] of [
    ["post_message", { text: "unrouted" }],
    ["read_board", { since: 0 }],
    ["swarm_wait", { since: 2 }],
    ["swarm", { action: "close" }],
  ]) {
    const error = await client.callTool({ name, arguments: args });
    assert(error.isError);
    assert.match(error.content[0].text, /Specify swarm_dir/);
  }
  assert.deepEqual((await call("read_board", left)).messages.map((m) => m.text), ["first", "second"]);
  assert.deepEqual((await call("read_board", right)).messages.map((m) => m.text), ["other"]);
});

test("status on an empty project binds the first implicit creation and updates an already-open pane", async (t) => {
  const { workspace, call, tmp } = await fixture(t);
  assert.match((await call("swarm", { action: "status", workspace_dir: workspace })).status, /no swarm/);
  const first = await call("swarm_pane");
  assert.equal(first.workspace, workspace);
  assert(!first.has_swarm);
  await call("swarm", { action: "title", title: "Started after open" });
  const tick = await call("app_poll_swarm", { etag: first.etag });
  assert(tick.has_swarm);
  assert.equal(tick.members_state.title, "Started after open");
  assert.equal(tick.swarm_dir, join(workspace, ".swarm", tick.swarm_id));
  assert(!fs.existsSync(join(tmp, ".swarm")));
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
  assert.equal(delta.member, "coordinator");
  assert.equal(delta.first_unread_seq, 2);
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
  const { call, workspace, tmp } = await fixture(t, { SWARM_RAW_TAB: "1" });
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

test("the lead owns the selected board's plan while the host relays user input", async (t) => {
  const { call, client, workspace, tmp } = await fixture(t);
  const { swarm_dir } = await call("swarm", { action: "new", workspace_dir: workspace });
  const plan = { goal: { title: "Release", line: "Verify scope" }, tasks: {}, threads: [] };
  const added = await call("swarm", {
    action: "add", role: "lead", brief: "Lead the team", model: "astra-xhigh", swarm_dir,
  });
  const lead = added.name;
  assert.equal(lead, "lead");
  assert.equal(added.role, "lead");
  const status = await call("swarm", { action: "status", swarm_dir });
  assert.equal(status.lead, lead);
  assert.equal(status.external_coordinator, lead);
  const roster = JSON.parse(readFileSync(join(swarm_dir, "members.json"))).members;
  assert.equal(roster.lead.role, "lead");
  assert.equal(roster.coordinator.role, "coordinator");
  const table = await call("read_board", { status: true, swarm_dir });
  assert.match(table, /Lead: @lead · User relay: @coordinator/);
  assert.match(table, /\| lead \| lead \|/);
  for (const args of [{ action: "plan", plan }, { action: "title", title: "Host override" }])
    assert((await client.callTool({ name: "swarm", arguments: { ...args, swarm_dir } })).isError);
  assert.equal((await call("app_poll_swarm", { swarm_dir })).plan, null);
  assert.equal((await call("post_message", { text: "User approved the scope", swarm_dir })).status, "posted");

  // Both raw CLI and worker stdio should resolve the actual caller, with no host-only arguments.
  const bin = join(root, "engine/bin/swarm-engine");
  const payload = join(tmp, "lead-plan.json");
  const revised = { ...plan, goal: { title: "Review", line: "Prioritize tests" } };
  writeFileSync(payload, JSON.stringify(revised));
  const cli = (agent) => execFileSync(bin, [
    "plan", "--swarm-dir", swarm_dir, "--agent", agent, "--payload-file", payload,
  ], { encoding: "utf8", stdio: "pipe" });
  assert.deepEqual(JSON.parse(cli(lead)), { status: "planned" });
  assert.deepEqual((await call("app_poll_swarm", { swarm_dir })).plan, revised);
  const messages = [
    { method: "tools/list" },
    ...[{ action: "title", title: "Chosen by lead" }, { action: "plan", plan }, { action: "close" }]
      .map((args) => ({ method: "tools/call", params: { name: "swarm", arguments: args } })),
  ];
  const input = messages.map((m, id) => JSON.stringify({ jsonrpc: "2.0", id, ...m }) + "\n").join("");
  const stdio = (agent) => execFileSync(bin, [
    "mcp-worker", "--swarm-dir", swarm_dir, "--agent", agent,
  ], { input, encoding: "utf8", stdio: "pipe" });
  assert.throws(() => stdio("coordinator"), /host/);
  const [list, titled, planned, closed] = stdio(lead).trim().split("\n").map((r) => JSON.parse(r).result);
  const props = list.tools.find((tool) => tool.name === "swarm").inputSchema.properties;
  assert(props.plan && props.title && !props.role && !props.swarm_dir);
  assert.equal(titled.structuredContent.status, "titled");
  assert.equal(planned.structuredContent.status, "planned");
  assert(closed.isError);
  const pane = await call("app_poll_swarm", { swarm_dir });
  assert.equal(pane.member, "coordinator");
  assert.equal(pane.members_state.title, "Chosen by lead");
  assert.deepEqual(pane.plan, plan);

  const second = await call("swarm", { action: "new", workspace_dir: workspace });
  for (const args of [
    { action: "plan", plan },
    { action: "plan", plan: { ...plan, extra: true }, swarm_dir },
    { action: "plan", plan: { ...plan, goal: { ...plan.goal, title: 1 } }, swarm_dir },
    { action: "add", name: "wrong", role: "coordinator", brief: "Lead", swarm_dir: second.swarm_dir },
  ])
    assert((await client.callTool({ name: "swarm", arguments: args })).isError);
  await call("swarm", { action: "plan", plan: revised, swarm_dir: second.swarm_dir });
  assert.deepEqual((await call("app_poll_swarm", { swarm_dir: second.swarm_dir })).plan, revised);
  assert.deepEqual((await call("app_poll_swarm", { swarm_dir })).plan, plan);
  await call("swarm", { action: "kill", name: lead, swarm_dir });
  assert.throws(() => cli(lead), /coordinator|lead/i);
});

test("old rosters project a stopped lead without altering disk or promoting a worker named lead", async (t) => {
  const { call, workspace } = await fixture(t, { SWARM_RAW_TAB: "1" });
  const { swarm_dir } = await call("swarm", { action: "new", workspace_dir: workspace });
  const file = join(swarm_dir, "members.json");
  const doc = JSON.parse(readFileSync(file));
  doc.members.dev = { role: "worker", provider: "codex", status: "waiting" };
  doc.members.lead = {
    role: "coordinator", provider: "codex", status: "stopped", model: "gpt-6.3-astra-xhigh",
    last_read_seq: 2, activity: "Reviewing results",
  };
  const old = JSON.stringify(doc);
  writeFileSync(file, old);
  writeFileSync(join(swarm_dir, "transcripts/lead.jsonl"), '{"kind":"system","background":true}\n');
  writeFileSync(join(swarm_dir, "board.jsonl"),
    boardRow(1, "@lead Approved", "coordinator") + boardRow(2, "@dev Review this", "lead") +
    boardRow(3, "@coordinator Ready", "lead"));
  const snap = await call("swarm_pane", { swarm_dir });
  assert.equal(snap.lead, "lead");
  assert.equal(snap.member, "coordinator");
  assert.equal(snap.first_unread_seq, 2);
  const [lead, relay, dev] = snap.members_state.members;
  assert.deepEqual([lead.name, lead.role, lead.role_worker, lead.channels], ["lead", "lead", false, ["*"]]);
  assert.equal(lead.status, "stopped");
  assert.equal(lead.last_post_seq, 3);
  assert.equal(lead.activity, "Reviewing results");
  assert.equal(relay.role, "coordinator");
  assert.equal(dev.can_switch_model, false);
  assert.deepEqual(snap.messages.map((p) => p.mentions), [["lead"], ["dev"], ["coordinator"]]);
  const tick = await call("app_poll_swarm", { swarm_dir, etag: snap.etag });
  assert(tick.not_modified);
  assert.equal(tick.lead, "lead");
  const raw = await call("app_poll_swarm", { swarm_dir, mode: "raw" });
  assert.equal(JSON.parse(raw.raw.members).members.lead.role, "lead");
  assert.equal(readFileSync(file, "utf8"), old);

  doc.members.lead.status = "killed";
  writeFileSync(file, JSON.stringify(doc));
  const retired = await call("app_poll_swarm", { swarm_dir, etag: snap.etag });
  assert.equal(retired.lead, null);
  assert.notEqual(retired.roster_key, snap.roster_key);
  assert.equal(retired.members_state.members[0].name, "coordinator");
  assert.equal(retired.members_state.members.find((m) => m.name === "lead").killed, true);

  doc.members.lead.status = "waiting";
  doc.members.lead.role = "worker";
  writeFileSync(file, JSON.stringify(doc));
  const plain = await call("app_poll_swarm", { swarm_dir, etag: snap.etag });
  assert.equal(plain.lead, null);
  assert.equal(plain.members_state.members[0].name, "coordinator");
  assert.equal(plain.members_state.members.find((m) => m.name === "lead").role, "worker");
  assert.equal(plain.members_state.members.find((m) => m.name === "dev").can_switch_model, true);
});

test("legacy add aliases create a lead and stale MCP connections lose access on replacement", async (t) => {
  const { call, workspace, tmp } = await fixture(t);
  const { swarm_dir } = await call("swarm", { action: "new", workspace_dir: workspace, title: "Original" });
  const request = { action: "add", role: "coordinator", brief: "Lead", model: "astra-xhigh", swarm_dir };
  const first = await call("swarm", request);
  assert.equal(first.role, "lead");
  const stale = new Client({ name: "old-coordinator", version: "1" });
  await stale.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(root, "engine/bin/swarm-engine"), "mcp-worker", "--swarm-dir", swarm_dir, "--agent", first.name],
    cwd: tmp,
    env: {
      PATH: process.env.PATH, TMPDIR: tmp, SWARM_CODEX_BIN: mock, SWARM_CLAUDE_BIN: mock, SWARM_TEST_CONTROL: tmp,
    },
  }));
  try {
    const { tools } = await stale.listTools();
    assert(tools.find((x) => x.name === "swarm").inputSchema.properties.plan);
    await call("swarm", { action: "kill", name: first.name, swarm_dir });
    const current = await call("app_manage_swarm", { ...request, name: first.name });
    assert.equal(current.role, "lead");
    assert.equal(current.name, first.name);
    assert.notEqual(current.conversation_id, first.conversation_id);
    await assert.rejects(stale.listTools(), /expired/);
    for (const [name, args] of [
      ["post_message", { text: "Stale post" }],
      ["swarm", { action: "title", title: "Stale title" }],
      ["swarm", { action: "plan", plan: { goal: { title: "Stale", line: "Bad" }, tasks: {}, threads: [] } }],
    ]) {
      const denied = await stale.callTool({ name, arguments: args });
      assert(denied.isError);
      assert.match(denied.content[0].text, /expired/);
    }
    const snap = await call("app_poll_swarm", { swarm_dir });
    assert.equal(snap.members_state.title, "Original");
    assert.equal(snap.plan, null);
    assert(!snap.messages.some((m) => m.text === "Stale post"));
  } finally {
    await stale.close();
  }
});

test("pane appoints, switches and retires the lead while the host stays the viewer", async (t) => {
  const { call, client, workspace } = await fixture(t);
  const { swarm_dir, swarm_id } = await call("swarm", { action: "new", workspace_dir: workspace });
  const target = { swarm_dir, swarm_id };
  const add = { ...target, action: "add", role: "lead", brief: "Coordinate", model: "astra-xhigh" };
  const first = await call("swarm_pane", target);
  assert.equal(first.lead, null);
  assert.equal(first.external_coordinator, null);
  assert.deepEqual(first.members_state.members.map((m) => m.name), ["coordinator"]);
  assert.match(await call("read_board", { status: true, swarm_dir }), /Coordinator: @coordinator/);
  for (const args of [
    { ...add, role: "admin" },
    { ...add, name: "custom" },
    { ...add, name: "dev", action: "model" },
    { ...target, action: "doctor", role: "worker" },
  ])
    assert((await client.callTool({ name: "app_manage_swarm", arguments: args })).isError);
  const { name } = await call("app_manage_swarm", add);
  assert.equal(name, "lead");
  const worker = { ...target, action: "add", role: "worker", name: "dev", brief: "Verify" };
  assert((await client.callTool({ name: "app_manage_swarm", arguments: worker })).isError);
  assert((await client.callTool({ name: "app_manage_swarm", arguments: { ...add, name } })).isError);
  const leadRow = async () => {
    const pane = await call("app_poll_swarm", target);
    assert.equal(pane.member, "coordinator");
    assert.equal(pane.members_state.members.find((m) => m.name === "coordinator").provider, "antigravity");
    const row = pane.members_state.members.find((m) => m.name === name);
    assert.equal(row.role_worker, false);
    assert.equal(pane.lead, row.killed ? null : "lead");
    assert.equal(pane.external_coordinator, pane.lead);
    assert.equal(pane.members_state.members[0].name, pane.lead ?? "coordinator");
    return row;
  };
  let member = await leadRow();
  for (let i = 0; i < 100 && !(member.steps && member.can_switch_model); i++) {
    await delay(80);
    member = await leadRow();
  }
  assert(member.can_switch_model && member.steps);
  assert.equal(member.role, "lead");
  assert.equal(member.provider, "codex");
  assert.equal(member.model, "gpt-6.3-astra-xhigh");
  await call("app_manage_swarm", { ...target, action: "model", name, model: "opus-high" });
  const switched = await leadRow();
  assert.equal(switched.role, "lead");
  assert.equal(switched.provider, "claude");
  assert.equal(switched.model_alias, "opus-high");
  await call("app_manage_swarm", { ...target, action: "kill", name });
  assert((await leadRow()).killed);
  const returned = await call("swarm", { action: "status", swarm_dir });
  assert.equal(returned.lead, null);
  assert.equal(returned.external_coordinator, null);
  assert.match(await call("read_board", { status: true, swarm_dir }), /Coordinator: @coordinator/);
  await call("app_manage_swarm", worker);
  const plan = {
    goal: { title: "Release", line: "Verify scope" },
    tasks: { dev: "Verify" },
    threads: [{ id: "t", title: "Review", goal: "Verify", tasks: ["dev"] }],
  };
  await call("swarm", { action: "plan", swarm_dir, plan });
  assert.deepEqual((await call("app_poll_swarm", target)).plan, plan);
});

test("CLI worker add, live transcript, channel subscriptions, hot-swap, kill and close", async (t) => {
  const { call, workspace } = await fixture(t, { SWARM_RAW_TAB: "1" });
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
  assert.equal(initial.default_model, "opus-xhigh");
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
  const { call, client, workspace } = await fixture(t, { SWARM_RAW_TAB: "1" });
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
  const opener = await client.callTool({ name: "swarm_pane", arguments: { tab: "graph", replay: 0 } });
  assert(Buffer.byteLength(JSON.stringify(opener)) < 1024 * 1024);
  const first = opener.structuredContent;
  assert.equal(first.initial_tab, "graph");
  assert.equal(first.initial_replay, 0);
  assert.equal(first.messages.at(-1).seq, 168);
  const prior = await call("app_poll_swarm", {
    mode: "history", before: first.messages_offset, before_seq: first.messages[0].seq,
    roster_key: first.roster_key, limit: 1,
  });
  assert.equal(prior.messages[0].seq, first.messages[0].seq - 1);
  const poll = async (args) => {
    const page = await call("app_poll_swarm", args);
    assert(Buffer.byteLength(JSON.stringify(page)) <= 3_500_000);
    return page;
  };
  const full = await poll({});
  assert(first.messages_offset > full.messages_offset);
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
  const { call, workspace, tmp, client } = await fixture(t, { SWARM_RAW_TAB: "1" });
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
test("live plan, older posts, narrator replacement and attention links survive tail and view updates", async (t) => {
  const { call, workspace, tmp } = await fixture(t);
  const { swarm_dir } = await call("swarm", { action: "new", workspace_dir: workspace });
  const file = join(swarm_dir, "members.json");
  const d = JSON.parse(readFileSync(file));
  d.members = {
    reader: { role: "worker", model: "astra", status: "waiting" },
    "narrator-10": { role: "narrator", status: "waiting", conversation_id: "active" },
    coordinator: d.members.coordinator,
    "narrator-11": { role: "narrator", killed: true, conversation_id: "retired" },
    "narrator-2": { role: "narrator", status: "waiting" },
  };
  writeFileSync(file, JSON.stringify(d));
  writeFileSync(join(swarm_dir, "transcripts/narrator-10.jsonl"), '{"kind":"error","text":"429 api_key=secret"}\n');
  writeFileSync(join(swarm_dir, "transcripts/reader.jsonl"),
    '{"kind":"text","text":"final","turn":1}\n{"kind":"system","text":"Turn completed","turn":1}\n');
  const row = (seq, body) => boardRow(seq, body, "coordinator");
  writeFileSync(join(swarm_dir, "board.jsonl"), boardRow(1, "first") + row(2, "@all ready") +
    row(3, "question") + row(4, "jump") + Array.from({ length: 202 }, (_, i) => row(i + 5, "next")).join(""));
  const first = await call("app_poll_swarm", { tail: 1 });
  assert.equal(first.members_state.members[0].name, "coordinator");
  assert.equal(first.members_state.members.find((m) => m.name === "reader").replied, true);
  assert.equal(first.narrator.name, "narrator-10");
  assert.equal(first.narrator.conversation_id, "active");
  assert.equal(first.narrator.state, "paused");
  assert.equal(first.narrator.reason, "quota");
  assert.match(first.narrator.detail, /redacted/);
  assert.equal(first.system_attention.length, 0);
  assert.deepEqual(first.pinned_messages.map((p) => p.seq), [1, 2]);
  const status = await call("swarm", { action: "status" });
  assert.equal(status.members.find((m) => m.name === "reader").last_post_seq, 1);
  const plan = {
    goal: { title: "Test a live board", line: "Summarize findings" },
    tasks: { reader: "Read the updates" },
    threads: [{ id: "t-read", title: "Read", goal: "Read", tasks: ["reader"] }],
  };
  const payload = join(tmp, "payload.json");
  writeFileSync(payload, JSON.stringify(plan));
  execFileSync(join(root, "engine/bin/swarm-engine"), [
    "plan", "--agent", "coordinator", "--swarm-dir", swarm_dir, "--payload-file", payload,
  ]);
  const view = join(swarm_dir, "view.json");
  const html = join(swarm_dir, "view.html");
  writeFileSync(view, JSON.stringify({
    version: 1, attention: [{ refs: [{ seq: 3 }], actions: [{ type: "board_post", target: "4" }] }],
  }));
  writeFileSync(html, " ");
  const tick = await call("app_poll_swarm", {
    etag: first.etag, known: first.total_messages, since_seq: first.head_seq, roster_key: first.roster_key,
  });
  assert.equal(tick.is_delta, true);
  assert.deepEqual(tick.messages, []);
  assert.deepEqual(tick.plan, plan);
  assert(tick.pinned_messages.some((p) => p.seq === 3));
  assert(tick.pinned_messages.some((p) => p.seq === 4));
  assert.equal(tick.view.html_error, "empty");
  writeFileSync(view, "{");
  const torn = await call("app_poll_swarm", { etag: tick.etag });
  assert.equal(torn.view.json_error, "invalid");
  assert.deepEqual(torn.view.json, tick.view.json);
  assert.equal(torn.view.json_mtime, tick.view.json_mtime);
  for (const path of [view, html]) writeFileSync(path, "x".repeat(65537));
  const big = await call("app_poll_swarm", { etag: torn.etag });
  assert.equal(big.view.json_error, "too_large");
  assert.equal(big.view.html_error, "too_large");
  rmSync(view);
  const cleared = await call("app_poll_swarm", { etag: big.etag });
  assert.equal(cleared.view.json, null);
});

test("transcript byte paging resumes precisely across multi-byte events", async (t) => {
  const { call, workspace } = await fixture(t);
  const { swarm_dir } = await call("swarm", { action: "new", workspace_dir: workspace });
  const path = join(swarm_dir, "transcripts/coordinator.jsonl");
  writeFileSync(path, Array.from({ length: 200 }, (_, i) =>
    JSON.stringify({ kind: "text", text: "字".repeat(8192), step_index: i }) + "\n").join(""));
  const page = await call("app_get_transcript", { member: "coordinator", limit: 200 });
  assert.equal(page.total, 200);
  assert(page.events.length > 0 && page.events.length < 200);
  assert(Buffer.byteLength(JSON.stringify(page)) <= 3_500_000);
  const next = await call("app_get_transcript", { member: "coordinator", since_index: page.events.length });
  assert.deepEqual(page.events.concat(next.events).map((e) => e.step_index), Array.from({ length: 200 }, (_, i) => i));
  assert.equal((await call("app_get_transcript", { member: "coordinator", since_index: -1 })).offset, 199);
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
  const skill = readFileSync(join(root, "skills/triad/SKILL.md"), "utf8");
  assert.match(skill, /swarm_wait/);
  const asset = skill.match(/^  logo: (\S+)$/m)?.[1];
  assert(asset && !asset.includes(".."));
  assert.equal(readFileSync(join(root, "skills/triad", asset), "utf8"), logo);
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

// Bundle the same cache and poll entrypoints together so tests can inspect reuse
// without adding a diagnostic endpoint or timing-dependent performance assertions.
function cacheFixture(t) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "swarm-cache-")));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const outfile = join(tmp, "cache.cjs");
  buildSync({
    stdin: {
      contents: 'export * from "./board_cache"; export { poll, transcript, loadSafeMedia } from "./state_bus";',
      resolveDir: join(root, "agy-server/src"),
    },
    platform: "node",
    format: "cjs",
    bundle: true,
    outfile,
  });
  const api = createRequire(import.meta.url)(outfile);
  const files = new Map();
  const reads = [];
  const { openSync, closeSync, readSync } = fs;
  t.mock.method(fs, "openSync", (...args) => {
    const fd = openSync(...args);
    files.set(fd, args[0]);
    return fd;
  });
  t.mock.method(fs, "closeSync", (fd) => {
    files.delete(fd);
    return closeSync(fd);
  });
  t.mock.method(fs, "readSync", (fd, buf, offset, length, position) => {
    if (files.get(fd)?.endsWith(".jsonl")) reads.push({ file: files.get(fd), length, position });
    return readSync(fd, buf, offset, length, position);
  });
  return { tmp, reads, ...api };
}
const boardRow = (seq, text, agent = "reader") =>
  JSON.stringify({ seq, text, agent, time: "2026-01-01 12:34:56" }) + "\n";

test("stat hits avoid reads, appends read only anchors and suffix, rewrites and torn lines advance epoch", (t) => {
  const { tmp, reads, readBoardCached } = cacheFixture(t);
  const file = join(tmp, "board.jsonl");
  const base = boardRow(1, "a".repeat(256)) + boardRow(2, "tail");
  writeFileSync(file, base);
  const first = readBoardCached(file);
  const original = first.msgs[0];
  assert.equal(first.msgs.length, 2);
  reads.length = 0;
  assert.equal(readBoardCached(file), first);
  assert.deepEqual(reads, []);
  const suffix = boardRow(3, "三");
  appendFileSync(file, suffix);
  const appended = readBoardCached(file);
  assert.equal(appended.epoch, first.epoch);
  assert.equal(appended.msgs[0], original);
  assert.equal(appended.msgs.at(-1).text, "三");
  assert.deepEqual(reads.map((r) => [r.position, r.length]), [
    [0, 64], [base.length - 64, 64], [base.length, Buffer.byteLength(suffix)],
  ]);

  // Same inode, larger file, unchanged old EOF anchor, changed head.
  writeFileSync(file, base.replace("aaa", "bbb") + suffix + boardRow(4, "end"));
  const rewritten = readBoardCached(file);
  assert(rewritten.epoch > appended.epoch);
  assert(rewritten.msgs[0].text.startsWith("bbb"));
  writeFileSync(file, boardRow(1, "new"));
  const shrunk = readBoardCached(file);
  assert(shrunk.epoch > rewritten.epoch);
  const row = Buffer.from(boardRow(2, "🌎"));
  const split = row.indexOf("🌎") + 1;
  appendFileSync(file, row.subarray(0, split));
  const partial = readBoardCached(file);
  assert.equal(partial.msgs.length, 1);
  appendFileSync(file, row.subarray(split, -1));
  const provisional = readBoardCached(file);
  assert(provisional.epoch > partial.epoch);
  assert.equal(provisional.msgs[1].text, "🌎");
  appendFileSync(file, "\n");
  const complete = readBoardCached(file);
  assert(complete.epoch > provisional.epoch);
  assert.deepEqual(complete.msgs.map((m) => m.seq), [1, 2]);
  const replacement = join(tmp, "new");
  writeFileSync(replacement, boardRow(1, "replaced"));
  fs.renameSync(replacement, file);
  assert(readBoardCached(file).epoch > complete.epoch);
});

test("drawer reads only verified suffixes, skips malformed rows and resets after replacement", (t) => {
  const { tmp, reads, readTranscriptPage } = cacheFixture(t);
  const file = join(tmp, "drawer.jsonl");
  const row = (n) => JSON.stringify({ kind: "text", text: String(n) }) + "\n";
  writeFileSync(file, Array.from({ length: 1200 }, (_, i) => row(i)).join("") + "bad\n");
  assert.equal(readTranscriptPage(file, 0, 200).total, 1200);
  reads.length = 0;
  assert.deepEqual(readTranscriptPage(file, 1200), { events: [], offset: 1200, total: 1200 });
  assert.deepEqual(reads, []);
  appendFileSync(file, row(1200).trimEnd());
  assert.equal(readTranscriptPage(file, 1200).total, 1200);
  appendFileSync(file, "\n");
  const next = readTranscriptPage(file, 1200);
  assert.deepEqual(next.events.map((e) => e.text), ["1200"]);
  assert.equal(next.total, 1201);
  assert.deepEqual(reads.map((r) => r.length), [64, 64, row(1200).length - 1, 64, 64, row(1200).length]);
  writeFileSync(file, row(7));
  assert.deepEqual(readTranscriptPage(file, 1201), { events: [], offset: 1, total: 1 });
  assert.equal(readTranscriptPage(file, 0).events[0].text, "7");
});

test("indexed transcript widens its EOF window, keeps 1024 lines and appends from the last newline", (t) => {
  const { tmp, reads, readTranscriptCached } = cacheFixture(t);
  const file = join(tmp, "steps.jsonl");
  const step = (step_index) => JSON.stringify({ step_index, text: "x".repeat(110) }) + "\n";
  writeFileSync(file, Array.from({ length: 23000 }, (_, i) => step(i)).join(""));
  const bytes = fs.statSync(file).size;
  const summarize = (lines, total, mtime, partial) => ({
    total, mtime, partial, last: JSON.parse(lines.at(-1)).step_index,
  });
  const cold = readTranscriptCached(file, (lines, ...args) =>
    lines.length < 8000 ? null : summarize(lines, ...args));
  assert.deepEqual(cold.summary, { total: 23000, last: 22999, mtime: cold.mtime, partial: true });
  assert.deepEqual(reads.map((r) => r.length / 1024), [64, 256, 512, 1024, 2048, 64 / 1024]);
  assert(reads.every((r) => r.length < bytes));
  assert.equal(cold.tailLines.length, 1024);
  reads.length = 0;
  assert.equal(readTranscriptCached(file, assert.fail), cold);
  assert.deepEqual(reads, []);
  appendFileSync(file, step(23000));
  const next = readTranscriptCached(file, summarize);
  assert.equal(next.summary.total, 23001);
  assert.equal(next.summary.last, 23000);
  assert.equal(next.tailLines.length, 1024);
  assert.deepEqual(reads.map((r) => r.length), [64, 64, step(23000).length]);
  appendFileSync(file, step(23001).trimEnd());
  assert.equal(readTranscriptCached(file, summarize).summary.total, 23002);
  appendFileSync(file, "\n");
  assert.equal(readTranscriptCached(file, summarize).summary.total, 23002);
  const other = join(tmp, "legacy.jsonl");
  writeFileSync(other, '{"kind":"text"}\n'.repeat(20000));
  const full = readTranscriptCached(other, (lines, total, _, partial) => ({ total, partial }));
  assert.deepEqual(full.summary, { total: 20000, partial: false });
  assert.equal(full.tailLines.length, 1024);
});

test("transcript LRU demotes cold or retired tails while preserving stat hits and bounded entry count", (t) => {
  const { tmp, reads, readTranscriptCached } = cacheFixture(t);
  const files = ["a", "b", "c"].map((name) => join(tmp, name + ".jsonl"));
  for (const file of files) writeFileSync(file, "ab\n");
  const [a, b, c] = files;
  const read = (file, fn = assert.fail, retainTail = true) =>
    readTranscriptCached(file, fn, { maxTailBytes: 8, retainTail });
  const summary = (lines) => lines[0];
  read(a, summary);
  read(b, summary);
  assert.deepEqual(read(a).tailLines, ["ab"]);
  read(c, summary);
  reads.length = 0;
  const cold = read(b);
  assert.deepEqual(Object.keys(cold).sort(), ["ino", "key", "mtime", "size", "summary"]);
  assert.equal(cold.summary, "ab");
  assert.deepEqual(read(a).tailLines, ["ab"]);
  assert.deepEqual(Object.keys(read(c, assert.fail, false)), Object.keys(cold));
  assert.equal(read(c).tailLines, undefined);
  assert.deepEqual(reads, []);
  for (let i = 0; i < 4094; i++) {
    const file = join(tmp, String(i));
    writeFileSync(file, "x\n");
    read(file, summary, false);
  }
  assert.equal(read(c).summary, "ab");
  assert.deepEqual(read(b, summary).tailLines, ["ab"], "oldest stat record was evicted");
});

test("one-based transcript indexes count both standalone steps and Triad's leading assignment rows", (t) => {
  const { tmp, reads, readTranscriptCached } = cacheFixture(t);
  const step = (step_index) => JSON.stringify({ step_index, kind: "text", text: "x".repeat(64) }) + "\n";
  const count = (_, total, mtime, partial) => ({ total, partial });
  for (const setup of [0, 1, 2]) {
    const file = join(tmp, setup + ".jsonl");
    writeFileSync(file, '{"kind":"system"}\n'.repeat(setup) + Array.from({ length: 5000 }, (_, i) => step(i + 1)).join(""));
    const cold = readTranscriptCached(file, count);
    assert.deepEqual(cold.summary, { total: setup + 5000, partial: true });
    appendFileSync(file, step(5001));
    const next = readTranscriptCached(file, count);
    assert.equal(next.summary.total, setup + 5001);
    assert(reads.every((r) => r.length <= 256 * 1024));
  }
});

test("legacy kind-only controls invalidate deltas and never count as posts, mentions or frames", (t) => {
  const { tmp, readBoardCached, computeDerivedBoard } = cacheFixture(t);
  const file = join(tmp, "board.jsonl");
  const derive = () => computeDerivedBoard(tmp, readBoardCached(file), {
    members: { coordinator: { role: "coordinator" }, reader: { role: "worker" } },
  });
  writeFileSync(file, boardRow(1, "hello"));
  const before = derive();
  const row = JSON.parse(boardRow(2, "@coordinator #1\nScreenshot: /tmp/pic.png"));
  appendFileSync(file, JSON.stringify({ ...row, kind: "control" }) + "\n");
  const after = derive();
  assert.notEqual(before, after);
  assert.equal(after.lastControl, 2);
  assert.equal(after.channelCounts.get("main"), 2);
  assert.equal(after.nonControlCount, 1);
  assert.equal(after.members.get("reader").posts, 1);
  assert.deepEqual(after.messages[1].mentions, []);
  assert.deepEqual(after.messages[1].refs, []);
  assert.equal(after.edges.size, 0);
  assert.deepEqual(after.posted, []);
});

test("poll, transcript and media expose a valid trailing JSON row only once the engine can read it", (t) => {
  const { tmp, poll, transcript, loadSafeMedia } = cacheFixture(t);
  const dir = join(tmp, ".swarm", "run");
  mkdirSync(join(dir, "transcripts"), { recursive: true });
  const paths = { bound: dir, conversation: "", dataDir: tmp, pluginRoot: root };
  const run = { swarm_dir: dir, workspace: tmp };
  writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { reader: { role: "worker" } } }));
  const board = join(dir, "board.jsonl");
  const events = join(dir, "transcripts/reader.jsonl");
  const frame = join(tmp, "frame.png");
  writeFileSync(frame, Buffer.from("89504e470d0a1a0a", "hex"));
  writeFileSync(board, boardRow(1, "Screenshot: " + frame).trimEnd());
  writeFileSync(events, '{"kind":"error","text":"quota"}');
  const pending = poll(paths, {});
  assert.equal(pending.total_messages, 0);
  assert.deepEqual(pending.frames, []);
  assert.equal(pending.members_state.members[0].failure, null);
  assert.equal(transcript(dir, "reader").total, 0);
  assert.throws(() => loadSafeMedia(run, frame), /Unregistered frame/);
  appendFileSync(board, "\n");
  appendFileSync(events, "\n");
  const committed = poll(paths, { etag: pending.etag });
  assert.equal(committed.total_messages, 1);
  assert.equal(committed.frames[0].path, frame);
  assert.equal(committed.members_state.members[0].failure.kind, "quota");
  assert.equal(transcript(dir, "reader").total, 1);
  assert.equal(loadSafeMedia(run, frame).complete, true);
});

test("same-size rewrites with restored mtimes invalidate board offsets and slim transcript summaries", async (t) => {
  const { tmp, poll } = cacheFixture(t);
  const dir = join(tmp, ".swarm", "run");
  mkdirSync(join(dir, "transcripts"), { recursive: true });
  const paths = { bound: dir, conversation: "", dataDir: tmp, pluginRoot: root };
  writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { reader: { killed: true } } }));
  const board = join(dir, "board.jsonl");
  const events = join(dir, "transcripts/reader.jsonl");
  const write = (text) => {
    writeFileSync(board, boardRow(1, text) + boardRow(2, "second"));
    writeFileSync(events, JSON.stringify({ kind: "error", text }) + "\n");
    for (const file of [board, events]) fs.utimesSync(file, 123456, 123456);
  };
  write("a");
  const initial = poll(paths, {});
  await delay(10);
  write("b");
  const fresh = poll(paths, { etag: initial.etag });
  assert.equal(fresh.not_modified, false);
  assert.equal(fresh.messages[0].text, "b");
  assert.equal(fresh.members_state.members[0].failure.text, "b");
  const history = poll(paths, { mode: "history", before: 1, before_seq: 2, roster_key: initial.roster_key });
  assert.equal(history.stale, true);
});

test("legacy polls reuse projections across transcript ticks and append only new main posts", (t) => {
  const { tmp, reads, poll, readBoardCached, computeDerivedBoard, readTranscriptCached } = cacheFixture(t);
  const dir = join(tmp, ".swarm", "run");
  mkdirSync(join(dir, "transcripts"), { recursive: true });
  const paths = { bound: dir, conversation: "", dataDir: tmp, pluginRoot: root };
  const members = { coordinator: { role: "coordinator" }, reader: { role: "worker" } };
  const save = () => writeFileSync(join(dir, "members.json"), JSON.stringify({ members }));
  save();
  const file = join(dir, "board.jsonl");
  const transcript = join(dir, "transcripts/reader.jsonl");
  const frame = join(tmp, "frame.png");
  writeFileSync(file, boardRow(1, "@coordinator\nScreenshot: " + frame) + boardRow(2, "@reader", "coordinator"));
  writeFileSync(transcript, '{"kind":"text","text":"hello"}\n');
  const current = () => computeDerivedBoard(dir, readBoardCached(file), { members: structuredClone(members) });
  const first = poll(paths, {});
  const derived = current();
  assert.equal(derived.edges.get("reader\0coordinator").direct, 1);
  assert.equal(derived.posted[0].path, frame);
  assert.equal(first.read_only, true);
  const req = { known: 2, since_seq: 2, roster_key: first.roster_key, etag: first.etag };
  reads.length = 0;
  assert.equal(poll(paths, req).not_modified, true);
  assert.deepEqual(reads, []);
  // A replay of any cached input, including a hidden prefix hash, trips this guard.
  const oldRow = readBoardCached(file).msgs[0];
  const text = oldRow.text;
  Object.defineProperty(oldRow, "text", { get: () => assert.fail("replayed board prefix") });
  appendFileSync(transcript, '{"kind":"error","text":"api_key=SECRET"}\n');
  const tick = poll(paths, req);
  assert.equal(tick.is_delta, true);
  assert.equal(tick.messages.length, 0);
  assert.doesNotMatch(JSON.stringify(tick), /SECRET/);
  assert.equal(tick.members_state.members[1].activity_kind, "error");
  assert.equal(current(), derived);
  assert(reads.every((r) => r.file === transcript));
  reads.length = 0;
  appendFileSync(file, boardRow(3, "again @coordinator"));
  const delta = poll(paths, req);
  assert.equal(delta.is_delta, true);
  assert.deepEqual(delta.messages.map((m) => m.seq), [3]);
  assert.equal(current().edges.get("reader\0coordinator").direct, 2);
  assert.equal(delta.members_state.members[0].unread_count, 2);
  assert.equal(delta.members_state.members[1].posts, 2);
  assert.deepEqual(delta.channel_counts, { main: 3 });
  assert.deepEqual(reads.map((r) => r.length), [64, 64, boardRow(3, "again @coordinator").length]);
  Object.defineProperty(oldRow, "text", { value: text });
  members.reader.killed = true;
  save();
  assert(readTranscriptCached(transcript, assert.fail).tailLines);
  assert.equal(poll(paths, req).is_delta, false);
  assert.equal(readTranscriptCached(transcript, assert.fail).tailLines, undefined);
  const after = current();
  appendFileSync(file, boardRow(4, "@#ops ping"));
  poll(paths, {});
  assert.notEqual(current(), after, "channel mentions require full replay");
});

test("lagging roster reuses historical channel membership across sparse read and transcript updates", (t) => {
  const { tmp, reads, poll } = cacheFixture(t);
  const dir = join(tmp, ".swarm", "run");
  mkdirSync(join(dir, "transcripts"), { recursive: true });
  const paths = { bound: dir, conversation: "", dataDir: tmp, pluginRoot: root };
  const members = { coordinator: { role: "coordinator" }, reader: { role: "worker", channels: [] } };
  const save = () => writeFileSync(join(dir, "members.json"), JSON.stringify({ format_version: 2, feed_size: 0, members }));
  save();
  const file = join(dir, "board.jsonl");
  const post = (seq, text, control) =>
    JSON.stringify({ seq, text, agent: "coordinator", time: "2026-01-01 12:34:56", channel: "ops", control }) + "\n";
  writeFileSync(file, post(1, "created", { op: "create", channel: "ops" }) + post(2, "before"));
  const first = poll(paths, {});
  appendFileSync(file, post(3, "joined", {
    op: "subscribe", channel: "ops", members: ["reader"], prev: { reader: [] }, next: { reader: ["ops"] },
  }) + post(4, "after") + post(5, "@#ops hello"));
  const joined = poll(paths, { known: 2, since_seq: 2, roster_key: first.roster_key });
  assert.equal(joined.is_delta, false);
  assert.deepEqual(joined.messages.at(-1).via_channel, ["reader"]);
  assert.deepEqual(joined.channel_counts, { ops: 5 });
  assert.equal(joined.non_control_count, 3);
  assert.equal(joined.members_state.members[1].unread_count, 2);
  members.reader.read_seqs = [2, 4];
  save();
  writeFileSync(join(dir, "transcripts/reader.jsonl"), '{"kind":"text"}\n');
  reads.length = 0;
  const next = poll(paths, { known: 5, since_seq: 5, roster_key: joined.roster_key });
  assert.equal(next.is_delta, true);
  assert.deepEqual(next.members_state.members[1].channels, ["ops"]);
  assert.equal(next.members_state.members[1].unread_count, 1);
  assert(reads.every((r) => r.file !== file));
});
