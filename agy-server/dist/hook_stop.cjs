"use strict";

// src/hook_stop.ts
var import_node_fs = require("node:fs");
var import_node_path = require("node:path");
function readStdinSync() {
  try {
    return (0, import_node_fs.readFileSync)(0, "utf8");
  } catch {
    return "";
  }
}
function scanPendingOutboxEvents(runDir) {
  const outboxDir = (0, import_node_path.resolve)(runDir, "events", "outbox");
  const inboxDir = (0, import_node_path.resolve)(runDir, "events", "inbox");
  if (!(0, import_node_fs.existsSync)(outboxDir)) return [];
  let files;
  try {
    files = (0, import_node_fs.readdirSync)(outboxDir).filter((f) => f.endsWith(".req.json")).sort();
  } catch {
    return [];
  }
  const pending = [];
  for (const file of files) {
    const eventId = file.slice(0, -".req.json".length);
    const resPath = (0, import_node_path.resolve)(inboxDir, `${eventId}.res.json`);
    const ackPath = (0, import_node_path.resolve)(inboxDir, `${eventId}.ack.json`);
    if ((0, import_node_fs.existsSync)(resPath) || (0, import_node_fs.existsSync)(ackPath)) continue;
    let eventType = "UNKNOWN_EVENT";
    try {
      const parsed = JSON.parse((0, import_node_fs.readFileSync)((0, import_node_path.resolve)(outboxDir, file), "utf8"));
      if (parsed.type) eventType = parsed.type;
    } catch {
    }
    pending.push({ eventId, type: eventType });
  }
  return pending;
}
function main() {
  const raw = readStdinSync();
  if (!raw.trim()) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }
  if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }
  if (input.continuationActive || (input.executionNum ?? 0) >= 2) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }
  const workspaces = Array.from(
    new Set([...input.workspacePaths ?? [], ...input.cwd ? [input.cwd] : []].filter(Boolean))
  );
  for (const ws of workspaces) {
    const lockPath = (0, import_node_path.resolve)(ws, ".triad", "active.lock");
    if (!(0, import_node_fs.existsSync)(lockPath)) continue;
    let lock = {};
    try {
      lock = JSON.parse((0, import_node_fs.readFileSync)(lockPath, "utf8"));
    } catch {
      continue;
    }
    if (lock.conversation_id && input.conversationId && lock.conversation_id !== input.conversationId) {
      continue;
    }
    const runDir = lock.run_dir || (lock.mission_id ? (0, import_node_path.resolve)(ws, ".triad", "runs", lock.mission_id) : "");
    if (!runDir || !(0, import_node_fs.existsSync)(runDir)) continue;
    const pending = scanPendingOutboxEvents(runDir);
    if (pending.length === 0) {
      continue;
    }
    const nonEscalation = pending.filter((e) => e.type !== "USER_ESCALATION");
    if (nonEscalation.length === 0) {
      process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
      return;
    }
    const summary = nonEscalation.map((e) => `${e.eventId} (${e.type})`).join(", ");
    const hasComplete = nonEscalation.some((e) => e.type === "MISSION_COMPLETE");
    const reason = hasComplete ? `Triad Swarm emitted MISSION_COMPLETE in ${runDir}/events/outbox/ [${summary}], while .triad/active.lock is still active. Call triad_get_report (with release_lock: true) and present the final walkthrough + Ratchet summary before finishing.` : `Triad Swarm has unprocessed callback event(s) waiting in ${runDir}/events/outbox/: [${summary}]. Fulfill each event and submit its response via triad_submit_event_result (then re-arm the outbox watcher) before ending your turn.`;
    process.stdout.write(JSON.stringify({ decision: "continue", reason }) + "\n");
    return;
  }
  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
}
main();
