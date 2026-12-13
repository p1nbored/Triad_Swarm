#!/usr/bin/env node
// Emulate the CLI wire formats. Tests control progress through files outside the workspace.
const fs = require("node:fs");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { spawn, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const args = process.argv.slice(2);
function flagValue(flag) {
  const index = args.indexOf(flag);
  if (index !== -1) return args[index + 1];
  return args.find((arg) => arg.startsWith(flag + "="))?.slice(flag.length + 1);
}
const emit = (obj) => console.log(JSON.stringify(obj));
const scratch = process.env.SWARM_TEST_CONTROL;
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
const exists = (name) => scratch && fs.existsSync(path.join(scratch, name));
const log = (name, record) => fs.appendFileSync(path.join(scratch, name), JSON.stringify(record) + "\n");
const leaked = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY"].some((k) => k in process.env);
const agentOf = (mcp) => mcp.args[mcp.args.indexOf("--agent") + 1];
const planFor = (agent) =>
  exists(agent + ".plan") ? JSON.parse(fs.readFileSync(path.join(scratch, agent + ".plan"))) : {};

function quota(agent, plan) {
  if (!plan.quota || exists(agent + ".retried")) return false;
  fs.writeFileSync(path.join(scratch, agent + ".retried"), "");
  return true;
}

async function work(job) {
  const { plan, agent, mcp, cwd } = job;
  if (plan.child) {
    job.child = spawn(process.execPath, ["-e", "setInterval(() => {}, 30000)"], { stdio: "ignore", cwd });
    fs.writeFileSync(path.join(scratch, agent + ".child"), String(job.child.pid));
  }
  while (plan.gate && !exists(plan.gate) && !job.stopped) await delay(15);
  if (job.stopped) return;
  if (plan.crashServer) {
    fs.writeSync(2, "fixture crashed mid-turn\n");
    process.exit(17);
  }
  if (plan.park) {
    const req = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "swarm_wait", arguments: { since: plan.park } },
    };
    const result = spawnSync(mcp.command, mcp.args, {
      cwd,
      input: JSON.stringify(req) + "\n",
      encoding: "utf8",
    });
    if (result.status !== 0 || !JSON.parse(result.stdout).result.content[0].text.includes("Waiting for"))
      throw Error("Park failed");
    while (!job.stopped) await delay(20);
    return;
  }
  if (plan.post) {
    const req = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "post_message", arguments: { text: plan.post } },
    };
    const res = spawnSync(mcp.command, mcp.args, {
      cwd,
      input: JSON.stringify(req) + "\n",
      encoding: "utf8",
    });
    if (res.status !== 0 || JSON.parse(res.stdout).result.isError)
      throw Error("MCP post failed " + res.stdout + res.stderr);
  }
}

