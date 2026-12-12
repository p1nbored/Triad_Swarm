#!/usr/bin/env node
// Emulate the CLI wire formats. Tests control progress through files outside the workspace.
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const args = process.argv.slice(2);
const claude = args.includes("-p");
const after = (flag) => args[args.indexOf(flag) + 1];
const emit = (obj) => console.log(JSON.stringify(obj));
const scratch = process.env.SWARM_TEST_CONTROL;
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

async function main() {
  if (args[0] === "--version") return console.log("mock CLI 1.0");
  if (args[0] === "auth") return emit({ loggedIn: true, authMethod: "claude.ai" });
  if (args[0] === "login") return console.log("Logged in using ChatGPT");
  let prompt = "";
  for await (const chunk of process.stdin) prompt += chunk;
  if (args.includes("--ephemeral") || args.includes("--no-session-persistence")) {
    return claude ? emit({ type: "result", subtype: "success", result: "OK" }) : fs.writeFileSync(after("-o"), "OK");
  }
  const mcp = claude
    ? JSON.parse(fs.readFileSync(after("--mcp-config"))).mcpServers.swarm_board.args
    : JSON.parse(
        args.find((s) => s.startsWith("mcp_servers.swarm_board.args=")).slice("mcp_servers.swarm_board.args=".length),
      );
  const agent = mcp[mcp.indexOf("--agent") + 1];
  const resumed = claude ? args.includes("--resume") : args[1] === "resume";
  const forked = claude ? args.includes("--fork-session") : args[1] === "fork";
  const id = resumed && !forked ? after(claude ? "--resume" : "resume") : randomUUID();
  const file = (suffix) => path.join(scratch, agent + "." + suffix);
  const plan = fs.existsSync(file("plan")) ? JSON.parse(fs.readFileSync(file("plan"))) : {};
  fs.appendFileSync(
    file("calls"),
    JSON.stringify({
      args,
      prompt,
      cwd: process.cwd(),
      id,
      pid: process.pid,
      leaked: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"].some((k) => process.env[k] !== undefined),
    }) + "\n",
  );
  if (plan.rejectSession && (resumed || forked)) throw Error("Session unavailable");
  if (plan.quota && !fs.existsSync(file("retried"))) {
    fs.writeFileSync(file("retried"), "");
    throw Error("429 rate limit");
  }
  if (plan.fail) throw Error("Worker fixture failure");
  emit(claude ? { type: "system", subtype: "init", session_id: id } : { type: "thread.started", thread_id: id });
  emit(
    claude
      ? {
          type: "assistant",
          session_id: id,
          message: { content: [{ type: "thinking", thinking: "Inspecting assignment" }] },
        }
      : { type: "item.completed", item: { type: "reasoning", text: "Inspecting assignment" } },
  );
  if (plan.child) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 30000)"], { stdio: "ignore" });
    fs.writeFileSync(file("child"), String(child.pid));
  }
  while (plan.gate && !fs.existsSync(path.join(scratch, plan.gate))) await delay(15);
  if (plan.post) {
    const req = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "board_post", arguments: { text: plan.post } },
    };
    const res = spawnSync(process.execPath, mcp, { input: JSON.stringify(req) + "\n", encoding: "utf8" });
    if (res.status !== 0 || JSON.parse(res.stdout).result.isError)
      throw Error("MCP post failed " + res.stdout + res.stderr);
  }
  const reply = agent + " completed the request";
  if (claude) {
    emit({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
    emit({ type: "result", subtype: "success", result: reply, session_id: id });
  } else {
    emit({ type: "item.completed", item: { type: "agent_message", text: reply } });
    fs.writeFileSync(after("-o"), reply);
    emit({ type: "turn.completed" });
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
