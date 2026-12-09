import { existsSync } from "node:fs";
import type { PromptSection } from "./beads_state";
import { buildChannelRegistry, computeMemberBoardView, messageWakesMember } from "./channels";
import { MissionAborted } from "./control";
import { nowIso, sleep, truncate } from "./fsx";
import { Mission, roleTag } from "./mission";
import {
  appendMemberHistory,
  inferAliasFromBoardModel,
  readMemberHistory,
  swarmPost,
} from "./swarm_ops";
import type { BoardMessage, MemberRecord, ModelAlias } from "./types";

/**
 * Reactive Swarm Dispatcher & Stall Monitor (`@monitor`).
 *
 * Watches `board.jsonl` + `members.json` so that:
 *  1. Any `waiting` Claude or Codex member woken by `@name`, shard `@prefix`,
 *     `@#channel`, `@all`, or `wake_mode: "anything"` is booted in parallel
 *     with its persistent conversation bead (`beads/members/<agent>.json`),
 *     unread board messages, and live `triad_board` MCP tools.
 *  2. While Worker A blocks inside `swarm_wait` waiting on `@WorkerB`, Worker B
 *     wakes concurrently, posts its answer on `board.jsonl`, and unblocks
 *     Worker A in real time.
 *  3. Peer mentions of `@gemini-liaison` emit a `PEER_BOARD_MENTION` outbox
 *     event so the Antigravity host model wakes via `watch_outbox.mjs`.
 *  4. If all members are `waiting` with unanswered nudges beyond the stall
 *     threshold, `@monitor` posts a `[stall]` nudge to unstick the blocker.
 */