async function appServer() {
  if (args[1] !== "--listen" || args[2] !== "stdio://") throw Error("Expected stdio");
  const rpc = (msg) => emit({ jsonrpc: "2.0", ...msg });
  const threads = new Map();
  const answers = new Map();
  let initialized = false;
  const notify = (job, method, params) =>
    rpc({ method, params: { threadId: job.threadId, turnId: job.turnId, ...params } });

  function complete(job, status, error = null) {
    if (job.stopped) return;
    job.stopped = true;
    job.child?.kill();
    rpc({
      method: "turn/completed",
      params: { threadId: job.threadId, turn: { id: job.turnId, status, error, items: [] } },
    });
  }

  async function run(job) {
    const { agent, plan } = job;
    if (quota(agent, plan))
      return complete(job, "failed", { message: "Capacity", codexErrorInfo: "usageLimitExceeded" });
    if (plan.fail) {
      const error = { message: "Worker fixture failure" };
      notify(job, "error", { willRetry: false, error });
      return complete(job, "failed", error);
    }
    if (plan.retry) notify(job, "error", { willRetry: true, error: { message: "429 retrying" } });
    notify(job, "item/started", { item: { type: "reasoning" } });
    notify(job, "item/reasoning/summaryTextDelta", { delta: "Inspecting" });
    notify(job, "item/completed", { item: { type: "reasoning", summary: ["Inspecting assignment"] } });
    notify(job, "item/started", { item: { type: "agentMessage" } });
    if (plan.requests) {
      await Promise.all(
        plan.requests.map(
          (method) =>
            new Promise((resolve) => {
              const id = randomUUID();
              answers.set(id, resolve);
              rpc({ id, method, params: { threadId: job.threadId, turnId: job.turnId } });
            }),
        ),
      );
    }
    await work(job);
    if (job.stopped) return;
    const text = job.ephemeral ? "OK" : agent + " completed the request";
    notify(job, "item/agentMessage/delta", { delta: text });
    notify(job, "item/completed", { item: { type: "agentMessage", text } });
    complete(job, "completed");
  }

  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    const msg = JSON.parse(line);
    const { method, id, params: p = {} } = msg;
    log("rpc.jsonl", { ...msg, serverPid: process.pid });
    if (msg.jsonrpc !== "2.0") throw Error("Invalid RPC version");
    if (!method) {
      answers.get(id)?.(msg);
      answers.delete(id);
      continue;
    }
    const reply = (result) => rpc({ id, result });
    const reject = (message) => rpc({ id, error: { code: -32602, message } });
    if (method === "initialize") {
      reply({ userAgent: "fixture" });
    } else if (method === "initialized") {
      initialized = true;
    } else if (!initialized) {
      reject("Missing initialized");
    } else if (method === "account/read") {
      reply({ account: { type: exists("key-login") || exists("key-account") ? "apiKey" : "chatgpt" } });
    } else if (["thread/start", "thread/resume", "thread/fork"].includes(method)) {
      const mcp = p.config.mcp_servers?.swarm_board;
      const agent = p.ephemeral ? "doctor" : agentOf(mcp);
      const plan = planFor(agent);
      const threadId = method === "thread/resume" ? p.threadId : randomUUID();
      const call = {
        args,
        method,
        threadId,
        sourceThreadId: p.threadId ?? null,
        model: p.model,
        effort: p.config.model_reasoning_effort,
        cwd: p.cwd,
        prompt: "",
        id: threadId,
        pid: process.pid,
        serverPid: process.pid,
        leaked,
        config: p.config,
      };
      if (plan.rejectSession && p.threadId) {
        log(agent + ".calls", call);
        reject("Session unavailable");
        continue;
      }
      const thread = { id: threadId, forkedFromId: method === "thread/fork" ? p.threadId : null };
      threads.set(threadId, { ...p, threadId, agent, mcp, plan, call });
      reply({ thread });
      rpc({ method: "thread/started", params: { thread } });
    } else if (method === "turn/start") {
      const job = threads.get(p.threadId);
      if (!job || p.cwd !== job.cwd || p.model !== job.model || p.approvalPolicy !== "never") {
        reject("Invalid turn");
        continue;
      }
      job.turnId = randomUUID();
      log(job.agent + ".calls", { ...job.call, effort: p.effort, prompt: p.input[0].text });
      reply({ turn: { id: job.turnId, status: "inProgress", items: [] } });
      // Do not await here. The transport must keep accepting sibling requests and interrupts.
      run(job).catch((e) => complete(job, "failed", { message: e.message }));
    } else if (method === "turn/interrupt") {
      const job = threads.get(p.threadId);
      if (!job || p.turnId !== job.turnId) reject("Unknown turn");
      else if (!job.plan.ignoreInterrupt) {
        reply({});
        complete(job, "interrupted");
      }
    } else if (method === "thread/unsubscribe") {
      const job = threads.get(p.threadId);
      if (job) {
        job.stopped = true;
        job.child?.kill();
      }
      threads.delete(p.threadId);
      reply({ status: "unsubscribed" });
    } else reject("Unknown method " + method);
  }
  for (const job of threads.values()) {
    job.stopped = true;
    job.child?.kill();
  }
}

