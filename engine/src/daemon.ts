import { spawn } from "node:child_process";
import { appendFileSync, closeSync, openSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import {
  BoardStore,
  QuotaWatchdog,
  appendTranscript,
  clearAttention,
  mutateMembersDoc,
  raiseAttention,
  readMembersDoc,
  readTranscript,
} from "./board_store";
import { resolveModel, type EngineConfig } from "./config";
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
import { boardPost, inbox } from "./swarm_ops";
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

function promptFor(
  name: string,
  m: MemberRecord,
  cwd: string,
  messages: BoardMessage[],
  history: string,
  resume: boolean,
) {
  const delta = messages.map((msg) => `[#${msg.seq} #${msg.channel} @${msg.agent}] ${msg.text}`).join("\n");
  if (resume) return delta;
  return [
    `You are @${name} in a native swarm. Workspace (${m.workspace_mode}): ${cwd}`,
    `Assignment: ${m.brief}`,
    history && "Recent transcript:\n" + history,
    "Use board_post to share results, board_read for context, board_wait to park, and swarm to manage helpers. Address peers or @coordinator with @mentions. Finish your turn when done to wait at zero tokens.",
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
      for (const m of Object.values(d.members)) {
        if (m.killed || (m.provider !== "claude" && m.provider !== "codex")) continue;
        if (m.active_pid) killProcessTree(m.active_pid);
        m.active_pid = null;
        if (m.status === "working") m.status = "stopped";
      }
      return true;
    });
  });
  if (!owned) return;
  const log = (msg: string) => appendFileSync(join(dir, "logs/daemon.log"), nowIso() + " " + msg + "\n");
  const board = new BoardStore(dir);
  const flights = new Map<string, Flight>();
  let stopping = false;
  let lastActivity = Date.now();
  let offset = 0;
  let lastHead = 0;
  const msgs: BoardMessage[] = [];
  const asleep = new Map<string, string>();
  let lastStallHead = -1;
  let notify: (() => void) | undefined;
  const stop = () => {
    stopping = true;
    for (const f of flights.values()) f.cancel.abort();
    notify?.();
  };
  const watchdog = new QuotaWatchdog({
    pattern: new RegExp(cfg.quota.pattern, "i"),
    backoffMs: cfg.quota.backoff_ms,
    maxRetries: cfg.quota.max_retries,
    onPause: (h) =>
      raiseAttention(dir, {
        id: "quota-" + h.agent,
        kind: "429",
        title: "Rate limited",
        detail: h.detail,
        agent: h.agent,
        resume_at: h.resumeAt.toISOString(),
      }),
  });

  async function dispatch(name: string, f: Flight) {
    // Recheck the cursor, model and status together with the claim. Another CLI may have just read or switched the worker.
    const claim = mutateMembersDoc(dir, (d) => {
      const m = d.members[name];
      if (d.status === "closed" || m.killed || !["waiting", "stopped"].includes(m.status) || m.provider !== f.runtime)
        return;
      const all = board.readAll();
      const { waking, unread } = inbox(name, m, all);
      if (!waking.length) return;
      const before = { ...m };
      const head = all.at(-1)!.seq;
      Object.assign(m, {
        status: "working",
        activity: "Reading board",
        steps: m.steps + 1,
        error: null,
        last_read_seq: head,
        wait_since: null,
        updated_at: nowIso(),
      });
      return {
        before,
        head,
        turn: m.steps,
        unread,
        channel: waking.at(-1)!.channel,
        cwd: m.worktree_path || d.workspace,
      };
    });
    if (!claim) return;
    const { before, head, turn, unread, channel, cwd } = claim;
    const { signal } = f.cancel;
    function check() {
      signal.throwIfAborted();
      const d = readMembersDoc(dir);
      if (d.status === "closed" || d.members[name].killed) throw new Error("Worker stopped");
    }
    let error: string | null = null;
    let resume = (before.session_runtime ?? before.provider) === f.runtime ? before.session_id : null;
    let fork = before.pending_fork_session?.runtime === f.runtime ? before.pending_fork_session.session_id : null;
    try {
      const { spec } = resolveModel(cfg, before.model_alias || before.model);
      let attempt = 0;
      for (;;) {
        await watchdog.waitUntilClear(f.runtime, check);
        const history =
          resume || (!before.steps && !before.forked_from)
            ? ""
            : tail(
                readTranscript(dir, name, { sinceIndex: -16 })
                  .filter((e) => e.kind !== "prompt")
                  .map((e) => e.kind + ": " + e.text)
                  .join("\n"),
                6000,
              );
        const prompt = promptFor(name, before, cwd, unread, history, !!resume);
        appendTranscript(dir, name, { kind: "prompt", text: prompt, turn });
        const result = await execWorkerTurn(cfg, {
          agent: name,
          spec,
          swarmDir: dir,
          cwd,
          prompt,
          resumeSessionId: resume,
          forkSessionId: fork,
          signal,
          onSpawn: (pid) =>
            mutateMembersDoc(dir, (d) => {
              if (d.members[name].killed || d.status !== "active") throw new Error("Worker stopped");
              d.members[name].active_pid = pid;
            }),
          onEvent: (ev) => {
            appendTranscript(dir, name, { ...ev, turn });
            mutateMembersDoc(dir, (d) => {
              const m = d.members[name];
              if (!m.killed && d.status === "active")
                Object.assign(m, { activity: truncate(ev.title || ev.text, 160), updated_at: nowIso() });
            });
          },
        });
        mutateMembersDoc(dir, (d) => {
          d.members[name].active_pid = null;
        });
        check();
        if (result.ok) {
          mutateMembersDoc(dir, (d) => {
            const m = d.members[name];
            if (!m.killed && m.provider === spec.runtime)
              Object.assign(m, {
                session_id: result.session_id || resume || null,
                session_runtime: spec.runtime,
                pending_fork_session: null,
              });
          });
          const posted = board.readAll().some((msg) => msg.seq > head && msg.agent === name && msg.kind === "post");
          if (result.text && !posted) boardPost({ swarmDir: dir, agent: name, text: result.text, channel });
          clearAttention(dir, "error-" + name);
          break;
        }
        const detail = result.error || "Worker failed";
        if (watchdog.matches(detail)) {
          const hit = watchdog.trip(f.runtime, name, detail, attempt++);
          if (!hit) throw new Error(detail);
          try {
            await watchdog.pauseFor(hit, check);
          } finally {
            clearAttention(dir, "quota-" + name);
          }
        } else if (resume || fork) {
          appendTranscript(dir, name, {
            kind: "system",
            text: "Session unavailable; starting a fresh turn. " + detail,
            turn,
          });
          resume = fork = null;
          mutateMembersDoc(dir, (d) =>
            Object.assign(d.members[name], { session_id: null, session_runtime: null, pending_fork_session: null }),
          );
        } else throw new Error(detail);
      }
    } catch (err) {
      const d = readMembersDoc(dir);
      if (!signal.aborted && d.status === "active" && !d.members[name].killed) {
        error = truncate(String(err), 2000);
        appendTranscript(dir, name, { kind: "error", text: error, turn });
        raiseAttention(dir, {
          id: "error-" + name,
          kind: "error",
          title: `@${name} failed`,
          detail: error,
          agent: name,
        });
        boardPost({
          swarmDir: dir,
          agent: name,
          text: `@${before.added_by || "coordinator"} Worker ${name} failed: ${truncate(error, 240)}`,
        });
      }
    } finally {
      mutateMembersDoc(dir, (d) => {
        const m = d.members[name];
        if (d.status === "active" && !m.killed) {
          if (signal.aborted && m.last_read_seq === head) m.last_read_seq = before.last_read_seq;
          Object.assign(m, {
            status: "waiting",
            wait_since: nowIso(),
            active_pid: null,
            error,
            activity: "Waiting on board",
            updated_at: nowIso(),
          });
        }
      });
    }
  }

  // Serialize the idle decision with writers. A post committed before release keeps this
  // daemon alive; one committed afterwards sees a vacant daemon slot in ensureDaemon.
  let released = false;
  function release(idleHead?: number) {
    return withFileLock(gate, () => {
      const ready = mutateMembersDoc(dir, (d) => {
        if (d.daemon_pid !== process.pid || (idleHead !== undefined && board.headSeq() !== idleHead)) return false;
        d.daemon_pid = null;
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

  const watcher = watch(dir, (_, file) => {
    if (file === "members.json" || file === "board.jsonl") notify?.();
  });
  watcher.on("error", (e) => log(String(e))); // Polling also covers lost filesystem notifications.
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
      const workers = Object.entries(d.members).filter(([, m]) => m.provider === "claude" || m.provider === "codex");
      for (const [name, f] of flights) if (d.members[name].killed) f.cancel.abort();
      const stalled = workers.find(([, m]) => {
        if (m.killed || watchdog.resumeTime(m.provider) > Date.now()) return false;
        if (m.status === "working") return Date.now() - Date.parse(m.updated_at) >= cfg.timeouts.idle_stall_ms;
        const nudge = m.last_nudged_seq ?? 0;
        return (
          !flights.size &&
          m.status === "waiting" &&
          nudge > m.last_read_seq &&
          Date.now() - Date.parse(msgs.find((msg) => msg.seq === nudge)?.ts ?? m.updated_at) >=
            cfg.timeouts.idle_stall_ms
        );
      });
      if (stalled && head !== lastStallHead) {
        const [name, m] = stalled;
        mutateMembersDoc(dir, (doc) => {
          doc.members.monitor ??= {
            role: "monitor",
            model: "swarm-monitor",
            provider: "system",
            status: "waiting",
            activity: "Monitoring board",
            steps: 0,
            last_read_seq: head,
            updated_at: nowIso(),
          };
        });
        const text = `[stall] @${m.added_by || "coordinator"} check ${name}: ${m.activity}`;
        const notice = boardPost({ swarmDir: dir, agent: "monitor", text });
        lastStallHead = notice.message.seq;
        raiseAttention(dir, {
          id: "stall-" + name,
          title: "Worker stalled",
          kind: "stuck",
          agent: name,
          detail: text,
          seq: lastStallHead,
        });
      }
      for (const [name, m] of workers) {
        if (flights.size >= cfg.concurrency.max_total) break;
        const runtime = m.provider as Runtime;
        if (
          m.killed ||
          flights.has(name) ||
          !["waiting", "stopped"].includes(m.status) ||
          watchdog.resumeTime(runtime) > Date.now()
        )
          continue;
        if ([...flights.values()].filter((f) => f.runtime === runtime).length >= cfg.concurrency.per_runtime[runtime])
          continue;
        const cursor = [head, m.last_read_seq, m.wake_mode, m.channels].join("|");
        if (asleep.get(name) === cursor) continue;
        if (!inbox(name, m, msgs).waking.length) {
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
      if (!flights.size && Date.now() - lastActivity >= cfg.timeouts.daemon_idle_exit_ms && release(head)) break;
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
    watcher.close();
    await Promise.all([...flights.values()].map((f) => f.done));
    if (!released) release();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    log("Daemon stopped");
  }
}
