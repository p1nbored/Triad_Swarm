import { spawn } from "node:child_process";
import { appendFileSync, closeSync, openSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import {
  BoardStore,
  appendTranscript,
  mutateMembersDoc,
  readMembersDoc,
  readTranscript,
} from "./board_store";
import { buildCleanEnv, resolveModel, type EngineConfig } from "./config";
import { CodexAppServer } from "./codex_app_server";
import {
  atomicWriteFile,
  isPidAlive,
  killProcessTree,
  nowIso,
  readText,
  sleep,
  tail,
  truncate,
  withFileLock,
} from "./fsx";
import { isAppointmentBoundary, LEAD } from "./lead";
import { monitorDue, prepareTick } from "./monitor";
import { safeEvent, redact } from "./privacy";
import { cleanupRetired, inbox } from "./swarm_ops";
import type { BoardMessage, MemberRecord, Runtime } from "./types";
import { execWorkerTurn } from "./worker_proc";

export async function ensureDaemon(cfg: EngineConfig, swarmDir: string) {
  const doc = readMembersDoc(swarmDir);
  if (doc.status === "closed") throw new Error("Swarm is closed");
  if (isPidAlive(doc.daemon_pid)) return { ok: true, pid: doc.daemon_pid, started: false };
  const fd = openSync(join(swarmDir, "logs/daemon.log"), "a");
  let child;
  try {
    child = spawn(process.execPath, [cfg.cliBundle, "daemon", "--swarm-dir", swarmDir], {
      detached: true,
      env: buildCleanEnv(cfg),
      stdio: ["ignore", fd, fd],
    });
  } finally {
    closeSync(fd);
  }
  child.unref();
  let error: Error | undefined;
  child.on("error", (e) => {
    error = e;
  });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const pid = readMembersDoc(swarmDir).daemon_pid;
    if (isPidAlive(pid)) return { ok: true, pid, started: pid === child.pid };
    if (error || child.exitCode !== null) break;
    await sleep(25);
  }
  throw error ?? new Error("Daemon did not start. See logs/daemon.log");
}

function recentHistory(dir: string, name: string) {
  // The transcript remains available for inspection across appointments,
  // but fallback prompts must start with this appointment's own context.
  const events = readTranscript(dir, name, { sinceIndex: -16 });
  let start = events.length;
  while (start && !isAppointmentBoundary(events[start - 1].title)) start--;
  return tail(
    events
      .slice(start)
      .filter((e) => e.kind !== "thinking" && e.kind !== "prompt")
      .map((e) => e.kind + ": " + e.text)
      .join("\n"),
    6000,
  );
}

function promptFor(
  name: string,
  m: MemberRecord,
  cwd: string,
  messages: BoardMessage[],
  history: string,
  resume: boolean,
) {
  const delta = messages.map((msg) => `[#${msg.seq} #${msg.channel} @${msg.agent}] ${msg.text}`).join("\n");
  const notice = m.pending_run && m.pending_run !== "assignment" ? m.pending_run : "";
  if (resume) return [notice, delta].filter(Boolean).join("\n");
  return [
    `You are @${name} in a shared Triad swarm. Workspace (${m.workspace_mode}): ${cwd}`,
    `Assignment: ${m.brief} (board #${m.brief_seq})`,
    notice,
    history && "Recent transcript:\n" + history,
    "New board messages:",
    delta,
  ]
    .filter(Boolean)
    .join("\n");
}

interface Flight {
  runtime: Runtime;
  cancel: AbortController;
  done?: Promise<void>;
  parked?: boolean;
}

