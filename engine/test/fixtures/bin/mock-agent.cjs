"use strict";
/**
 * Scripted stand-in for the `claude` and `codex` CLIs, used by the engine's
 * tests. It speaks the same wire formats the engine consumes
 * (`claude --output-format stream-json`, `codex exec --json`) and answers from
 * a scenario file instead of a model:
 *
 *   TRIAD_MOCK_SCENARIO  JSON file: { "roles": { "<key>": <reply> | [<reply>, ...] } }
 *   TRIAD_MOCK_LOG       JSONL file receiving one record per invocation
 *
 * A reply is looked up by the `[triad role=... slice=...]` tag the engine puts
 * at the top of every prompt, most specific key first:
 *   "<role>:<slice>@<runtime>", "<role>:<slice>", "<role>@<runtime>", "<role>"
 * A list is consumed one entry per call; the last entry repeats.
 *
 * Reply fields: text, structured, edits [{path, content | append | delete}],
 * fail (error text), sleepMs.
 *
 * The mock refuses to run with an API key in its environment or with
 * `claude --bare`, so a leak fails the test that caused it.
 */
const fs = require("node:fs");
const path = require("node:path");

const KEY_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"];

function record(entry) {
  const file = process.env.TRIAD_MOCK_LOG;
  if (file) fs.appendFileSync(file, JSON.stringify({ ts: Date.now(), pid: process.pid, ...entry }) + "\n");
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function flagValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

function parseTag(prompt) {
  const match = /\[triad role=([\w-]+)([^\]]*)\]/.exec(prompt);
  if (!match) return { role: "probe", attrs: {} };
  const attrs = {};
  for (const pair of match[2].trim().split(/\s+/).filter(Boolean)) {
    const eq = pair.indexOf("=");
    if (eq > 0) attrs[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return { role: match[1], attrs };
}

function pickReply(runtime, role, attrs) {
  if (role === "probe") return { text: "OK" };
  const file = process.env.TRIAD_MOCK_SCENARIO;
  if (!file) return null;
  const roles = JSON.parse(fs.readFileSync(file, "utf8")).roles || {};
  const slice = attrs.slice;
  const keys = [slice && `${role}:${slice}@${runtime}`, slice && `${role}:${slice}`, `${role}@${runtime}`, role].filter(Boolean);
  const key = keys.find((k) => roles[k] !== undefined);
  if (!key) return null;
  const entry = roles[key];
  if (!Array.isArray(entry)) return entry;
  // Calls are counted on disk because every call is a fresh process.
  const stateDir = path.join(path.dirname(file), ".mock-state");
  fs.mkdirSync(stateDir, { recursive: true });
  const counter = path.join(stateDir, key.replace(/[^\w.-]/g, "_"));
  const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
  fs.writeFileSync(counter, String(n + 1));
  return entry[Math.min(n, entry.length - 1)];
}

function applyEdits(cwd, edits) {
  const touched = [];
  for (const edit of edits || []) {
    const target = path.join(cwd, edit.path);
    if (edit.delete) {
      fs.rmSync(target, { force: true });
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (edit.append !== undefined) fs.appendFileSync(target, edit.append);
      else if (edit.base64 !== undefined) fs.writeFileSync(target, Buffer.from(edit.base64, "base64"));
      else fs.writeFileSync(target, edit.content ?? "");
    }
    touched.push(edit.path);
  }
  return touched;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runAgent(runtime, argv) {
  const prompt = fs.readFileSync(0, "utf8");
  const { role, attrs } = parseTag(prompt);
  const leaked = KEY_VARS.filter((name) => process.env[name]);
  const readonly = runtime === "claude" ? flagValue(argv, "--permission-mode") === "plan" : flagValue(argv, "-s") === "read-only";
  const cwd = runtime === "codex" ? flagValue(argv, "-C") || process.cwd() : process.cwd();
  const wantsSchema = runtime === "claude" ? argv.includes("--json-schema") : argv.includes("--output-schema");
  const model = flagValue(argv, runtime === "claude" ? "--model" : "-m");
  record({ runtime, role, attrs, argv, cwd, readonly, model, prompt, prompt_bytes: Buffer.byteLength(prompt), leaked, wants_schema: wantsSchema });

  if (leaked.length > 0) {
    process.stderr.write(`mock ${runtime}: API key present in the child environment: ${leaked.join(", ")}\n`);
    process.exit(3);
  }
  if (runtime === "claude" && argv.includes("--bare")) {
    process.stderr.write("mock claude: --bare must never be passed\n");
    process.exit(3);
  }

  const reply = pickReply(runtime, role, attrs);
  const failure = reply ? reply.fail : `mock ${runtime}: no scenario entry for role "${role}"`;
  if (reply && reply.sleepMs) await sleep(reply.sleepMs);

  if (runtime === "claude") {
    emit({ type: "system", subtype: "init", model });
    if (failure) {
      emit({ type: "result", subtype: "error_during_execution", is_error: true, result: failure });
      process.exit(1);
    }
    emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "README.md" } }] } });
    if (argv.includes("--agents")) {
      emit({ type: "assistant", parent_tool_use_id: "toolu_2", message: { content: [{ type: "tool_use", id: "toolu_3", name: "Write", input: { file_path: "component" } }] } });
    }
    const touched = readonly ? [] : applyEdits(cwd, reply.edits);
    for (const file of touched) {
      emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_e", name: "Edit", input: { file_path: file } }] } });
    }
    const text = reply.text ?? (reply.structured ? JSON.stringify(reply.structured) : "Done.");
    emit({ type: "assistant", message: { content: [{ type: "text", text }] } });
    emit({
      type: "result",
      subtype: "success",
      is_error: false,
      result: text,
      ...(wantsSchema && reply.structured !== undefined ? { structured_output: reply.structured } : {}),
      usage: { input_tokens: 1200, output_tokens: 80 },
    });
    return;
  }

  emit({ type: "thread.started", thread_id: "mock-thread" });
  emit({ type: "turn.started" });
  if (failure) {
    emit({ type: "turn.failed", error: { message: failure } });
    process.exit(1);
  }
  emit({ type: "item.started", item: { id: "item_1", type: "command_execution", command: "rg --files", status: "in_progress" } });
  emit({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "rg --files", exit_code: 0, status: "completed" } });
  const touched = readonly ? [] : applyEdits(cwd, reply.edits);
  if (touched.length > 0) {
    emit({ type: "item.completed", item: { id: "item_2", type: "file_change", changes: touched.map((p) => ({ path: p, kind: "update" })), status: "completed" } });
  }
  const text = wantsSchema && reply.structured !== undefined ? JSON.stringify(reply.structured) : (reply.text ?? "Done.");
  emit({ type: "item.completed", item: { id: "item_3", type: "agent_message", text } });
  const lastMessage = flagValue(argv, "-o");
  if (lastMessage) fs.writeFileSync(lastMessage, text);
  emit({ type: "turn.completed", usage: { input_tokens: 1500, output_tokens: 90 } });
}

