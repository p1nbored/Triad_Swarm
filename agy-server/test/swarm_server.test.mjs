import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
        if (doc.status !== "closed" && doc.daemon_pid)
          execFileSync(join(root, "engine/bin/swarm-engine"), ["close", "--swarm-dir", dir]);
      }
    } finally {
      for (const client of clients) await client.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  async function connect() {
    const client = new Client({ name: "test-pane", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(root, "agy-server/dist/index.cjs"), "--plugin-root=" + root, "--data-dir=" + data],
        env: { PATH: process.env.PATH, SWARM_CODEX_BIN: mock, SWARM_CLAUDE_BIN: mock, SWARM_TEST_CONTROL: tmp },
      }),
    );
    clients.push(client);
    return client;
  }
  const client = await connect();
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    assert.ok(!res.isError, JSON.stringify(res.content));
    const value = res.structuredContent;
    if (value.swarm_dir) dirs.add(value.swarm_dir);
    return value;
  };
  return { tmp, workspace, data, client, call, connect };
}

test("eleven tools expose the native pane entrypoints and exact visibility", async (t) => {
  const { client } = await fixture(t);
  const { tools } = await client.listTools();
  const names = [
    "swarm",
    "board_post",
    "board_read",
    "board_wait",
    "swarm_overview",
    "swarm_pane",
    "app_poll_swarm",
    "app_board_post",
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
    { type: "global", title: "Swarm" },
  ]);
  assert.equal(pane.inputSchema.required?.length ?? 0, 0);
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
    resourceDomains: [],
    frameDomains: [],
    baseUriDomains: [],
  });
  assert.equal(res.text, readFileSync(join(root, "ui/dist/board.html"), "utf8"));
  assert.match(res.text, /<title>Swarm<\/title>/);
});

test("models and OAuth doctor work before init and empty pane/poll are usable", async (t) => {
  const { call, workspace } = await fixture(t);
  const { models } = await call("swarm", { action: "models", all: true });
  assert.deepEqual(
    models,
    Object.entries(JSON.parse(readFileSync(join(root, "models.json"))).models).map(([alias, spec]) => ({
      alias,
      ...spec,
    })),
  );
  assert.deepEqual(
    (await call("swarm", { action: "models" })).models,
    models.filter((m) => m.suggested),
  );
  assert.equal((await call("swarm", { action: "doctor", probe: false })).ok, true);
  for (const tool of ["swarm_pane", "app_poll_swarm"])
    assert.equal((await call(tool, { workspace_dir: workspace })).has_swarm, false);
});

test("new, title auto-init after close, absolute workspace alias, and restart discovery", async (t) => {
  const { call, workspace, data, connect } = await fixture(t);
  const first = await call("swarm", { action: "new", workspace_dir: workspace, title: "First" });
  assert.equal(first.watcher_script, watcher);
  assert.equal((await call("swarm", { action: "close" })).status, "closed");
  const second = await call("swarm", { action: "title", workspace, title: "Second" });
  assert.notEqual(second.swarm_dir, first.swarm_dir);
  const reader = await connect();
  const pane = (await reader.callTool({ name: "swarm_pane", arguments: {} })).structuredContent;
  assert.equal(pane.members_state.title, "Second");
  assert.equal(pane.available_swarms.length, 2);
  assert.equal(pane.swarm_dir, JSON.parse(readFileSync(join(data, "active_swarms.json"))).last_swarm_dir);
  assert.equal(
    (await call("swarm_pane", { workspace_dir: workspace, swarm_id: first.swarm_id, tab: "graph" })).initial_tab,
    "graph",
  );
  assert.equal((await call("app_poll_swarm")).swarm_dir, first.swarm_dir);
});

test("board visibility, cursors, ETag, delta and tail use real engine posts", async (t) => {
  const { call, workspace } = await fixture(t);
  const { swarm_dir } = await call("swarm", { action: "title", workspace_dir: workspace, title: "Board" });
  const post = await call("board_post", { text: "First" });
  assert.equal(post.message.agent, "coordinator");
  assert.equal(post.watcher_script, watcher);
  const before = await call("app_poll_swarm");
  assert.equal((await call("app_poll_swarm", { etag: before.etag })).not_modified, true);
  const human = await call("app_board_post", { text: "@coordinator Second", channel: "ops" });
  assert.equal(human.message.agent, "user");
  assert.equal(human.swarm_dir, swarm_dir);
  const delta = await call("app_poll_swarm", { since_seq: post.message.seq, etag: before.etag });
  assert.equal(delta.is_delta, true);
  assert.deepEqual(delta.messages, [human.message]);
  assert.equal(delta.members_state.members[0].unread_count, 1);
  const read = await call("board_read", { unread_only: true, channel: "ops", limit: 1 });
  assert.deepEqual(read.messages, [human.message]);
  assert.equal(read.last_read_seq, human.message.seq);
  assert.equal((await call("board_read", { unread_only: true })).messages.length, 0);
  assert.deepEqual((await call("app_poll_swarm", { tail: 1 })).messages, [human.message]);
});