async function main() {
  if (args[0] === "--version") return console.log("mock CLI 1.0");
  if (args[0] === "app-server") return appServer();
  if (exists("key-login")) {
    if (args[0] === "auth") return emit({ loggedIn: true, authMethod: "api_key" });
    if (args[0] === "login") return console.log("Logged in using an API key");
  }
  if (args[0] === "auth") return emit({ loggedIn: true, authMethod: "claude.ai" });
  if (args[0] === "login") return console.log("Logged in using ChatGPT");
  if (flagValue("--input-format") === "stream-json" && flagValue("--output-format") === "stream-json")
    return claudeSdk();
  throw Error("Unknown worker command");
}

async function claudeSdk() {
  const readonly = args.includes("--no-session-persistence");
  const config = flagValue("--mcp-config");
  const mcp = config && JSON.parse(config).mcpServers.swarm_board;
  const agent = readonly ? "doctor" : agentOf(mcp);
  const plan = planFor(agent);
  const resumed = flagValue("--resume") ?? null;
  const forked = args.includes("--fork-session");
  const id = resumed && !forked ? resumed : randomUUID();
  const cwd = process.cwd();
  const call = {
    args,
    cwd,
    id,
    pid: process.pid,
    leaked,
    resumed,
    forked,
    model: flagValue("--model"),
    effort: flagValue("--effort"),
    strictMcp: args.includes("--strict-mcp-config"),
    settingSources: flagValue("--setting-sources"),
    permissionMode: flagValue("--permission-mode"),
    permissionApproved: null,
  };

  let pending;
  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    const msg = JSON.parse(line);
    if (msg.type === "control_request") {
      if (msg.request?.subtype === "initialize") {
        call.rolePrompt = msg.request.appendSystemPrompt;
        call.promptSnapshot = msg.request.systemPromptSnapshot;
      }
      emit({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: {
            commands: [],
            output_style: "default",
            available_output_styles: ["default"],
            mcp_servers_applied: true,
          },
        },
      });
      continue;
    }
    if (msg.type === "user") {
      const content = msg.message.content;
      call.prompt =
        typeof content === "string"
          ? content
          : content
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("");
      if (plan.requestPermissionTool) {
        pending = randomUUID();
        emit({
          type: "control_request",
          request_id: pending,
          request: {
            subtype: "can_use_tool",
            tool_name: plan.requestPermissionTool,
            tool_use_id: randomUUID(),
            input: { value: "test input" },
          },
        });
        continue;
      }
    } else if (msg.type === "control_response" && pending && msg.response.request_id === pending) {
      if (msg.response.subtype !== "success") throw Error("Permission request failed");
      const decision = msg.response.response;
      call.permissionApproved = decision.behavior === "allow";
      call.permissionMessage = decision.message;
      call.permissionInput = decision.updatedInput;
    } else continue;

    log(agent + ".calls", call);
    const failure =
      plan.rejectSession && resumed
        ? "Session unavailable"
        : quota(agent, plan)
          ? "429 rate limit"
          : plan.fail
            ? "Worker fixture failure"
            : null;
    if (failure) {
      emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: [failure],
        session_id: id,
      });
      process.exitCode = 1;
      return;
    }
    emit({ type: "system", subtype: "init", session_id: id });
    if (!readonly) {
      emit({
        type: "assistant",
        session_id: id,
        message: { content: [{ type: "thinking", thinking: "Inspecting assignment" }] },
      });
      const job = { plan, agent, mcp, cwd };
      await work(job);
      job.child?.kill();
    }
    const reply = readonly ? "OK" : agent + " completed the request";
    emit({ type: "assistant", session_id: id, message: { content: [{ type: "text", text: reply }] } });
    emit({ type: "result", subtype: "success", is_error: false, result: reply, session_id: id });
    return;
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
