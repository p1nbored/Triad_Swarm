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
  constructor(dataDir) {
    this.proc = spawn(
      process.execPath,
      [serverDist, `--plugin-root=${pluginRoot}`, `--data-dir=${dataDir}`],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          ANTHROPIC_API_KEY: "sk-ant-should-be-stripped",
          OPENAI_API_KEY: "sk-openai-should-be-stripped",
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

test("agy-server MCP tools, MCP App resource, ETag delta polling, media loader, and Ratchet adoption", async () => {
  const ws = mkdtempSync(resolve(tmpdir(), "triad-mcp-ws-"));
  const dataDir = mkdtempSync(resolve(tmpdir(), "triad-mcp-data-"));
  const client = new StdioMcpClient(dataDir);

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

    // 2. Verify UI resource serves single-file HTML with profile=mcp-app
    const resRead = await client.request("resources/read", {
      uri: "ui://triad-swarm/board.html",
    });
    assert.equal(resRead.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.match(resRead.contents[0].text, /<!DOCTYPE html>/i);

    // 3. Verify subscription auth isolation in triad_doctor
    const doc = await client.request("tools/call", { name: "triad_doctor", arguments: {} });
    assert.equal(doc.structuredContent.auth_isolation.anthropic_api_key_stripped, true);
    assert.equal(doc.structuredContent.auth_isolation.openai_api_key_stripped, true);

    // 4. Start mission & verify state bus bootstrap + delta ETag polling + Ratchet adoption
    const started = await client.request("tools/call", {
      name: "triad_start_mission",
      arguments: {
        workspace: ws,
        title: "Full-Stack Billing Upgrade",
        objective: "Add idempotent webhook handler and dashboard tab",
        tier: "L",
      },
    });
    const runDir = started.structuredContent.run_dir;
    assert.ok(existsSync(resolve(runDir, "board.jsonl")));
    assert.ok(existsSync(resolve(runDir, "members.json")));
    assert.ok(existsSync(resolve(runDir, "view.json")));

    // Write rich Tier-L view.json with proposals, blind review, screenshot, and ratchet
    const onePxPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    const shotPath = resolve(runDir, "shot.png");
    writeFileSync(shotPath, onePxPng);

    writeFileSync(
      resolve(runDir, "view.json"),
      JSON.stringify({
        version: 2,
        as_of_seq: 1,
        headline: "Full-Stack Billing Upgrade",
        tier: "L",
        phase: { index: 3, total: 4, label: "Holistic Blind Review" },
        attention: [{ kind: "429", title: "Codex 429 cooldown", detail: "Auto-resuming in 12s" }],
        workstreams: [
          {
            id: "be-1",
            title: "Webhook Idempotency Engine",
            squad: "BE Squad",
            model: "codex-astra",
            status: "done",
            files: ["src/webhooks.ts"],
            refs: [1],
          },
        ],
        screenshots: [{ path: shotPath, caption: "Billing tab verified", route: "/billing" }],
        proposals: {
          gemini: { author: "Gemini", model: "gemini-4-carbon", summary: "Idempotency table" },
          claude: { author: "Claude", model: "claude-fable", summary: "Event ledger", is_base_winner: true },
          gpt: { author: "Astra", model: "codex-astra", summary: "Advisory lock" },
          synthesis: { base_winner: "claude", summary: "Merged Fable ledger with Astra advisory lock" },
        },
        reviews: {
          round: 2,
          max_rounds: 2,
          status: "APPROVED_WITH_NOTES",
          locked_r1_issues: [
            {
              id: "R1-1",
              severity: "P1_BLOCKING",
              title: "Duplicate replay race",
              repro_scenario: "Send two concurrent POST /webhook with identical event_id",
              status: "fixed",
            },
          ],
          verdicts: [{ reviewer: "astra-blind", model: "codex-astra", verdict: "APPROVED_WITH_NOTES" }],
        },
        ratchet: {
          title: "Webhook Idempotency Key Constraint",
          rule: "All Stripe/Billing webhook handlers MUST wrap event_id insertion inside a UNIQUE DB transaction before side effects.",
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
    const etag1 = poll1.structuredContent.etag;

    // Poll again with matching ETag -> not_modified
    const poll2 = await client.request("tools/call", {
      name: "app_poll_board",
      arguments: { etag: etag1 },
    });
    assert.equal(poll2.structuredContent.not_modified, true);

    // Load screenshot media as safe data URL
    const mediaRes = await client.request("tools/call", {
      name: "app_load_media",
      arguments: { run_dir: runDir, path: shotPath },
    });
    assert.match(mediaRes.structuredContent.data_url, /^data:image\/png;base64,/);

    // Adopt Harness Ratchet into workspace AGENTS.md
    const adoptRes = await client.request("tools/call", {
      name: "app_control_mission",
      arguments: { run_dir: runDir, action: "adopt_ratchet" },
    });
    assert.equal(adoptRes.structuredContent.ok, true);
    const agentsMd = readFileSync(resolve(ws, "AGENTS.md"), "utf8");
    assert.match(agentsMd, /Webhook Idempotency Key Constraint/);

    // Submit async outbox event result
    const evSub = await client.request("tools/call", {
      name: "triad_submit_event_result",
      arguments: {
        run_dir: runDir,
        event_id: "ev-prop-1",
        result: { author: "Gemini 4 Carbon", summary: "Clean RFC" },
      },
    });
    assert.equal(evSub.structuredContent.ok, true);
    assert.ok(existsSync(resolve(runDir, "events", "inbox", "ev-prop-1.res.json")));
  } finally {
    await client.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
