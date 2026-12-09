import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

interface StopHookInput {
  conversationId?: string;
  workspacePaths?: string[];
  cwd?: string;
  executionNum?: number;
  terminationReason?: string;
  error?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
}

interface ActiveLockData {
  mission_id?: string;
  conversation_id?: string;
  run_dir?: string;
  status?: string;
}

interface OutboxEventSummary {
  eventId: string;
  type: string;
}

function readStdinSync(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function scanPendingOutboxEvents(runDir: string): OutboxEventSummary[] {
  const outboxDir = resolve(runDir, "events", "outbox");
  const inboxDir = resolve(runDir, "events", "inbox");
  if (!existsSync(outboxDir)) return [];

  let files: string[];
  try {
    files = readdirSync(outboxDir).filter((f) => f.endsWith(".req.json")).sort();
  } catch {
    return [];
  }

  const pending: OutboxEventSummary[] = [];
  for (const file of files) {
    const eventId = file.slice(0, -".req.json".length);
    const resPath = resolve(inboxDir, `${eventId}.res.json`);
    const ackPath = resolve(inboxDir, `${eventId}.ack.json`);
    if (existsSync(resPath) || existsSync(ackPath)) continue;

    let eventType = "UNKNOWN_EVENT";
    try {
      const parsed = JSON.parse(readFileSync(resolve(outboxDir, file), "utf8")) as { type?: string };
      if (parsed.type) eventType = parsed.type;
    } catch {
      // ignore malformed json during transient write
    }
    pending.push({ eventId, type: eventType });
  }
  return pending;
}

function main(): void {
  const raw = readStdinSync();
  if (!raw.trim()) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  let input: StopHookInput;
  try {
    input = JSON.parse(raw) as StopHookInput;
  } catch {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  // Only intercept normal turn completion; never fight cancellations, errors, or loop caps.
  if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  // Prevent infinite Stop-hook loops within a single user turn.
  if (input.continuationActive || (input.executionNum ?? 0) >= 2) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  const workspaces = Array.from(
    new Set([...(input.workspacePaths ?? []), ...(input.cwd ? [input.cwd] : [])].filter(Boolean))
  );

  for (const ws of workspaces) {
    const lockPath = resolve(ws, ".triad", "active.lock");
    if (!existsSync(lockPath)) continue;

    let lock: ActiveLockData = {};
    try {
      lock = JSON.parse(readFileSync(lockPath, "utf8")) as ActiveLockData;
    } catch {
      continue;
    }

    if (
      lock.conversation_id &&
      input.conversationId &&
      lock.conversation_id !== input.conversationId
    ) {
      continue;
    }

    const runDir =
      lock.run_dir ||
      (lock.mission_id ? resolve(ws, ".triad", "runs", lock.mission_id) : "");
    if (!runDir || !existsSync(runDir)) continue;

    const pending = scanPendingOutboxEvents(runDir);
    if (pending.length === 0) {
      continue;
    }

    // If the only pending event is USER_ESCALATION, allow stop so the user can reply!
    const nonEscalation = pending.filter((e) => e.type !== "USER_ESCALATION");
    if (nonEscalation.length === 0) {
      process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
      return;
    }

    const summary = nonEscalation.map((e) => `${e.eventId} (${e.type})`).join(", ");
    const hasComplete = nonEscalation.some((e) => e.type === "MISSION_COMPLETE");
    const reason = hasComplete
      ? `Triad Swarm emitted MISSION_COMPLETE in ${runDir}/events/outbox/ [${summary}], while .triad/active.lock is still active. Call triad_get_report (with release_lock: true) and present the final walkthrough + Ratchet summary before finishing.`
      : `Triad Swarm has unprocessed callback event(s) waiting in ${runDir}/events/outbox/: [${summary}]. Fulfill each event and submit its response via triad_submit_event_result (then re-arm the outbox watcher) before ending your turn.`;

    process.stdout.write(JSON.stringify({ decision: "continue", reason }) + "\n");
    return;
  }

  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
}

main();
