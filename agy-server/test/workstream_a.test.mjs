import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(__dirname, "..", "..");
const serverDist = resolve(pluginRoot, "agy-server", "dist", "index.cjs");
const hookPreToolDist = resolve(pluginRoot, "agy-server", "dist", "hook_pre_tool.cjs");
const hookStopDist = resolve(pluginRoot, "agy-server", "dist", "hook_stop.cjs");
const watcherScript = resolve(pluginRoot, "skills", "triad", "scripts", "watch_outbox.mjs");

function runHookSync(hookScriptPath, stdinPayload, env = {}) {
  const out = execFileSync(process.execPath, [hookScriptPath], {
    input: JSON.stringify(stdinPayload),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return JSON.parse(out.trim());
}

/**
 * Minimal newline-delimited JSON-RPC stdio client matching @modelcontextprotocol/sdk StdioServerTransport.
 */
class StdioMcpClient {
  constructor(dataDir, extraEnv = {}) {
    this.proc = spawn(
      process.execPath,
      [serverDist, `--plugin-root=${pluginRoot}`, `--data-dir=${dataDir}`],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          ANTHROPIC_API_KEY: "sk-ant-should-be-stripped",
          OPENAI_API_KEY: "sk-openai-should-be-stripped",
          ...extraEnv,
        },
      }
    );
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";

    this.proc.stdout.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");
      let nl;
      while ((nl = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(JSON.stringify(msg.error)));
          else res(msg.result);
        }
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async close() {
    this.proc.stdin.end();
    this.proc.kill("SIGTERM");
  }
}

test("PreToolUse hook enforces .triad/active.lock source-write protection while allowing .triad/ and brain/", () => {
  const ws = mkdtempSync(resolve(tmpdir(), "triad-ws-hook-"));
  const artifactDir = resolve(tmpdir(), "triad-brain-123");
  try {
    // 1. Unlocked workspace -> allow source edit
    let res = runHookSync(hookPreToolDist, {
      conversationId: "conv-1",
      workspacePaths: [ws],
      artifactDirectoryPath: artifactDir,
      cwd: ws,
      hookEventName: "PreToolUse",
      toolCall: { name: "edit_file", args: { Path: resolve(ws, "src", "app.ts") } },
    });
    assert.equal(res.decision, "allow");

    // 2. Engage active.lock -> deny business source edit
    mkdirSync(resolve(ws, ".triad"), { recursive: true });
    writeFileSync(
      resolve(ws, ".triad", "active.lock"),
      JSON.stringify({ mission_id: "m-1", status: "running" })
    );

    res = runHookSync(hookPreToolDist, {
      conversationId: "conv-1",
      workspacePaths: [ws],
      artifactDirectoryPath: artifactDir,
      cwd: ws,
      hookEventName: "PreToolUse",
      toolCall: { name: "write_file", args: { Path: resolve(ws, "src", "app.ts") } },
    });
    assert.equal(res.decision, "deny");
    assert.match(res.reason, /active\.lock/);

    // 3. Allow writes inside <workspace>/.triad/
    res = runHookSync(hookPreToolDist, {
      conversationId: "conv-1",
      workspacePaths: [ws],
      artifactDirectoryPath: artifactDir,
      cwd: ws,
      hookEventName: "PreToolUse",
      toolCall: { name: "write_file", args: { Path: resolve(ws, ".triad", "context_pack.md") } },
    });
    assert.equal(res.decision, "allow");

    // 4. Allow writes inside artifactDirectoryPath
    res = runHookSync(hookPreToolDist, {
      conversationId: "conv-1",
      workspacePaths: [ws],
      artifactDirectoryPath: artifactDir,
      cwd: ws,
      hookEventName: "PreToolUse",
      toolCall: { name: "write_file", args: { Path: resolve(artifactDir, "summary.md") } },
    });
    assert.equal(res.decision, "allow");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Stop hook blocks premature stop on pending non-escalation outbox events and prevents infinite continuation", () => {
  const ws = mkdtempSync(resolve(tmpdir(), "triad-ws-stop-"));
  const runDir = resolve(ws, ".triad", "runs", "m-stop");
  try {
    mkdirSync(resolve(runDir, "events", "outbox"), { recursive: true });
    mkdirSync(resolve(runDir, "events", "inbox"), { recursive: true });
    writeFileSync(
      resolve(ws, ".triad", "active.lock"),
      JSON.stringify({ mission_id: "m-stop", conversation_id: "conv-stop", run_dir: runDir })
    );

    // 1. No pending events -> allow stop (0-token background watcher sleep)
    let res = runHookSync(hookStopDist, {
      conversationId: "conv-stop",
      workspacePaths: [ws],
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
      executionNum: 0,
    });
    assert.equal(res.decision, "allow");

    // 2. Unanswered NEED_BROWSER_QA -> block stop with decision: "continue"
    writeFileSync(
      resolve(runDir, "events", "outbox", "ev-01.req.json"),
      JSON.stringify({ type: "NEED_BROWSER_QA", payload: { url: "http://localhost:3000" } })
    );
    res = runHookSync(hookStopDist, {
      conversationId: "conv-stop",
      workspacePaths: [ws],
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
      executionNum: 0,
    });
    assert.equal(res.decision, "continue");
    assert.match(res.reason, /NEED_BROWSER_QA/);

    // 3. continuationActive=true -> allow stop to avoid infinite loop
    res = runHookSync(hookStopDist, {
      conversationId: "conv-stop",
      workspacePaths: [ws],
      terminationReason: "NO_TOOL_CALL",
      continuationActive: true,
      executionNum: 1,
    });
    assert.equal(res.decision, "allow");

    // 4. Mark ev-01 answered and emit USER_ESCALATION -> allow stop so user can reply
    writeFileSync(resolve(runDir, "events", "inbox", "ev-01.res.json"), JSON.stringify({ ok: true }));
    writeFileSync(
      resolve(runDir, "events", "outbox", "ev-02.req.json"),
      JSON.stringify({ type: "USER_ESCALATION", payload: { reason: "2-round cap" } })
    );
    res = runHookSync(hookStopDist, {
      conversationId: "conv-stop",
      workspacePaths: [ws],
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
      executionNum: 0,
    });
    assert.equal(res.decision, "allow");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("watch_outbox.mjs wakes immediately on unanswered outbox events", async () => {
  const runDir = mkdtempSync(resolve(tmpdir(), "triad-watch-"));
  try {
    mkdirSync(resolve(runDir, "events", "outbox"), { recursive: true });
    mkdirSync(resolve(runDir, "events", "inbox"), { recursive: true });

    const child = spawn(process.execPath, [watcherScript, "--run-dir", runDir, "--timeout-sec", "10"]);
    let stdout = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });

    setTimeout(() => {
      writeFileSync(
        resolve(runDir, "events", "outbox", "ev-99.req.json"),
        JSON.stringify({ type: "NEED_GEMINI_PROPOSAL", payload: { topic: "Auth redesign" } })
      );
    }, 150);

    const code = await new Promise((r) => child.on("close", r));
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.status, "events_ready");
    assert.equal(parsed.pending_events.length, 1);
    assert.equal(parsed.pending_events[0].event_id, "ev-99");
    assert.equal(parsed.pending_events[0].type, "NEED_GEMINI_PROPOSAL");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("Joint A+B integration: agy-server <-> triad-engine CLI, ETag polling, watch_outbox wakeup, media loader, and Ratchet adoption", async () => {
  const ws = mkdtempSync(resolve(tmpdir(), "triad-mcp-ws-"));
  const dataDir = mkdtempSync(resolve(tmpdir(), "triad-mcp-data-"));
  const fixturesBin = resolve(pluginRoot, "engine", "test", "fixtures", "bin");
  const scenarioFile = resolve(dataDir, "scenario.json");

  // Initialize a real temporary Git repo for triad-engine worktrees
  execFileSync("git", ["init", "-b", "main"], { cwd: ws });
  execFileSync("git", ["config", "user.email", "test@triad.local"], { cwd: ws });
  execFileSync("git", ["config", "user.name", "Triad Test"], { cwd: ws });
  mkdirSync(resolve(ws, "src"), { recursive: true });
  writeFileSync(resolve(ws, "src", "hello.ts"), "export const greeting = 'old';\n");
  execFileSync("git", ["add", "."], { cwd: ws });
  execFileSync("git", ["commit", "-m", "chore: initial commit"], { cwd: ws });

  // Scripted mock claude/codex responses for Tier-S fast-track slice + post-completion peer helper
  writeFileSync(
    scenarioFile,
    JSON.stringify({
      roles: {
        worker: {
          text: "Updated greeting constant cleanly.",
          edits: [{ path: "src/hello.ts", content: "export const greeting = 'hello triad';\n" }],
        },
        "peer_member:peer-helper": {
          text: "Peer helper reporting in: API schema looks consistent!",
        },
      },
    })
  );

  const client = new StdioMcpClient(dataDir, {
    PATH: `${fixturesBin}:${process.env.PATH || ""}`,
    TRIAD_MOCK_SCENARIO: scenarioFile,
  });

  try {
    const initRes = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    });
    assert.equal(initRes.serverInfo.name, "triad-swarm");
    client.notify("notifications/initialized");

    // 1. Verify tools & _meta entrypoints / visibility
    const { tools } = await client.request("tools/list");
    const openPanel = tools.find((t) => t.name === "triad_open_panel");
    assert.ok(openPanel);
    assert.equal(openPanel._meta.ui.resourceUri, "ui://triad-swarm/board.html");
    assert.deepEqual(openPanel._meta["com.google.antigravity/ui"].entrypoints, [
      { type: "aux_pane", title: "Triad Swarm" },
      { type: "global", title: "Triad Swarm" },
    ]);

    const appPoll = tools.find((t) => t.name === "app_poll_board");
    assert.deepEqual(appPoll._meta.ui.visibility, ["app"]);

    // 2. Verify UI resource serves real single-file Vite bundle with profile=mcp-app
    const resRead = await client.request("resources/read", {
      uri: "ui://triad-swarm/board.html",
    });
    assert.equal(resRead.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.match(resRead.contents[0].text, /<!DOCTYPE html>/i);
    assert.ok(resRead.contents[0].text.length > 50000);

    // 3. Verify real triad-engine doctor --json with API key stripping
    const doc = await client.request("tools/call", { name: "triad_doctor", arguments: {} });
    assert.equal(doc.structuredContent.source, "triad-engine");
    assert.equal(doc.structuredContent.ok, true);

    // 4. Start real Tier-S mission via triad-engine & engage active.lock
    const started = await client.request("tools/call", {
      name: "triad_start_mission",
      arguments: {
        workspace: ws,
        title: "Typo fix in greeting",
        objective: "Update greeting constant in src/hello.ts",
        tier: "S",
      },
    });
    assert.equal(started.structuredContent.ok, true);
    assert.equal(started.structuredContent.lock_engaged, true);
    const runDir = started.structuredContent.run_dir;
    assert.ok(existsSync(resolve(ws, ".triad", "active.lock")));

    // 5. Wait for watch_outbox.mjs to wake up on triad-engine's MISSION_COMPLETE event!
    const watchChild = spawn(process.execPath, [
      watcherScript,
      "--run-dir",
      runDir,
      "--timeout-sec",
      "20",
    ]);
    let watchOut = "";
    watchChild.stdout.on("data", (c) => {
      watchOut += c.toString("utf8");
    });
    const watchCode = await new Promise((r) => watchChild.on("close", r));
    assert.equal(watchCode, 0);
    const wake = JSON.parse(watchOut);
    assert.equal(wake.status, "events_ready");
    assert.ok(wake.pending_events.some((e) => e.type === "MISSION_COMPLETE"));

    // 6. Add screenshot & ratchet to view.json to verify UI app-only tools
    const onePxPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    const shotPath = resolve(runDir, "shot.png");
    writeFileSync(shotPath, onePxPng);

    const existingView = JSON.parse(readFileSync(resolve(runDir, "view.json"), "utf8"));
    writeFileSync(
      resolve(runDir, "view.json"),
      JSON.stringify({
        ...existingView,
        screenshots: [{ id: "s1", path: shotPath, caption: "Greeting verified", route: "/" }],
        ratchet: {
          title: "Constant Export Check",
          rule: "Always export typed greeting constants from src/hello.ts.",
          target_file: "AGENTS.md",
        },
      })
    );

    const poll1 = await client.request("tools/call", {
      name: "app_poll_board",
      arguments: {},
    });
    assert.equal(poll1.structuredContent.has_run, true);
    assert.equal(poll1.structuredContent.not_modified, false);
    assert.ok(Array.isArray(poll1.structuredContent.configured_models));
    assert.ok(poll1.structuredContent.configured_models.length >= 2);
    assert.ok(Array.isArray(poll1.structuredContent.channels));
    assert.equal(poll1.structuredContent.channels.length, 0);
    const etag1 = poll1.structuredContent.etag;

    const poll2 = await client.request("tools/call", {
      name: "app_poll_board",
      arguments: { etag: etag1 },
    });
    assert.equal(poll2.structuredContent.not_modified, true);

    const mediaRes = await client.request("tools/call", {
      name: "app_load_media",
      arguments: { run_dir: runDir, path: shotPath },
    });
    assert.match(mediaRes.structuredContent.data_url, /^data:image\/png;base64,/);

    const adoptRes = await client.request("tools/call", {
      name: "app_control_mission",
      arguments: { run_dir: runDir, action: "adopt_ratchet" },
    });
    assert.equal(adoptRes.structuredContent.ok, true);
    assert.match(readFileSync(resolve(ws, "AGENTS.md"), "utf8"), /Constant Export Check/);

    // 7. Full Native Swarm P2P Parity: channels, post-completion reactive + Add Worker, app_board_post, triad_board_read, and kill!
    const createChan = await client.request("tools/call", {
      name: "app_manage_swarm",
      arguments: {
        run_dir: runDir,
        action: "channel",
        channel_op: "create",
        channel: "api-sync",
        topic: "API contract sync",
      },
    });
    assert.equal(createChan.structuredContent.ok, true);

    const addHelper = await client.request("tools/call", {
      name: "triad_swarm_manage",
      arguments: {
        run_dir: runDir,
        action: "add",
        name: "peer-helper",
        brief: "Verify API contract consistency and report back.",
        workspace_mode: "inherit",
      },
    });
    assert.equal(addHelper.structuredContent.ok, true);

    // Wait up to 8s for the post-completion reactive wakeup to run peer-helper via mock CLI and post its reply!
    const deadline = Date.now() + 8000;
    let helperReplied = false;
    while (Date.now() < deadline) {
      const checkRead = await client.request("tools/call", {
        name: "triad_board_read",
        arguments: { run_dir: runDir, agent: "gemini-liaison", limit: 50 },
      });
      const msgs = checkRead.structuredContent.messages || [];
      if (msgs.some((m) => m.agent === "peer-helper" && /API schema looks consistent/.test(m.text))) {
        helperReplied = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(helperReplied, true, "peer-helper woke reactively after mission completion and posted on the board");

    // Subscribe peer-helper to #api-sync, post to #api-sync via app_board_post, and read as peer-helper
    await client.request("tools/call", {
      name: "app_manage_swarm",
      arguments: {
        run_dir: runDir,
        action: "channel",
        channel_op: "subscribe",
        channel: "api-sync",
        members: ["peer-helper"],
      },
    });

    const postChan = await client.request("tools/call", {
      name: "app_board_post",
      arguments: {
        run_dir: runDir,
        channel: "api-sync",
        text: "@#api-sync Contract v2 finalized.",
      },
    });
    assert.equal(postChan.structuredContent.ok, true);
    assert.equal(postChan.structuredContent.message.channel, "api-sync");

    const readChan = await client.request("tools/call", {
      name: "triad_board_read",
      arguments: { run_dir: runDir, agent: "peer-helper", channel: "api-sync" },
    });
    assert.equal(readChan.structuredContent.ok, true);
    assert.ok(readChan.structuredContent.messages.some((m) => /Contract v2 finalized/.test(m.text)));

    const pollAfterChan = await client.request("tools/call", {
      name: "app_poll_board",
      arguments: { run_dir: runDir },
    });
    assert.ok(pollAfterChan.structuredContent.channels.some((ch) => ch.name === "api-sync"));
    assert.ok(pollAfterChan.structuredContent.members_state.members.some((m) => m.name === "peer-helper"));

    const killHelper = await client.request("tools/call", {
      name: "app_manage_swarm",
      arguments: { run_dir: runDir, action: "kill", name: "peer-helper" },
    });
    assert.equal(killHelper.structuredContent.ok, true);
    const pollAfterKill = await client.request("tools/call", {
      name: "app_poll_board",
      arguments: { run_dir: runDir },
    });
    assert.equal(
      pollAfterKill.structuredContent.members_state.members.find((m) => m.name === "peer-helper").killed,
      true
    );

    // 8. Call triad_get_report -> invokes triad-engine report --json & clears active.lock!
    const reportRes = await client.request("tools/call", {
      name: "triad_get_report",
      arguments: { run_dir: runDir, release_lock: true },
    });
    assert.equal(reportRes.structuredContent.source, "triad-engine");
    assert.equal(reportRes.structuredContent.lock_released, true);
    assert.equal(existsSync(resolve(ws, ".triad", "active.lock")), false);
  } finally {
    await client.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