test("overview auto-init, update and attention clearing round-trip to the pane", async (t) => {
  const { call, workspace } = await fixture(t);
  const groups = [{ id: "g", title: "Tests", status: "running", owners: ["tester"], refs: [1], files: ["a.ts"] }];
  const screenshots = [{ id: "one", path: "shot.png", caption: "Before" }];
  const { swarm_dir } = await call("swarm_overview", {
    workspace_dir: workspace,
    goal: "Build",
    groups,
    screenshots,
  });
  const file = join(swarm_dir, "overview.json");
  const doc = JSON.parse(readFileSync(file));
  doc.attention.push({ id: "stall", kind: "stuck", title: "Stalled", ts: new Date().toISOString() });
  writeFileSync(file, JSON.stringify(doc));
  await call("swarm_overview", { clear_attention_id: "stall", summary: "In progress" });
  const { overview } = await call("swarm_pane", {});
  assert.deepEqual(overview.groups, groups);
  assert.deepEqual(overview.screenshots, screenshots);
  assert.deepEqual(overview.attention, []);
  assert.equal(overview.summary, "In progress");
});

test("CLI worker add, live transcript, channel subscriptions, hot-swap, kill and close", async (t) => {
  const { call, workspace } = await fixture(t);
  const add = await call("swarm", {
    action: "add",
    workspace_dir: workspace,
    name: "reader",
    brief: "Read files",
    model: "opus",
    reasoning_effort: "low",
    workspace: "inherit",
  });
  assert.deepEqual(add.added, ["reader"]);
  assert.equal(add.watcher_script, watcher);
  assert.equal(add.display_name, "Claude Opus 5.5 (Low)");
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
  await call("app_manage_swarm", { action: "channel", channel_op: "create", channel: "audit" });
  await call("board_post", { channel: "audit", text: "Private before subscription" });
  await call("swarm", { action: "channel", channel_op: "subscribe", channel: "audit", members: ["reader"] });
  await call("board_post", { channel: "audit", text: "Visible after subscription" });
  const snap = await call("app_poll_swarm");
  assert.equal(snap.members_state.members.find((m) => m.name === "reader").unread_count, 1);
  await call("app_manage_swarm", { action: "model", name: "reader", model: "astra", effort: "xhigh" });
  const status = await call("swarm", { action: "status" });
  assert.equal(status.members.find((m) => m.name === "reader").model_alias, "astra-xhigh");
  assert.equal(status.members.find((m) => m.name === "reader").reasoning_effort, "xhigh");
  await call("swarm", { action: "kill", name: "reader" });
  assert.equal(
    (await call("app_poll_swarm")).members_state.members.find((m) => m.name === "reader").status,
    "killed",
  );
  await call("app_manage_swarm", { action: "close" });
  assert.equal((await call("app_poll_swarm")).daemon_alive, false);
});

test("local screenshots and transcript reads respect session path boundaries", async (t) => {
  const { call, client, tmp, workspace } = await fixture(t);
  const { swarm_dir } = await call("swarm", {
    action: "channel",
    channel_op: "create",
    channel: "demo",
    workspace_dir: workspace,
  });
  writeFileSync(join(workspace, "inside.png"), "test");
  assert.equal((await call("app_load_media", { path: "inside.png" })).data_url, "data:image/png;base64,dGVzdA==");
  const outside = join(tmp, "outside.png");
  writeFileSync(outside, "private");
  symlinkSync(outside, join(workspace, "escape.png"));
  symlinkSync(outside, join(swarm_dir, "transcripts", "symlink.jsonl"));
  for (const [name, args] of [
    ["app_load_media", { path: "escape.png" }],
    ["app_load_media", { path: outside }],
    ["app_get_transcript", { member: "../escape" }],
    ["app_get_transcript", { member: "symlink" }],
  ]) {
    assert.equal((await client.callTool({ name, arguments: args })).isError, true);
  }
});

