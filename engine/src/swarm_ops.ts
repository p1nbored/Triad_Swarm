import { authorizeAlert, observer } from "./monitor";
import { APPOINTMENT_BOUNDARY, canCoordinate, externalLead, isLeadRole, LEAD, statusRoster } from "./lead";
import { ADD_ROLES, type AddRole } from "./types";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BoardStore,
  saveMembersDoc,
  stageBatch,
  extractMentions,
  appendTranscript,
  mutateMembersDoc,
  readMembersDoc,
  readTranscript,
  copyTranscript,
} from "./board_store";
import {
  buildChannelRegistry,
  inbox,
  computeMemberBoardView,
  effectiveChannels,
  messageWakesMember,
  extractChannelMentions,
  validateChannelName,
} from "./channels";
import { loadConfig, resolveModel, type EngineConfig } from "./config";
import { ensureDir, isPidAlive, killProcessTree, nowIso, sleep } from "./fsx";
import type {
  BoardMessage,
  ChannelControl,
  MembersDoc,
  WakeMode,
  WorkspaceMode,
} from "./types";
import { ensureGitExclude, provisionMemberWorkspace, cleanupMemberWorkspace } from "./workspace_mgr";

export function initSwarm({
  workspace,
  title = "",
  swarmId = randomUUID() as string,
}: {
  workspace: string;
  title?: string;
  swarmId?: string;
}) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(swarmId)) throw new Error("Invalid swarm ID");
  workspace = realpathSync(workspace);
  ensureGitExclude(workspace);
  const parent = ensureDir(join(workspace, ".swarm"));
  if (realpathSync(parent) !== parent) throw new Error("Unexpected .swarm symlink");
  const dir = join(parent, swarmId);
  mkdirSync(dir);
  try {
    for (const name of ["transcripts", "worktrees", "logs", "scratch"]) ensureDir(join(dir, name));
    writeFileSync(join(dir, "board.jsonl"), "");
    writeFileSync(join(dir, "logs/daemon.log"), "");
    const ts = nowIso();
    saveMembersDoc(dir, {
      format_version: 2,
      swarm_id: swarmId,
      workspace,
      title,
      status: "active",
      created_at: ts,
      updated_at: ts,
      channels: [],
      members: {
        coordinator: {
          role: "coordinator",
          conversation_id: randomUUID(),
          model: "antigravity",
          provider: "antigravity",
          status: "working",
          activity: "Coordinating",
          steps: 0,
          last_read_seq: 0,
          channels: ["*"],
          updated_at: ts,
        },
      },
    } satisfies MembersDoc);
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  return { ok: true, swarm_id: swarmId, swarm_dir: dir, workspace };
}