const NON_CLI_MEMBERS = new Set(["system", "user", "monitor"]);
const EVENT_NOTICE_RE = /\(event `[A-Za-z0-9._-]+`/;

export class ReactiveSwarm {
  private readonly inFlight = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private lastBoardSeq = 0;
  private lastActivityAt = Date.now();
  private lastStallNudgeSeq = -1;

  constructor(private readonly mission: Mission) {
    this.lastBoardSeq = mission.board.headSeq();
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        if (!(err instanceof MissionAborted)) {
          this.mission.log(`ReactiveSwarm tick error: ${(err as Error).message}`);
        }
      });
    }, 250);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  hasInFlight(): boolean {
    return this.inFlight.size > 0;
  }

  /**
   * Scans the board once and dispatches any newly woken `waiting` members.
   * Returns the number of newly launched or in-flight reactive member turns.
   */
  async tick(): Promise<number> {
    if (this.stopped) return 0;
    const ctrl = this.mission.control.read().status;
    if (ctrl === "paused" || ctrl === "aborted") return this.inFlight.size;

    this.mission.members.reload();
    const msgs = this.mission.board.readAll();
    const headSeq = msgs.length > 0 ? msgs[msgs.length - 1].seq : 0;
    if (headSeq > this.lastBoardSeq) {
      this.lastBoardSeq = headSeq;
      this.lastActivityAt = Date.now();
    }
    if (msgs.length === 0) return this.inFlight.size;

    const registry = buildChannelRegistry(msgs);
    const snap = this.mission.members.snapshot();
    const maxParallel = Math.max(1, this.mission.cfg.models.concurrency.max_parallel_slices);

    for (const [name, rec] of Object.entries(snap.members)) {
      if (this.stopped) break;
      if (NON_CLI_MEMBERS.has(name)) continue;
      if (this.inFlight.has(name)) continue;
      if (rec.killed || (rec.status !== "waiting" && rec.status !== "done" && rec.status !== "stopped")) continue;

      const lastRead = rec.last_read_seq ?? 0;
      const wakingMsgs = msgs.filter((m) => m.seq > lastRead && messageWakesMember(name, rec, m, registry));
      if (wakingMsgs.length === 0) continue;

      // Host Liaison: wake Antigravity via outbox event rather than spawning a CLI
      if (name === "gemini-liaison" || rec.provider === "antigravity") {
        const peerMentions = wakingMsgs.filter((m) => !EVENT_NOTICE_RE.test(m.text));
        this.mission.members.upsert(name, { last_read_seq: headSeq });
        this.mission.cursors.markRead(name, headSeq);
        if (peerMentions.length > 0) {
          const alreadyPending = this.mission.mailbox.list().some((e) => !e.answered && e.type === "PEER_BOARD_MENTION");
          if (!alreadyPending) {
            this.mission.mailbox.emit(
              "PEER_BOARD_MENTION",
              {
                agent: name,
                head_seq: headSeq,
                messages: peerMentions.map((m) => ({
                  seq: m.seq,
                  ts: m.ts,
                  agent: m.agent,
                  channel: m.channel,
                  text: m.text,
                })),
                instructions:
                  "A swarm peer mentioned @gemini-liaison on the board. Reply on the board via `triad_board_post` (and/or submit an acknowledgment via `triad_submit_event_result`).",
              },
              false
            );
          }
        }
        continue;
      }

      // Coordinator (`fable-master`): while the Ralph Loop is running steps, user
      // steering notes are already ingested by `mission.ingestBoard()`. Only wake
      // `fable-master` reactively when a peer worker explicitly asks it a question,
      // or when the mission is parked awaiting interactive board messages.
      if (name === "fable-master") {
        const step = this.mission.state.next_decision_required;
        const parked = step === "await_user_decision" || step === "done";
        const fromPeer = wakingMsgs.some((m) => m.agent !== "user" && m.agent !== "system");
        if (!parked && !fromPeer) continue;
      }

      if (this.inFlight.size >= maxParallel) break;

      this.inFlight.add(name);
      void this.runMemberTurn(name, rec, wakingMsgs, headSeq).finally(() => {
        this.inFlight.delete(name);
      });
    }

    // Stall Monitor (`@monitor`) check
    this.checkStall(snap.members, msgs, headSeq);

    return this.inFlight.size;
  }

  /**
   * Drains all pending reactive `@mention` chains until no reactive turns are
   * in flight and no `waiting` CLI member has unprocessed waking messages.
   */
  async drainUntilSettled(maxRounds = 12): Promise<void> {
    for (let round = 0; round < maxRounds; round += 1) {
      if (this.stopped) return;
      const active = await this.tick();
      if (active === 0) {
        // Double-check after a short settle window in case a worker posted right as it exited
        await sleep(120);
        const recheck = await this.tick();
        if (recheck === 0) return;
      }
      while (this.inFlight.size > 0 && !this.stopped) {
        await sleep(150);
      }
    }
  }

  private async runMemberTurn(
    agent: string,
    rec: MemberRecord,
    wakingMsgs: BoardMessage[],
    seenHeadSeq: number
  ): Promise<void> {
    const { mission } = this;
    const alias: ModelAlias =
      inferAliasFromBoardModel(mission.cfg, rec.model) ?? mission.cfg.models.routing.squads.medium.worker;

    // Resolve working directory: dedicated worktree if valid, else `_scout` synced to integration, else workspace
    let cwd = mission.workspace;
    if (rec.worktree_path && existsSync(rec.worktree_path)) {
      cwd = rec.worktree_path;
    } else {
      try {
        cwd = mission.git.syncToIntegration("_scout").path;
      } catch {
        cwd = mission.workspace;
      }
    }

    const history = readMemberHistory(mission.runDir, agent);
    const view = computeMemberBoardView(agent, rec, mission.board.readAll());
    const unreadToDeliver = view.unread.length > 0 ? view.unread : wakingMsgs;

    // Advance read cursor immediately upon delivery into this turn
    mission.members.upsert(agent, {
      status: "working",
      wait_since: null,
      last_read_seq: Math.max(rec.last_read_seq ?? 0, seenHeadSeq),
      activity: `Responding to @${wakingMsgs[wakingMsgs.length - 1].agent}`,
    });
    mission.cursors.markRead(agent, seenHeadSeq);
    mission.flush();

    const beforeTurnHead = mission.board.headSeq();
    appendMemberHistory(mission.runDir, agent, {
      kind: "read",
      seq: seenHeadSeq,
      text: unreadToDeliver.map((m) => `#${m.seq} [#${m.channel}] @${m.agent}: ${m.text}`).join("\n"),
    });

    const sections: PromptSection[] = [
      { body: roleTag("peer_member", { mission: mission.missionId, slice: agent }) },
      {
        body: `You are **@${agent}** (role: \`${rec.role}\`) participating on the live Triad Swarm shared message board.
- Coordinate directly with peers using your \`swarm_post\`, \`swarm_read\`, \`swarm_wait\`, and \`swarm\` MCP tools.
- Address whoever needs your answer with \`@<member>\` (or \`@#<channel>\`) via \`swarm_post\`.
- If you write code in your assigned workspace (\`${cwd}\`), verify it cleanly and do not run destructive git commands.
- Keep board replies concise, factual, and actionable. When your turn's work is done, finish cleanly (you will sleep at 0 tokens in \`waiting\` until mentioned again).`,
      },
    ];

    if (rec.brief) {
      sections.push({
        title: `Your assignment brief${rec.added_by ? ` (from @${rec.added_by})` : ""}`,
        priority: 1,
        body: rec.brief,
      });
    }

    if (history.entries.length > 0) {
      const prior = history.entries
        .slice(-10)
        .map((e) => `- [${e.kind}${e.seq ? ` #${e.seq}` : ""}] ${truncate(e.text.replace(/\s+/g, " ").trim(), 320)}`)
        .join("\n");
      sections.push({
        title: "Your recent memory bead",
        priority: 2,
        body: prior,
      });
    }

    sections.push({
      title: `New board messages waking @${agent} (${unreadToDeliver.length})`,
      priority: 1,
      body: unreadToDeliver
        .slice(-16)
        .map((m) => `- #${m.seq} [#${m.channel || "main"}] @${m.agent}: ${m.text}`)
        .join("\n"),
    });

    sections.push(...mission.briefSections());

    let outcome;
    try {
      const fitted = mission.budget.fit(alias, sections);
      const mcp = mission.workerMcpOptions(agent);
      outcome = await mission.runner.run({
        ...mcp,
        agent,
        model: alias,
        cwd,
        prompt: fitted.prompt,
        access: "write",
        timeoutMs: mission.cfg.models.timeouts.worker_ms,
      });
    } catch (err) {
      if (err instanceof MissionAborted) throw err;
      mission.log(`Reactive turn for @${agent} failed: ${(err as Error).message}`);
      mission.members.upsert(agent, {
        status: "waiting",
        wait_since: nowIso(),
        activity: `Turn error: ${truncate((err as Error).message, 100)}`,
      });
      mission.flush();
      return;
    }

    // Check if the member already posted to the board via `swarm_post` during its turn
    const afterMsgs = mission.board.readAll();
    const postedViaMcp = afterMsgs.some((m) => m.seq > beforeTurnHead && m.agent === agent && m.kind !== "control");

    if (outcome.ok && !postedViaMcp && outcome.text.trim()) {
      const sender = wakingMsgs[wakingMsgs.length - 1];
      const replyChannel = sender?.channel || "main";
      const replyText = outcome.text.trim();
      swarmPost({
        runDir: mission.runDir,
        agent,
        channel: replyChannel,
        text: truncate(replyText, 2400),
      });
    }

    if (outcome.text.trim()) {
      appendMemberHistory(mission.runDir, agent, {
        kind: "reply",
        seq: mission.board.headSeq(),
        text: outcome.text.trim(),
      });
    }

    // Commit work if this worker owns an isolated `share` or `branch` worktree
    if ((rec.workspace_mode === "share" || rec.workspace_mode === "branch") && rec.worktree_path && existsSync(rec.worktree_path)) {
      try {
        mission.git.commitAll(rec.worktree_path, `triad(${agent}): swarm worker update`);
      } catch {
        // best-effort commit in worker's isolated branch
      }
    }

    // Reload disk state in case the worker killed itself or changed wake_mode via MCP
    mission.members.reload();
    const latest = mission.members.get(agent);
    if (latest && !latest.killed && latest.status !== "killed") {
      mission.members.upsert(agent, {
        status: "waiting",
        wait_since: nowIso(),
        last_read_seq: Math.max(latest.last_read_seq, mission.board.headSeq()),
        activity: outcome.ok ? "Waiting on board" : `Failed: ${truncate(outcome.error ?? "error", 90)}`,
      });
    }
    mission.flush();
  }

  private checkStall(members: Record<string, MemberRecord>, msgs: BoardMessage[], headSeq: number): void {
    const stallMs = this.mission.cfg.models.timeouts.idle_stall_ms;
    if (!stallMs || stallMs <= 0) return;
    if (this.inFlight.size > 0) return;
    if (Date.now() - this.lastActivityAt < stallMs) return;
    if (this.lastStallNudgeSeq === headSeq) return;

    const anyWorking = Object.values(members).some((m) => m.status === "working");
    if (anyWorking) return;

    // Look for a waiting member that was nudged after its last_read_seq
    const stalled = Object.entries(members).find(
      ([name, m]) =>
        !NON_CLI_MEMBERS.has(name) &&
        name !== "gemini-liaison" &&
        !m.killed &&
        m.status === "waiting" &&
        (m.last_nudged_seq ?? 0) > (m.last_read_seq ?? 0)
    );
    if (!stalled) return;

    const [blockerName] = stalled;
    this.lastStallNudgeSeq = headSeq;
    this.lastActivityAt = Date.now();
    this.mission.ensureMember("monitor", "monitor", { board_model: "swarm-monitor", provider: "triad" }, "waiting");
    const lastMsg = msgs[msgs.length - 1];
    swarmPost({
      runDir: this.mission.runDir,
      agent: "monitor",
      role: "monitor",
      model: "swarm-monitor",
      text: `[stall] @${blockerName} Swarm has been idle for ${Math.round(stallMs / 1000)}s since #${lastMsg?.seq ?? headSeq}. Please process your unread mentions or post status to unblock peers.`,
    });
  }
}