test("watcher wakes for mentions, monitor stalls, any post, worker settlement, closure and timeout", async (t) => {
  const { promisify } = await import("node:util");
  const { execFile } = await import("node:child_process");
  const { renameSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "swarm-watcher-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = async (...extra) =>
    JSON.parse(
      (
        await promisify(execFile)(process.execPath, [
          watcher,
          "--swarm-dir",
          dir,
          "--since-seq",
          "1",
          "--timeout-sec",
          "2",
          ...extra,
        ])
      ).stdout,
    );
  const state = (status, closed = false) => {
    const f = join(dir, "members.json");
    writeFileSync(
      f + ".tmp",
      JSON.stringify({
        status: closed ? "closed" : "active",
        members: {
          coordinator: { role: "coordinator", status: "working" },
          reader: { provider: "codex", status },
        },
      }),
    );
    renameSync(f + ".tmp", f);
  };
  const post = (seq, agent, text) =>
    writeFileSync(join(dir, "board.jsonl"), JSON.stringify({ seq, agent, text }) + "\n");
  state("working");
  writeFileSync(
    join(dir, "board.jsonl"),
    JSON.stringify({
      seq: 2,
      agent: "reader",
      text: "@#ops",
      channel: "ops",
      channel_mentions: ["ops"],
    }) + "\n",
  );
  assert.equal((await run()).status, "mentions");
  writeFileSync(
    join(dir, "board.jsonl"),
    JSON.stringify({
      seq: 2,
      agent: "system",
      kind: "system",
      text: "@coordinator ended @reader.",
    }) + "\n",
  );
  assert.equal((await run("--timeout-sec", "0")).status, "watch_window_elapsed");
  post(2, "reader", "@coordinator ready");
  assert.equal((await run()).status, "mentions");
  post(2, "reader", "@all ready");
  assert.equal((await run()).unread_messages[0].seq, 2);
  post(2, "monitor", "[stall] check reader");
  assert.equal((await run()).status, "mentions");
  post(2, "user", "hello");
  assert.equal((await run("--wake-mode", "anything")).status, "anything");
  post(1, "user", "@all old");
  const transition = run();
  await delay(250);
  state("waiting");
  assert.equal((await transition).status, "workers_settled");
  post(2, "reader", "finished");
  assert.equal((await run()).status, "workers_settled");
  post(2, "coordinator", "@all");
  assert.equal((await run("--timeout-sec", "0")).status, "watch_window_elapsed");
  state("waiting", true);
  assert.equal((await run()).status, "swarm_closed");
});

test("concurrent hosts auto-initialize one swarm and keep workspace selection isolated", async (t) => {
  const { call, connect, workspace, tmp } = await fixture(t);
  const peer = await connect();
  const args = { action: "title", workspace_dir: workspace, title: "Shared" };
  const [first, other] = await Promise.all([
    call("swarm", args),
    peer.callTool({ name: "swarm", arguments: args }),
  ]);
  assert.equal(other.structuredContent.swarm_dir, first.swarm_dir);
  const secondWorkspace = join(tmp, "other");
  mkdirSync(secondWorkspace);
  const second = await call("swarm", { action: "new", workspace_dir: secondWorkspace });
  assert.equal((await call("swarm_pane")).swarm_dir, second.swarm_dir);
  const local = await call("app_poll_swarm", { workspace_dir: workspace });
  assert.deepEqual(
    local.available_swarms.map((s) => s.swarm_dir),
    [first.swarm_dir],
  );
  assert.equal((await call("app_poll_swarm")).available_swarms.length, 2);
});

test("host board_wait parks, wakes on channel addresses and any post, and respects closure", async (t) => {
  const { workspace, call } = await fixture(t);
  const { swarm_dir } = await call("swarm", { action: "new", workspace_dir: workspace, title: "-board" });
  const target = { swarm_dir };
  assert.equal((await call("swarm_pane", target)).members_state.title, "-board");
  assert((await call("board_wait", { ...target, park: true })).parked);
  assert.equal((await call("swarm", { action: "status" })).members[0].status, "waiting");
  await call("app_board_post", { text: "@#ops wake", channel: "ops" });
  const wake = await call("board_wait", { ...target, timeout_ms: 0 });
  assert(wake.woke);
  assert.equal(wake.messages[0].text, "@#ops wake");
  assert.equal((await call("swarm", { action: "status" })).members[0].status, "working");
  const waiting = call("board_wait", { wake_mode: "anything", timeout_ms: 2500 });
  await delay(100);
  await call("app_board_post", { text: "plain" });
  assert.equal((await waiting).messages[0].text, "plain");
  assert((await call("board_wait", { timeout_ms: 5 })).timed_out);
  await call("swarm", { action: "close" });
  assert.equal((await call("board_wait")).reason, "closed");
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
  assert.match(readFileSync(join(root, "skills/triad/SKILL.md"), "utf8"), /board_wait/);
});