function getMember(d: MembersDoc, name: string) {
  if (typeof name !== "string" || !Object.hasOwn(d.members, name))
    throw new Error(`Unknown member @${name}`);
  return d.members[name];
}
function active(d: MembersDoc, name: string) {
  if (d.status === "closed") throw new Error("Swarm is closed");
  const m = getMember(d, name);
  if (m.killed || m.status === "killed") throw new Error(`Member @${name} is killed`);
  return m;
}
function markHostWorking(d: MembersDoc) {
  const m = d.members.coordinator;
  const activity = externalLead(d) ? "Relaying user requests" : "Coordinating";
  const changedRole =
    m.status === "working" && m.activity !== activity &&
    (m.activity === "Coordinating" || m.activity === "Relaying user requests");
  if (m.status === "waiting" || m.status === "stopped" || changedRole)
    Object.assign(m, {
      status: "working",
      wait_since: null,
      activity,
      updated_at: nowIso(),
    });
}
type Post = {
  swarmDir: string;
  agent: string;
  text: string;
  channel?: string;
  kind?: BoardMessage["kind"];
  role?: string;
  model?: string;
};
function validateChannelMentions(text: string) {
  if (extractChannelMentions(text).includes("main"))
    throw Error("@#main is not a channel mention. Address a member or use @all.");
}
function appendPost(d: MembersDoc, opts: Post, control?: ChannelControl) {
  const { swarmDir, agent } = opts;
  const text = opts.text?.trim();
  if (!text) throw new Error("Empty post");
  if (d.status === "closed") throw new Error("Swarm is closed");
  const sender = ["system", "user"].includes(agent) ? undefined : active(d, agent);
  const board = new BoardStore(swarmDir);
  const channel = opts.channel ?? home(d, sender?.channels);
  if (channel !== "main" && !control) checkChannel(d, channel);
  if (!control && opts.kind !== "brief" && Buffer.byteLength(opts.text) > 65536)
    throw Error("Post exceeds 65,536 bytes");
  const warnings: string[] = [];
  if (!control) validateChannelMentions(text);
  if (!control && opts.kind !== "brief") {
    if (sender?.role === "narrator") throw Error("Narrator cannot post");
    if (sender?.role === "monitor") authorizeAlert(d, agent, text, board.readAll());
    const plain = text.replace(/```[\s\S]*?```|`[^`]+`|^>.*$/gm, "");
    if (/@<[^>]+>|@\{[^}]+\}/.test(plain)) throw Error("Replace mention placeholders with member names");
    for (const ch of extractChannelMentions(plain))
      if (!d.channels.some((c) => c.name === ch && !c.archived))
        warnings.push("Unknown or archived channel @#" + ch);
    for (const n of extractMentions(plain)) {
      if (n === "all") continue;
      const group = groupNames(d, n);
      if (!group.length) warnings.push("Unknown member @" + n);
      else if (group.every((name) => d.members[name].killed)) warnings.push("Retired member @" + n);
      else if (group.every((name) => d.members[name].quota_paused_at !== undefined))
        warnings.push("Paused member @" + n);
    }
  }
  const message = board.append({
    ...opts,
    text,
    channel,
    role: opts.role ?? sender?.role,
    model: opts.model ?? sender?.model,
    control,
    rosterNames: Object.keys(d.members),
  });
  if (control || (channel !== "main" && !d.channels.some((c) => c.name === channel)))
    d.channels = buildChannelRegistry(board.readAll());
  if (sender) {
    // A post is not a read. Only advance over a contiguous sequence of our own posts.
    if (sender.last_read_seq === message.seq - 1) sender.last_read_seq = message.seq;
    if (agent === "coordinator") {
      // The host sends no turn-end event. Its unaddressed closing post is
      // the signal for Overview to show the result instead of "Coordinating".
      // Never park over a pending mention or turn a handoff into a final.
      if (
        message.kind === "post" && channel === "main" && /^\[done\]/i.test(text) &&
        !message.mentions.length && !message.all && !message.channel_mentions?.length &&
        (sender.last_read_seq === message.seq || !inbox(agent, sender, board.readAll()).waking.length)
      )
        Object.assign(sender, {
          status: "waiting",
          wait_since: nowIso(),
          wait_since_seq: message.seq,
          activity: "Waiting on board",
        });
      else markHostWorking(d);
    }
    sender.updated_at = nowIso();
  }
  const woke_members = Object.keys(d.members).filter((name) =>
    messageWakesMember(name, d.members[name], message, d.channels),
  );
  for (const n of woke_members) {
    d.members[n].last_nudged_seq = message.seq;
    if (n === "coordinator") markHostWorking(d);
  }

  return { ok: true, message, warnings, woke_members, channels: d.channels };
}
function groupNames(d: MembersDoc, name: string) {
  return Object.keys(d.members).filter((n) => n === name || n.replace(/-\d+$/, "") === name);
}
function checkChannel(d: MembersDoc, channel: string) {
  validateChannelName(channel);
  const c = d.channels.find((c) => c.name === channel);
  if (!c || c.archived) throw Error("Unknown or archived channel #" + channel);
}
function home(d: MembersDoc, channels?: string[] | null) {
  return channels?.find((ch) => d.channels.some((c) => c.name === ch && !c.archived)) ?? "main";
}
export function boardPost(opts: Post) {
  return mutateMembersDoc(opts.swarmDir, (d) => appendPost(d, opts));
}

export function boardRead(opts: {
  swarmDir: string;
  agent: string;
  seqs?: number[];
  sinceSeq?: number;
  channel?: string;
  unreadOnly?: boolean;
  limit?: number;
  markRead?: boolean;
}) {
  const read = (d: MembersDoc) => {
    const m = getMember(d, opts.agent);
    if (m.killed) throw Error("Member killed");
    for (const n of [opts.limit, opts.sinceSeq])
      if (n !== undefined && (!Number.isSafeInteger(n) || n < 0)) throw new Error("Invalid read parameter");
    const all = new BoardStore(opts.swarmDir).readAll();
    const view = computeMemberBoardView(opts.agent, m, all);
    const channel = opts.channel?.toLowerCase().replace(/^#/, "");
    const pool = channel
      ? all.filter((msg) => channel === "*" || msg.channel === channel)
      : opts.unreadOnly
        ? view.unread
        : view.visible;
    const selected = opts.seqs ? new Set(opts.seqs) : null;
    const matches = selected
      ? all.filter((m) => selected.has(m.seq))
      : pool.filter((msg) => msg.seq > (opts.sinceSeq ?? 0));
    const limit = opts.limit ?? 20;
    const backwards = !selected && opts.sinceSeq === undefined && !opts.unreadOnly;
    const page = selected
      ? matches
      : backwards
        ? matches.slice(Math.max(0, matches.length - limit))
        : matches.slice(0, limit);
    const messages: BoardMessage[] = [];
    let bytes = 0;
    for (const msg of backwards ? page.reverse() : page) {
      bytes += Buffer.byteLength(JSON.stringify(msg));
      if (bytes > 1024 * 1024 && messages.length) break;
      messages.push(msg);
    }
    if (backwards) messages.reverse();
    const notes: string[] = [];
    if (matches.length > messages.length)
      notes.push(
        "Showing " +
          messages.length +
          " of " +
          matches.length +
          " posts. Page with since set to the last seq actually read.",
      );
    const missed = inbox(opts.agent, { ...m, wake_mode: "mentions" }, all).waking.filter(
      (x) => !messages.includes(x),
    );
    if (missed.length)
      notes.push(
        "Missed mentions: " +
          missed
            .slice(0, 10)
            .map((x) => "#" + x.seq)
            .join(", ") +
          ". Read with seqs.",
      );
    if (opts.markRead !== false) {
      if (opts.agent === "coordinator") markHostWorking(d);
      // Filtered reads may leave holes. Collapse the sparse acknowledgements as gaps close.
      if (messages.length) {
        const seen = new Set(m.read_seqs);
        for (const msg of messages) seen.add(msg.seq);
        const gap = view.unread.find((msg) => !seen.has(msg.seq));
        m.last_read_seq = gap ? gap.seq - 1 : all.at(-1)!.seq;
        m.read_seqs = [...seen].filter((seq) => seq > m.last_read_seq);
        if (!m.read_seqs.length) delete m.read_seqs;
      }
    }
    return {
      ok: true,
      agent: opts.agent,
      messages,
      last_read_seq: m.last_read_seq,
      head_seq: all.at(-1)?.seq ?? 0,
      note: notes.join(" ") || undefined,
      unread_before: view.unreadCount,
      channels: view.registry,
    };
  };
  return opts.markRead === false || readMembersDoc(opts.swarmDir).format_version !== 2
    ? read(readMembersDoc(opts.swarmDir))
    : mutateMembersDoc(opts.swarmDir, read);
}

export { inbox } from "./channels";
export async function boardWait(opts: {
  swarmDir: string;
  agent: string;
  sinceSeq?: number;
  wakeMode?: WakeMode;
  timeoutMs?: number;
  park?: boolean;
}) {
  const { swarmDir, agent } = opts;
  for (const n of [opts.timeoutMs, opts.sinceSeq])
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 0)) throw new Error("Invalid wait parameter");
  const board = new BoardStore(swarmDir);
  const deadline = Date.now() + Math.min(180000, Math.max(0, opts.timeoutMs ?? 30000));
  const initial = getMember(readMembersDoc(swarmDir), agent);
  const baseline = opts.sinceSeq ?? initial.last_read_seq;
  const mode = opts.wakeMode ?? initial.wake_mode ?? "mentions";
  let head = -1;
  for (;;) {
    const snapshot = readMembersDoc(swarmDir);
    const m = getMember(snapshot, agent);
    if (m.killed || snapshot.status === "closed")
      return { ok: false, woke: false, reason: m.killed ? "killed" : "closed", messages: [] };
    if (board.headSeq() !== head) {
      const result = mutateMembersDoc(swarmDir, (d) => {
        const rec = getMember(d, agent);
        if (rec.killed || d.status === "closed") return;
        const msgs = board.readAll();
        head = msgs.at(-1)?.seq ?? 0;
        const { unread, waking } = inbox(
          agent,
          {
            ...rec,
            last_read_seq: Math.min(baseline, Math.max(rec.last_read_seq, rec.claimed_seq ?? 0)),
            wake_mode: mode,
            read_seqs: rec.read_seqs,
          },
          msgs,
        );
        if (baseline > head) throw Error("Cannot wait beyond board head");
        const woke = waking.length > 0;
        rec.parked_turn = !woke && rec.claimed_seq !== undefined;
        rec.wait_since_seq = baseline;
        if (woke) rec.last_park_blocked_seq = waking[0].seq;
        Object.assign(rec, {
          status: woke ? "working" : "waiting",
          wake_mode: mode,
          wait_since: woke ? null : (rec.wait_since ?? nowIso()),
          activity: woke ? "Reading board" : "Waiting on board",
          updated_at: nowIso(),
        });

        return {
          ok: true,
          woke,
          parked: !woke,
          head_seq: head,
          messages: woke ? unread : [],
          wake_mode: mode,
        };
      });
      if (!result) continue;
      if (result.woke || opts.park || opts.timeoutMs === 0) return result;
    }
    if (Date.now() >= deadline)
      return { ok: true, woke: false, parked: true, timed_out: true, head_seq: head, messages: [] };
    await sleep(Math.min(100, deadline - Date.now()));
  }
}
export type SwarmAction = "status" | "models" | "title" | "add" | "model" | "kill" | "channel";
export interface Manage {
  swarmDir: string;
  cfg?: EngineConfig;
  caller: string;
  action: SwarmAction;
  role?: AddRole;
  name?: string;
  brief?: string;
  model?: string;
  effort?: string;
  reasoning_effort?: string;
  all?: boolean;
  title?: string;
  n?: number;
  tasks?: string[];
  fork?: string;
  workspace?: WorkspaceMode;
  channels?: string[];
  op?: ChannelControl["op"] | "list";
  channel?: string;
  topic?: string;
}
function workerName(name?: string) {
  if (
    typeof name !== "string" ||
    !/^[a-z0-9][a-z0-9_-]{0,23}$/.test(name) ||
    name.replace(/-\d+$/, "") === LEAD ||
    /^(all|here|main|system|user|coordinator)$|^coordinator-/.test(name)
  )
    throw new Error(`Invalid worker name: ${name}`);
  return name;
}
export function swarmManage(input: Manage) {
  const { caller, swarmDir, action } = input;
  if (input.role !== undefined && (action !== "add" || !ADD_ROLES.includes(input.role)))
    throw Error("Invalid role. Only add accepts worker or lead (coordinator is a legacy alias).");
  const cfg = input.cfg ?? loadConfig();
  const board = new BoardStore(swarmDir);
  if (caller !== "coordinator") active(readMembersDoc(swarmDir), caller);
  if (action === "channel" && input.op === "list")
    return { ok: true, action, op: input.op, channels: readMembersDoc(swarmDir).channels };
  if (action === "models")
    return {
      ok: true,
      action,
      default_model: cfg.default_model,
      models: Object.entries(cfg.models)
        .filter(([, m]) => input.all || m.suggested)
        .map(([alias, m]) => ({ alias, ...m })),
    };
  if (action === "status") {
    const d = readMembersDoc(swarmDir);
    const msgs = board.readAll();
    const roster = statusRoster(d);
    return {
      ok: true,
      action,
      swarm_id: d.swarm_id,
      lead: roster.lead,
      external_coordinator: roster.lead,
      workspace: d.workspace,
      title: d.title,
      status: d.status,
      daemon_alive: isPidAlive(d.daemon_pid),
      head_seq: msgs.at(-1)?.seq ?? 0,
      channels: d.channels,
      members: roster.members.map(([name, m]) => ({
        name,
        role: m.role,
        model: m.model,
        model_alias: m.model_alias ?? null,
        reasoning_effort: m.reasoning_effort ?? null,
        provider: m.provider,
        status: m.status,
        activity: m.activity,
        steps: m.steps,
        wake_mode: m.wake_mode ?? "mentions",
        last_read_seq: m.last_read_seq,
        last_nudged_seq: m.last_nudged_seq ?? 0,
        added_by: m.added_by ?? null,
        workspace_mode: m.workspace_mode ?? null,
        worktree_path: m.worktree_path ?? null,
        branch_name: m.branch_name ?? null,
        killed: !!m.killed,
        channels: effectiveChannels(m.role, m.channels, name),
        unread: computeMemberBoardView(name, m, msgs).unreadCount,
      })),
    };
  }
  return mutateMembersDoc(swarmDir, (d) => {
    const parent = active(d, caller);
    const privileged = canCoordinate(d, caller);
    const host = caller === "coordinator";
    const appoint = action === "add" && isLeadRole(input.role);
    // A relay can replace or retire the lead and switch its waiting model.
    // Check under the roster lock, even for workers originally added by the host.
    const manageLead = host && input.name === LEAD && (action === "model" || action === "kill");
    if (host && !privileged && !appoint && !manageLead)
      throw Error("Relay user requests to @lead. Only @lead can direct the team while appointed.");
    if (parent.role === "monitor" || parent.role === "narrator")
      throw Error("Observer cannot manage the roster");
    if (!host && !privileged && parent.role !== "worker") throw Error("Invalid member role");
    if (host) markHostWorking(d);
    if (action === "title") {
      if (!privileged || !input.title?.trim())
        throw new Error("A title and permission from the active coordinator or lead are required");
      d.title = input.title.trim();
      return { ok: true, action, title: d.title };
    }
    if (action === "add") {
      const base = appoint ? LEAD : workerName(input.name);
      const reappoint = appoint && Object.hasOwn(d.members, base);
      if (appoint) {
        if (!host) throw Error("Only the host can appoint a lead");
        if (input.name !== undefined && input.name !== base)
          throw Error(`The lead must be named @${base}`);
        if (reappoint) {
          // Only this fixed slot can be reused. Never take over a legacy worker's name,
          // or a checkout pinned by a surviving helper or the previous provider.
          const old = d.members[base];
          if (old.role !== "lead" || !old.killed || old.status !== "killed")
            throw Error(`@${base} already exists (${old.status})`);
          if (old.claimed_seq !== undefined || old.active_pid != null || old.cleanup_pending)
            throw Error(`@${base} retirement is pending provider or workspace cleanup`);
        }
        if (input.tasks !== undefined || (input.n !== undefined && input.n !== 1))
          throw Error("A lead requires a single brief without tasks or copies");
        if (groupNames(d, base).some((n) => n !== base))
          throw Error(`@${base} is reserved by an existing worker group`);
      }
      const mode = input.workspace ?? "inherit";
      if (!["inherit", "share", "branch"].includes(mode)) throw new Error("Invalid workspace mode");
      const effortInput = input.effort ?? input.reasoning_effort;
      const { spec, alias } = resolveModel(
        cfg,
        input.model,
        parent.model_alias,
        effortInput ?? (!input.model ? parent.reasoning_effort : undefined),
      );
      const source = input.fork ? getMember(d, input.fork) : undefined;
      const publicFork = input.fork === "coordinator" || isLeadRole(source?.role);
      const tasks = input.tasks;
      if (tasks !== undefined && (!Array.isArray(tasks) || tasks.some((task) => typeof task !== "string")))
        throw new Error("Invalid tasks");
      const count = tasks?.length ?? input.n ?? 1;
      if (
        !Number.isSafeInteger(count) ||
        count < 1 ||
        count > 10000 ||
        (tasks && input.n !== undefined && input.n !== count)
      )
        throw new Error("Invalid shard count");
      const brief = input.brief?.trim() || "";
      const observerRole = observer(base);
      const role = appoint ? "lead" : (observerRole ?? "worker");
      if (
        observerRole &&
        (!privileged || count !== 1 || Object.values(d.members).some((m) => m.role === role && !m.killed))
      )
        throw Error("Only one live observer of each role is allowed");
      const channels =
        role !== "worker"
          ? ["*"]
          : (input.channels ??
            (privileged
              ? []
              : (parent.channels ?? []).filter((ch) =>
                  d.channels.some((c) => c.name === ch && !c.archived),
                )));
      for (const ch of channels) if (ch !== "*" || role === "worker") checkChannel(d, ch);
      const body = ["@" + base, brief, tasks?.map((task, i) => String(i + 1) + ". " + task).join("\n")]
        .filter(Boolean)
        .join(" ");
      if (Buffer.byteLength(body) > 262144) throw Error("Brief exceeds 262144 bytes");
      validateChannelMentions(body);
      const shards = Array.from({ length: count }, (_, i) => {
        const name = tasks || count > 1 ? workerName(`${base}-${i + 1}`) : base;
        if (!reappoint && Object.hasOwn(d.members, name))
          throw new Error(`@${name} already exists (${d.members[name].status})`);
        const task = tasks?.[i]?.trim();
        if ((!task && tasks) || (!task && !brief)) throw new Error("Assignment requires a brief or task");
        const slice =
          !task && count > 1
            ? "Copy " +
              (i + 1) +
              " of " +
              count +
              ". Unless assigned otherwise, take zero-based items whose index modulo " +
              count +
              " is " +
              i +
              "."
            : task;
        return { name, brief: [brief, slice].filter(Boolean).join("\n") };
      });
      const head = board.headSeq();
      const added: string[] = [];
      try {
        for (const shard of shards) {
          const { name, brief } = shard;
          const ws = provisionMemberWorkspace(
            d.workspace,
            swarmDir,
            name,
            mode,
            cfg.worktree.symlink_if_present,
            parent.worktree_path,
          );
          d.members[name] = {
            role,
            conversation_id: randomUUID(),
            channels: [...new Set(channels)],
            brief_seq: head + 1,
            pending_run: "assignment",
            model: spec.board_model,
            model_alias: alias,
            reasoning_effort: spec.reasoning_effort ?? null,
            provider: spec.provider,
            status: "waiting",
            activity: "Waiting on board",
            steps: 0,
            last_read_seq: head + 1,
            wait_since_seq: head + 1,
            wake_mode: "mentions",
            added_by: caller,
            wait_since: nowIso(),
            updated_at: nowIso(),
            workspace_mode: mode,
            worktree_path: ws.path,
            branch_name: ws.branch,
            brief,
            forked_from: input.fork ?? null,
            pending_fork_session:
              !publicFork &&
              source &&
              (source.session_runtime ?? source.provider) === spec.runtime &&
              source.session_id
                ? { runtime: spec.runtime, session_id: source.session_id }
                : null,
          };
          added.push(name);
          let context: string | undefined;
          if (publicFork) {
            // Forks of the host or a lead, even after retirement, get public board context only.
            const history = board
              .readAll()
              .filter((msg) => !msg.control)
              .slice(-16)
              .map((msg) => `[#${msg.seq} @${msg.agent}] ${msg.text}`);
            context = [d.title, ...history].join("\n");
          } else if (input.fork && reappoint) {
            // Never replace the previous appointment's transcript with a worker's file.
            context = readTranscript(swarmDir, input.fork, { sinceIndex: -16 })
              .filter((e) => e.kind !== "thinking" && e.kind !== "prompt")
              .map((e) => e.kind + ": " + e.text)
              .join("\n");
          } else if (input.fork) copyTranscript(swarmDir, input.fork, name);
          if (reappoint)
            appendTranscript(swarmDir, name, {
              kind: "system",
              title: APPOINTMENT_BOUNDARY,
              text: APPOINTMENT_BOUNDARY,
            });
          if (context !== undefined) appendTranscript(swarmDir, name, { kind: "system", text: context });
          appendTranscript(swarmDir, name, { kind: "system", text: `Assignment from @${caller}: ${brief}` });
        }
      } catch (err) {
        for (const n of added) {
          cleanupMemberWorkspace(d.workspace, swarmDir, n, mode, d.members[n].worktree_path);
          if (!reappoint) rmSync(join(swarmDir, "transcripts", n + ".jsonl"), { force: true });
        }
        throw err;
      }
      const channel = home(d, channels);
      const msg = {
        request_id: randomUUID(),
        agent: caller,
        text: body,
        kind: "brief" as const,
        channel,
        rosterNames: Object.keys(d.members),
      };
      if (parent.last_read_seq === head) parent.last_read_seq = head + 1;
      if (host) markHostWorking(d);
      stageBatch(swarmDir, d, msg);
      const posts = [board.append(msg).seq];
      return {
        ok: true,
        action,
        added,
        role,
        channel,
        posts,
        model: spec.board_model,
        model_alias: alias,
        display_name: spec.display_name,
        reasoning_effort: spec.reasoning_effort ?? null,
        workspace_mode: mode,
      };
    }
    if (action === "model" || action === "kill") {
      const name = input.name ?? (action === "model" ? caller : "");
      if (action === "kill") {
        const names = groupNames(d, name);
        if (!names.length) throw Error("Unknown member @" + name);
        for (const n of names) {
          const m = getMember(d, n);
          if (
            n === "coordinator" ||
            n === caller ||
            m.provider === "system" ||
            (m.role === "lead" && (!manageLead || names.length !== 1)) ||
            (!privileged && !manageLead && m.added_by !== caller)
          )
            throw Error("Permission denied");
        }
        for (const n of names) {
          const m = d.members[n];
          if (m.killed) continue;
          Object.assign(m, {
            status: "killed",
            killed: true,
            cleanup_pending: true,
            activity: "Killed by @" + caller,
            wait_since: null,
            updated_at: nowIso(),
          });
        }
        if (manageLead) markHostWorking(d);
        cleanupRetired(d, swarmDir);
        return { ok: true, action, killed: name, names };
      }
      const m = getMember(d, name);
      if (name === "coordinator" || m.provider === "system") throw Error("Expected an external worker");
      if (!privileged && !manageLead && name !== caller && (m.role === "lead" || m.added_by !== caller))
        throw Error("Permission denied");
      active(d, name);
      if (name !== caller && (m.status !== "waiting" || m.active_pid || m.claimed_seq !== undefined))
        throw Error(
          m.status === "stopped"
            ? "Mention stopped worker first and wait for it to park"
            : "Worker is currently working",
        );
      const effortInput = input.effort ?? input.reasoning_effort;
      if (name === caller && !input.model) throw Error("Model is required for self switch");
      const { alias, spec } = resolveModel(
        cfg,
        input.model ?? (effortInput ? m.model_alias : parent.model_alias),
        undefined,
        effortInput ?? (!input.model ? parent.reasoning_effort : undefined),
      );
      if (m.provider !== spec.runtime)
        Object.assign(m, { session_id: null, session_runtime: null, pending_fork_session: null });
      Object.assign(m, {
        model: spec.board_model,
        provider: spec.provider,
        model_alias: alias,
        reasoning_effort: spec.reasoning_effort ?? null,
        updated_at: nowIso(),
      });
      const text = `@${name} switched to ${spec.display_name} by ${caller}. Resume unfinished work.`;
      appendTranscript(swarmDir, name, { kind: "system", text });
      m.pending_run = text;
      delete m.quota_paused_at;
      delete m.retry_after_seq;
      m.error = null;
      return {
        ok: true,
        action,
        member: name,
        model: m.model,
        model_alias: alias,
        display_name: spec.display_name,
        reasoning_effort: spec.reasoning_effort ?? null,
      };
    }
    if (action !== "channel") throw new Error("Unknown swarm action");
    const op = input.op;
    if (!op || op === "list" || !["create", "archive", "subscribe", "unsubscribe"].includes(op))
      throw Error("Invalid channel operation");
    const ch = validateChannelName(input.channel ?? "");
    const existing = d.channels.find((c) => c.name === ch);
    if (op === "create") {
      if (existing) throw Error("Channel exists");
      if (input.topic && (Buffer.byteLength(input.topic) > 1024 || /[@\r\n]/.test(input.topic)))
        throw Error("Invalid topic");
    } else checkChannel(d, ch);
    if (op === "archive" && !privileged && existing?.created_by !== caller)
      throw Error("Permission denied");
    const control: ChannelControl = { op, channel: ch, topic: op === "create" ? input.topic : undefined };
    if (op === "subscribe" || op === "unsubscribe") {
      const names = [input.name ?? caller];
      control.members = names;
      control.prev = {};
      control.next = {};
      let changed = false;
      for (const name of names) {
        const m = active(d, name);
        if (
          name !== caller &&
          (name === "coordinator" || (!privileged && (m.role === "lead" || m.added_by !== caller)))
        )
          throw Error("Permission denied");
        control.prev[name] = m.channels ?? null;
        const eff = effectiveChannels(m.role, m.channels, name);
        if (!eff.includes("*") && eff.includes(ch) !== (op === "subscribe")) {
          changed = true;
          m.channels = op === "unsubscribe" ? eff.filter((n) => n !== ch) : [...eff, ch];
        }
        control.next[name] = m.channels ?? null;
      }
      if (!changed) return { ok: true, action, op, channel: ch, channels: d.channels };
    }
    const { message } = appendPost(
      d,
      { swarmDir, agent: caller, channel: ch, kind: "control", text: op + " #" + ch },
      control,
    );
    return { ok: true, action, op, channel: ch, channels: d.channels, seq: message.seq };
  });
}