exports.run = function run(runtime) {
  const argv = process.argv.slice(2);
  if (argv.includes("--version")) {
    process.stdout.write(runtime === "claude" ? "9.9.9 (Claude Code mock)\n" : "codex-cli 9.9.9-mock\n");
    return;
  }
  if (runtime === "claude" && argv[0] === "auth" && argv[1] === "status") {
    const method = process.env.TRIAD_MOCK_CLAUDE_AUTH || "claude.ai";
    if (method === "none") {
      process.stdout.write(JSON.stringify({ loggedIn: false }) + "\n");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: method, apiProvider: "firstParty", subscriptionType: "max" }) + "\n");
    return;
  }
  if (runtime === "codex" && argv[0] === "login" && argv[1] === "status") {
    const method = process.env.TRIAD_MOCK_CODEX_AUTH || "chatgpt";
    if (method === "none") {
      process.stderr.write("Not logged in\n");
      process.exit(1);
    }
    process.stderr.write(method === "chatgpt" ? "Logged in using ChatGPT\n" : "Logged in using an API key - sk-***\n");
    return;
  }
  const isAgentCall = runtime === "claude" ? argv.includes("-p") : argv[0] === "exec";
  if (!isAgentCall) {
    process.stderr.write(`mock ${runtime}: unsupported invocation ${argv.join(" ")}\n`);
    process.exit(2);
  }
  runAgent(runtime, argv).catch((err) => {
    process.stderr.write(`mock ${runtime}: ${err.stack || err}\n`);
    process.exit(1);
  });
};
