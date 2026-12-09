#!/usr/bin/env node
/**
 * Zero-Polling Outbox Event Watcher for Triad Swarm (Standard Sandbox Compatible).
 *
 * Watches <run_dir>/events/outbox/ via fs.watch + lightweight local stat check (0 LLM tokens,
 * 0 network). Immediately prints unanswered *.req.json envelopes as JSON and exits 0 so
 * Antigravity's Reactive Wakeup resumes top-level Gemini only when real work arrives.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, watch } from "node:fs";
import { resolve } from "node:path";

function parseArgs(argv) {
  let runDir = "";
  let timeoutSec = 540;
  let pid = 0;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--run-dir" && argv[i + 1]) {
      runDir = resolve(argv[i + 1]);
      i += 1;
    } else if (a.startsWith("--run-dir=")) {
      runDir = resolve(a.slice("--run-dir=".length));
    } else if (a === "--timeout-sec" && argv[i + 1]) {
      timeoutSec = Math.max(5, Number(argv[i + 1]) || 540);
      i += 1;
    } else if (a.startsWith("--timeout-sec=")) {
      timeoutSec = Math.max(5, Number(a.slice("--timeout-sec=".length)) || 540);
    } else if (a === "--pid" && argv[i + 1]) {
      pid = Number(argv[i + 1]) || 0;
      i += 1;
    } else if (a.startsWith("--pid=")) {
      pid = Number(a.slice("--pid=".length)) || 0;
    }
  }
  return { runDir, timeoutSec, pid };
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function readPendingOutbox(outboxDir, inboxDir) {
  if (!existsSync(outboxDir)) return [];
  let files = [];
  try {
    files = readdirSync(outboxDir)
      .filter((f) => f.endsWith(".req.json"))
      .sort();
  } catch {
    return [];
  }

  const pending = [];
  for (const file of files) {
    const eventId = file.slice(0, -".req.json".length);
    const resPath = resolve(inboxDir, `${eventId}.res.json`);
    const ackPath = resolve(inboxDir, `${eventId}.ack.json`);
    if (existsSync(resPath) || existsSync(ackPath)) continue;

    const fullPath = resolve(outboxDir, file);
    try {
      const raw = readFileSync(fullPath, "utf8").trim();
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      pending.push({
        event_id: eventId,
        type: parsed.type || "UNKNOWN_EVENT",
        ts: parsed.ts || parsed.created_at || new Date().toISOString(),
        file: fullPath,
        payload: parsed.payload ?? parsed,
      });
    } catch {
      // Transient partial write before atomic rename completes; next tick will pick it up
    }
  }
  return pending;
}

function readControlTerminalState(runDir) {
  const ctrlPath = resolve(runDir, "control.json");
  if (!existsSync(ctrlPath)) return null;
  try {
    const ctrl = JSON.parse(readFileSync(ctrlPath, "utf8"));
    if (ctrl.status === "aborted" || ctrl.status === "completed") {
      return ctrl.status;
    }
  } catch {
    // ignore
  }
  return null;
}

async function main() {
  const { runDir, timeoutSec, pid } = parseArgs(process.argv.slice(2));
  if (!runDir) {
    process.stderr.write("Usage: watch_outbox.mjs --run-dir <path> [--timeout-sec 540] [--pid <pid>]\n");
    process.exit(2);
  }

  const outboxDir = resolve(runDir, "events", "outbox");
  const inboxDir = resolve(runDir, "events", "inbox");
  mkdirSync(outboxDir, { recursive: true });
  mkdirSync(inboxDir, { recursive: true });

  let finished = false;
  let watcher = null;
  let pollInterval = null;
  let timeoutHandle = null;
  let deadPidTicks = 0;

  const cleanupAndExit = (payload, code = 0) => {
    if (finished) return;
    finished = true;
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
    }
    if (pollInterval) clearInterval(pollInterval);
    if (timeoutHandle) clearTimeout(timeoutHandle);
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    process.exit(code);
  };

  const checkNow = () => {
    if (finished) return;
    const pending = readPendingOutbox(outboxDir, inboxDir);
    if (pending.length > 0) {
      cleanupAndExit({
        status: "events_ready",
        run_dir: runDir,
        count: pending.length,
        pending_events: pending,
      });
      return;
    }

    const terminal = readControlTerminalState(runDir);
    if (terminal) {
      cleanupAndExit({
        status: `mission_${terminal}`,
        run_dir: runDir,
        count: 0,
        pending_events: [],
      });
      return;
    }

    if (pid > 0 && !isPidAlive(pid)) {
      deadPidTicks += 1;
      if (deadPidTicks >= 3) {
        cleanupAndExit({
          status: "engine_process_exited",
          run_dir: runDir,
          pid,
          count: 0,
          pending_events: [],
        });
      }
    } else {
      deadPidTicks = 0;
    }
  };

  // Immediate check before sleeping
  checkNow();
  if (finished) return;

  try {
    watcher = watch(outboxDir, () => {
      setTimeout(checkNow, 50);
    });
  } catch {
    // Fallback to lightweight local stat interval below
  }

  pollInterval = setInterval(checkNow, 1200);
  timeoutHandle = setTimeout(() => {
    cleanupAndExit({
      status: "watch_window_elapsed",
      run_dir: runDir,
      note: "No outbox events arrived within watch window; re-arm watcher if mission is still active.",
      count: 0,
      pending_events: [],
    });
  }, timeoutSec * 1000);
}

main();