// The daemon removes the claim only after the scoped provider abort completes.
// A surviving inherited helper pins its parent's checkout until its own retirement.
export function cleanupRetired(d: MembersDoc, dir: string) {
  for (const [name, m] of Object.entries(d.members)) {
    if (!m.killed || !m.cleanup_pending || m.claimed_seq !== undefined || m.active_pid) continue;
    if (
      m.workspace_mode !== "inherit" &&
      Object.values(d.members).some(
        (x) => x !== m && x.worktree_path === m.worktree_path && (!x.killed || x.claimed_seq !== undefined),
      )
    )
      continue;
    cleanupMemberWorkspace(d.workspace, dir, name, m.workspace_mode ?? "inherit", m.worktree_path);
    m.worktree_path = null;
    delete m.cleanup_pending;
  }
}
export async function waitForRetirement(dir: string, names: string[]) {
  const deadline = Date.now() + 15000;
  for (;;) {
    const d = readMembersDoc(dir);
    // The fixed slot may already have started a new appointment by this read.
    const retired = names.every((n) => {
      const m = d.members[n];
      return (n === LEAD && !m.killed) || (m.claimed_seq === undefined && !m.active_pid);
    });
    if (retired) return;
    if (!isPidAlive(d.daemon_pid)) throw Error("Worker retired. Cleanup awaits daemon recovery.");
    if (Date.now() >= deadline) throw Error("Worker retired. Timed out waiting for provider shutdown.");
    await sleep(25);
  }
}
export async function closeSwarm({ swarmDir }: { swarmDir: string }) {
  const pid = mutateMembersDoc(swarmDir, (d) => {
    d.status = "closed";
    for (const m of Object.values(d.members)) {
      if (m.active_pid) killProcessTree(m.active_pid);
      if (!m.killed)
        Object.assign(m, {
          status: "stopped",
          activity: "Swarm closed",
          active_pid: null,
          updated_at: nowIso(),
        });
    }
    return d.daemon_pid;
  });
  if (pid && isPidAlive(pid)) {
    killProcessTree(pid, "SIGTERM");
    const deadline = Date.now() + 5000;
    while (readMembersDoc(swarmDir).daemon_pid === pid && isPidAlive(pid)) {
      if (Date.now() >= deadline) throw new Error("Swarm closed, daemon shutdown timed out");
      await sleep(25);
    }
  }
  mutateMembersDoc(swarmDir, (d) => {
    if (d.daemon_pid === pid) d.daemon_pid = null;
    if (d.codex_server_pid && isPidAlive(d.codex_server_pid)) killProcessTree(d.codex_server_pid);
    d.codex_server_pid = null;
  });
  return { ok: true, status: "closed" };
}