export async function runDaemon(cfg: EngineConfig, dir: string) {
  const lock = join(dir, "daemon.lock");
  const gate = lock + ".guard";
  const owned = withFileLock(gate, () => {
    if (isPidAlive(Number(readText(lock)))) return false;
    return mutateMembersDoc(dir, (d) => {
      if (d.status === "closed" || isPidAlive(d.daemon_pid)) return false;
      atomicWriteFile(lock, String(process.pid));
      d.daemon_pid = process.pid;
      if (d.codex_server_pid && isPidAlive(d.codex_server_pid)) killProcessTree(d.codex_server_pid);
      d.codex_server_pid = null;
      for (const m of Object.values(d.members)) {
        if (m.killed) {
          if (m.active_pid) killProcessTree(m.active_pid);
          m.active_pid = null;
          delete m.claimed_seq;
          continue;
        }
        if (m.provider !== "claude" && m.provider !== "codex") continue;
        if (m.active_pid) killProcessTree(m.active_pid);
        m.active_pid = null;
        if (m.claimed_seq !== undefined) {
          if (m.parked_turn) {
            m.last_read_seq = Math.max(m.last_read_seq, m.claimed_seq);
            m.delivered_seq = m.claimed_seq;
          } else m.pending_run ??= "Complete the interrupted assignment through #" + m.claimed_seq;
          delete m.claimed_seq;
          delete m.parked_turn;
        }
        if (m.status === "working") m.status = "stopped";
      }
      cleanupRetired(d, dir);
      return true;
    });
  });
  if (!owned) return;
  const log = (msg: string) => appendFileSync(join(dir, "logs/daemon.log"), nowIso() + " " + msg + "\n");
  const board = new BoardStore(dir);
  const codexServer = new CodexAppServer(cfg, {
    cwd: readMembersDoc(dir).workspace,
    onPidChange: (pid) =>
      mutateMembersDoc(dir, (d) => {
        if (d.status === "active" && d.daemon_pid === process.pid) d.codex_server_pid = pid;
      }),
  });
  const flights = new Map<string, Flight>();
  let stopping = false;
  let lastActivity = Date.now();
  let offset = 0;
  let lastHead = 0;
  const msgs: BoardMessage[] = [];
  const asleep = new Map<string, string>();
  let notify: (() => void) | undefined;
  const stop = () => {
    stopping = true;
    for (const f of flights.values()) f.cancel.abort();
    notify?.();
  };
  const quota = new RegExp(cfg.quota.pattern, "i");

  async function dispatch(name: string, f: Flight) {
    // Recheck the cursor, model and status together with the claim. Another CLI may have just read or switched the worker.
    const claim = mutateMembersDoc(dir, (d) => {
      const m = d.members[name];
      if (
        d.status === "closed" ||
        m.killed ||
        !["waiting", "stopped"].includes(m.status) ||
        m.provider !== f.runtime
      )
        return;
      const all = board.readAll();
      const { waking, unread } = inbox(name, m, all);
      const ticking = monitorDue(m);
      if (!waking.length && !m.pending_run && !ticking) return;
      if (m.role === "monitor" && !prepareTick(d, name, all)) {
        m.last_read_seq = all.at(-1)?.seq ?? 0;
        m.status = "waiting";
        delete m.pending_run;
        return;
      }
      if (m.role === "monitor" && !m.pending_run)
        m.pending_run = "[monitor] tick. Read new messages and the live status table.";
      const before = { ...m };
      const head = all.at(-1)?.seq ?? 0;
      delete m.quota_paused_at;
      delete m.retry_after_seq;
      delete m.pending_run;
      delete m.parked_turn;
      Object.assign(m, {
        status: "working",
        activity: "Reading board",
        active_pid: null,
        turns: (m.turns ?? 0) + 1,
        steps: m.steps + 1,
        error: null,
        claimed_seq: head,
        wait_since: null,
        updated_at: nowIso(),
      });
      return {
        before,
        head,
        turn: m.turns,
        unread,

        cwd: m.worktree_path || d.workspace,
      };
    });
    if (!claim) return;
    const { before, head, turn, unread, cwd } = claim;
    let step = before.steps + 1;
    const { signal } = f.cancel;
    const onActivity = (activity: string) =>
      mutateMembersDoc(dir, (d) => {
        const m = d.members[name];
        if (!m.killed && d.status === "active" && !m.parked_turn)
          Object.assign(m, { activity: truncate(redact(activity), 160), steps: step, updated_at: nowIso() });
      });
    function check() {
      signal.throwIfAborted();
      const d = readMembersDoc(dir);
      if (d.status === "closed" || d.members[name].killed) throw new Error("Worker stopped");
    }
    let error: string | null = null;
    let reportedError: string | undefined;
    let paused = false;
    let completed = false;
    let resume = (before.session_runtime ?? before.provider) === f.runtime ? before.session_id : null;
    let fork =
      before.pending_fork_session?.runtime === f.runtime ? before.pending_fork_session.session_id : null;
    try {
      const { spec } = resolveModel(
        cfg,
        before.model_alias || before.model,
        undefined,
        before.reasoning_effort,
      );

      for (;;) {
        check();
        const history = resume || (!before.steps && !before.forked_from) ? "" : recentHistory(dir, name);
        const prompt = promptFor(name, before, cwd, unread, history, !!resume);
        appendTranscript(dir, name, { kind: "prompt", text: "[private]", turn, step_index: step });
        const result = await execWorkerTurn(cfg, {
          agent: name,
          reportTo: before.added_by,
          appointmentId: name === LEAD && before.role === "lead" ? before.conversation_id : undefined,
          isParked: () => !!f.parked,
          spec,
          swarmDir: dir,
          cwd,
          prompt,
          resumeSessionId: resume,
          forkSessionId: fork,
          signal,
          codexServer,
          onActivity,
          onSpawn: (pid) =>
            mutateMembersDoc(dir, (d) => {
              if (d.members[name].killed || d.status !== "active") throw new Error("Worker stopped");
              d.members[name].active_pid = pid;
            }),
          onEvent: (ev) => {
            if (f.parked) return;
            const event = safeEvent({ ...ev, turn, step_index: ++step });
            appendTranscript(dir, name, event);
            if (ev.kind === "error") reportedError = ev.text;
            onActivity(event.title || event.text);
          },
        });
        mutateMembersDoc(dir, (d) => {
          d.members[name].active_pid = null;
          if (d.members[name].parked_turn) f.parked = true;
        });
        if (!f.parked) check();
        if (result.ok || f.parked) {
          completed = true;
          mutateMembersDoc(dir, (d) => {
            const m = d.members[name];
            if (!m.killed && m.provider === spec.runtime)
              Object.assign(m, {
                session_id: result.session_id || resume || null,
                session_runtime: spec.runtime,
                pending_fork_session: null,
              });
          });
          appendTranscript(dir, name, {
            kind: "system",
            text: f.parked ? "Parked by swarm_wait" : "Turn completed",
            turn,
            step_index: ++step,
          });
          break;
        }
        const detail = result.error || "Worker failed";
        if (quota.test(detail)) {
          // Keep the assignment pending, without a timer or an account-wide retry gate.
          paused = true;
          error = truncate(detail, 2000);
          if (reportedError !== detail) appendTranscript(dir, name, { kind: "error", text: error, turn });
          break;
        }
        if (
          (resume || fork) &&
          /(?:session|thread|conversation|rollout).{0,80}(?:unavailable|not found|missing|does not exist|invalid)|(?:unknown|invalid|no|cannot find|could not find) (?:saved )?(?:session|thread|conversation|rollout)/i.test(
            detail,
          )
        ) {
          appendTranscript(dir, name, {
            kind: "system",
            text: "Session unavailable; starting a fresh turn. " + detail,
            turn,
          });
          resume = fork = null;
          mutateMembersDoc(dir, (d) =>
            Object.assign(d.members[name], {
              session_id: null,
              session_runtime: null,
              pending_fork_session: null,
            }),
          );
        } else throw new Error(detail);
      }
    } catch (err) {
      const d = readMembersDoc(dir);
      if (!signal.aborted && d.status === "active" && !d.members[name].killed) {
        error = truncate(String(err), 2000);
        if (!(err instanceof Error && reportedError === err.message))
          appendTranscript(dir, name, { kind: "error", text: error, turn });
      }
    } finally {
      mutateMembersDoc(dir, (d) => {
        const m = d.members[name];
        m.active_pid = null;
        delete m.claimed_seq;
        if (m.killed) {
          cleanupRetired(d, dir);
          return;
        }
        if (d.status !== "active") return;
        const wasParked = f.parked || m.parked_turn;
        delete m.parked_turn;
        if (!wasParked && !completed) {
          m.last_read_seq = before.last_read_seq;
          m.read_seqs = before.read_seqs;
          if (paused) m.quota_paused_at = board.headSeq();
          else if (signal.aborted) {
            m.pending_run ??= before.pending_run ?? "Complete the interrupted assignment.";
          } else {
            // Use the claim boundary so a newer mention during the failed
            // attempt can immediately wake the worker, even after restart.
            m.retry_after_seq = head;
          }
        } else {
          m.delivered_seq = head;
          m.last_read_seq = Math.max(m.last_read_seq, head);
          m.read_seqs = m.read_seqs?.filter((seq) => seq > m.last_read_seq);
          const fresh = inbox(name, m, board.readAll()).waking[0];
          if (fresh) m.last_park_blocked_seq = fresh.seq;
        }
        m.wait_since_seq = wasParked ? m.wait_since_seq : m.last_read_seq;
        Object.assign(m, {
          steps: step,
          status: "waiting",
          wait_since: nowIso(),
          error: error && redact(error),
          activity: paused ? "Quota reached. Waiting for a post or model change" : "Waiting on board",
          updated_at: nowIso(),
        });
      });
    }
  }

  // Serialize the idle decision with writers. A post committed before release keeps this
  // daemon alive; one committed afterwards sees a vacant daemon slot in ensureDaemon.
  let released = false;
  function release(idleHead?: number) {
    return withFileLock(gate, () => {
      const ready = mutateMembersDoc(dir, (d) => {
        if (
          d.daemon_pid !== process.pid ||
          (idleHead !== undefined &&
            (board.headSeq() !== idleHead ||
              Object.values(d.members).some((m) => !m.killed && m.pending_run)))
        )
          return false;
        d.daemon_pid = null;
        d.codex_server_pid = null;
        for (const m of Object.values(d.members)) {
          if (
            d.status !== "closed" &&
            (m.provider === "claude" || m.provider === "codex") &&
            !m.killed &&
            m.status === "waiting"
          )
            Object.assign(m, { status: "stopped", updated_at: nowIso() });
        }
        return true;
      });
      if (ready) {
        rmSync(lock, { force: true });
        released = true;
      }
      return ready;
    });
  }

  let watcher: ReturnType<typeof watch> | undefined;
  try {
    watcher = watch(dir, (_, file) => {
      if (file === "members.json" || file === "board.jsonl") notify?.();
    });
    watcher.on("error", (e) => log(String(e)));
  } catch (e) {
    log(String(e));
  } // Polling also covers unavailable filesystem notifications.
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    log("Daemon started");
    while (!stopping) {
      const d = readMembersDoc(dir);
      if (d.status === "closed") break;
      const delta = board.readFrom(offset, lastHead);
      for (const msg of delta.messages) msgs.push(msg);
      offset = delta.nextOffset;
      const head = delta.lastSeq;
      if (lastHead !== head || flights.size) lastActivity = Date.now();
      lastHead = head;
      const workers = Object.entries(d.members).filter(
        ([, m]) => m.provider === "claude" || m.provider === "codex",
      );
      for (const [name, f] of flights) {
        const m = d.members[name];
        if (m.parked_turn) f.parked = true;
        if (m.killed || m.parked_turn) f.cancel.abort();
      }
      for (const [name, m] of workers) {
        if (flights.size >= cfg.concurrency.max_total) break;
        const runtime = m.provider as Runtime;
        if (m.killed || flights.has(name) || !["waiting", "stopped"].includes(m.status)) continue;
        if (
          [...flights.values()].filter((f) => f.runtime === runtime).length >=
          cfg.concurrency.per_runtime[runtime]
        )
          continue;
        const due = monitorDue(m);
        const cursor = [
          m.pending_run,
          due,
          m.provider,
          head,
          m.last_read_seq,
          m.read_seqs,
          m.wake_mode,
          m.channels,
          m.quota_paused_at,
          m.retry_after_seq,
        ].join("|");
        if (asleep.get(name) === cursor) continue;
        if (!m.pending_run && !due && !inbox(name, m, msgs).waking.length) {
          asleep.set(name, cursor);
          continue;
        }
        asleep.delete(name);
        const f: Flight = { runtime, cancel: new AbortController() };
        flights.set(name, f);
        f.done = dispatch(name, f)
          .catch((err) => log(String(err)))
          .finally(() => {
            flights.delete(name);
            lastActivity = Date.now();
            notify?.();
          });
      }
      if (
        !flights.size &&
        !workers.some(
          ([, m]) => !m.killed && m.monitor && !m.monitor.dormant && m.quota_paused_at === undefined,
        ) &&
        Date.now() - lastActivity >= cfg.timeouts.daemon_idle_exit_ms
      ) {
        // Keep ownership until the server exits. If a post arrived meanwhile,
        // release rechecks the head and the next turn can start a new server.
        await codexServer.close();
        if (release(head)) break;
      }
      await new Promise<void>((done) => {
        const timer = setTimeout(done, 250);
        notify = () => {
          clearTimeout(timer);
          done();
        };
      });
      notify = undefined;
    }
  } finally {
    stop();
    watcher?.close();
    await Promise.all([...flights.values()].map((f) => f.done));
    await codexServer.close();
    if (!released) release();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    log("Daemon stopped");
  }
}
