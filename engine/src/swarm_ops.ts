import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BoardStore,
  clearAttention,
  appendTranscript,
  mutateMembersDoc,
  mutateOverviewDoc,
  readMembersDoc,
  copyTranscript,
} from "./board_store";
import {
  buildChannelRegistry,
  channelsAtEachMessage,
  activeChannelsAtEachMessage,
  computeMemberBoardView,
  effectiveChannels,
  messageWakesMember,
  extractChannelMentions,
  validateChannelName,
} from "./channels";
import { loadConfig, resolveModel, type EngineConfig } from "./config";
import { ensureDir, atomicWriteJson, isPidAlive, killProcessTree, nowIso, sleep } from "./fsx";
import type {
  BoardMessage,
  ChannelControl,
  MemberRecord,
  MembersDoc,
  OverviewDoc,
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
    atomicWriteJson(join(dir, "overview.json"), {
      version: 1,
      goal: title,
      as_of_seq: 0,
      groups: [],
      screenshots: [],
      attention: [],
      updated_at: ts,
    } satisfies OverviewDoc);
    atomicWriteJson(join(dir, "members.json"), {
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
  if (!Object.hasOwn(d.members, name)) throw new Error(`Unknown member @${name}`);
  return d.members[name];
}
function active(d: MembersDoc, name: string) {
  if (d.status === "closed") throw new Error("Swarm is closed");
  const m = getMember(d, name);
  if (m.killed || m.status === "killed") throw new Error(`Member @${name} is killed`);
  return m;
}
function markWorking(m: MemberRecord) {
  if (m.status === "waiting")
    Object.assign(m, {
      status: "working",
      wait_since: null,
      activity: "Coordinating",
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
function appendPost(d: MembersDoc, opts: Post, control?: ChannelControl) {
  const { swarmDir, agent } = opts;
  const text = opts.text?.trim();
  if (!text) throw new Error("Empty post");
  const target = (opts.channel || "main").trim().toLowerCase().replace(/^#/, "");
  const channel = target === "main" ? target : validateChannelName(target);
  if (channel !== target) throw new Error("Invalid channel name");
  if (d.status === "closed") throw new Error("Swarm is closed");
  const sender = ["system", "user"].includes(agent) ? undefined : active(d, agent);
  if (d.channels.some((c) => c.name === channel && c.archived)) throw new Error("Channel is archived");
  const board = new BoardStore(swarmDir);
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
    if (agent === "coordinator") markWorking(sender);
    sender.updated_at = nowIso();
  }
  const woke_members = Object.keys(d.members).filter((name) =>
    messageWakesMember(name, d.members[name], message, d.channels),
  );
  for (const n of woke_members) {
    d.members[n].last_nudged_seq = message.seq;
    if (n === "coordinator") markWorking(d.members[n]);
  }
  mutateOverviewDoc(swarmDir, (o) => {
    o.as_of_seq = message.seq;
  });
  return { ok: true, message, woke_members, channels: d.channels };
}
export function boardPost(opts: Post) {
  return mutateMembersDoc(opts.swarmDir, (d) => appendPost(d, opts));
}

export function boardRead(opts: {
  swarmDir: string;
  agent: string;
  sinceSeq?: number;
  channel?: string;
  unreadOnly?: boolean;
  limit?: number;
  markRead?: boolean;
}) {
  const read = (d: MembersDoc) => {
    const m = getMember(d, opts.agent);
    for (const n of [opts.limit, opts.sinceSeq])
      if (n !== undefined && (!Number.isSafeInteger(n) || n < 0)) throw new Error("Invalid read parameter");
    const all = new BoardStore(opts.swarmDir).readAll();
    const view = computeMemberBoardView(opts.agent, m, all);
    const channel = opts.channel?.toLowerCase().replace(/^#/, "");
    const messages = (opts.unreadOnly ? view.unread : view.visible)
      .filter((msg) => msg.seq > (opts.sinceSeq ?? 0) && (!channel || msg.channel === channel))
      .slice(0, Math.min(500, Math.max(0, opts.limit ?? 100)));
    if (opts.markRead !== false) {
      if (opts.agent === "coordinator") markWorking(m);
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
      unread_before: view.unreadCount,
      channels: view.registry,
    };
  };
  return opts.markRead === false ? read(readMembersDoc(opts.swarmDir)) : mutateMembersDoc(opts.swarmDir, read);
}

// Replay subscriptions and channel lifetimes at the message, including when the daemon was offline.
export function inbox(name: string, m: MemberRecord, all: BoardMessage[]) {
  if (!all.length || m.last_read_seq >= all[all.length - 1].seq || m.killed) return { unread: [], waking: [] };
  const view = computeMemberBoardView(name, m, all);
  const sets = channelsAtEachMessage(name, m.channels, all);
  const activeAt = activeChannelsAtEachMessage(view.registry, all);
  const indices = new Map(all.map((msg, i) => [msg.seq, i]));
  const waking = view.unread.filter((msg) => {
    if (m.quota_paused_at !== undefined) return msg.seq > m.quota_paused_at && msg.kind !== "system";
    const i = indices.get(msg.seq)!;
    const member = { ...m, channels: sets[i] };
    if (!extractChannelMentions(msg.text).length) return messageWakesMember(name, member, msg, view.registry);
    const registry = view.registry
      .filter((ch) => activeAt[i]?.(ch.name))
      .map((ch) => ({ ...ch, archived: false }));
    return messageWakesMember(name, member, msg, registry);
  });
  return { unread: view.unread, waking };
}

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
            last_read_seq: baseline,
            wake_mode: mode,
            read_seqs: opts.sinceSeq === undefined ? rec.read_seqs : undefined,
          },
          msgs,
        );
        const woke = waking.length > 0;
        Object.assign(rec, {
          status: woke ? "working" : "waiting",
          wake_mode: mode,
          wait_since: woke ? null : (rec.wait_since ?? nowIso()),
          activity: woke ? "Reading board" : "Waiting on board",
          updated_at: nowIso(),
        });
        if (woke) {
          rec.last_read_seq = Math.max(rec.last_read_seq, head);
          delete rec.read_seqs;
        }
        return { ok: true, woke, parked: !woke, head_seq: head, messages: woke ? unread : [], wake_mode: mode };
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
interface Manage {
  swarmDir: string;
  cfg?: EngineConfig;
  caller: string;
  action: SwarmAction;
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
  workspaceMode?: WorkspaceMode;
  workspace?: WorkspaceMode;
  workspace_mode?: WorkspaceMode;
  channelOp?: ChannelControl["op"];
  channel_op?: ChannelControl["op"];
  channel?: string;
  members?: string[];
  topic?: string;
}
function workerName(name?: string) {
  if (
    !name ||
    !/^[a-z0-9][a-z0-9_-]{0,23}$/.test(name) ||
    /^(all|here|main|system|user|coordinator)$|^coordinator-/.test(name)
  )
    throw new Error(`Invalid worker name: ${name}`);
  return name;
}
export function swarmManage(input: Manage) {
  const { caller, swarmDir, action } = input;
  const cfg = input.cfg ?? loadConfig();
  const board = new BoardStore(swarmDir);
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
    return {
      ok: true,
      action,
      swarm_id: d.swarm_id,
      workspace: d.workspace,
      title: d.title,
      status: d.status,
      daemon_alive: isPidAlive(d.daemon_pid),
      head_seq: msgs.at(-1)?.seq ?? 0,
      channels: d.channels,
      members: Object.entries(d.members).map(([name, m]) => ({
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
    if (action === "title") {
      if (caller !== "coordinator" || !input.title?.trim())
        throw new Error("A title and coordinator permission are required");
      d.title = input.title.trim();
      mutateOverviewDoc(swarmDir, (o) => {
        if (!o.goal) o.goal = d.title;
      });
      return { ok: true, action, title: d.title };
    }
    if (action === "add") {
      const base = workerName(input.name);
      const mode = input.workspaceMode ?? input.workspace_mode ?? input.workspace ?? "inherit";
      if (!["inherit", "share", "branch"].includes(mode)) throw new Error("Invalid workspace mode");
      const effortInput = input.effort ?? input.reasoning_effort;
      const { spec, alias } = resolveModel(
        cfg,
        input.model,
        parent.model_alias,
        effortInput ?? (!input.model ? parent.reasoning_effort : undefined),
      );
      const source = input.fork && active(d, input.fork);
      const tasks = input.tasks;
      if (tasks !== undefined && (!Array.isArray(tasks) || tasks.some((task) => typeof task !== "string")))
        throw new Error("Invalid tasks");
      const count = tasks?.length ?? input.n ?? 1;
      if (!Number.isSafeInteger(count) || count < 1 || (tasks && input.n !== undefined))
        throw new Error("Invalid shard count");
      const brief = input.brief?.trim() || "";
      const shards = Array.from({ length: count }, (_, i) => {
        const name = workerName(tasks || count > 1 ? `${base}-${i + 1}` : base);
        if (Object.hasOwn(d.members, name))
          throw new Error(`@${name} already exists (${d.members[name].status})`);
        const task = tasks?.[i]?.trim();
        if ((!task && tasks) || (!task && !brief)) throw new Error("Assignment requires a brief or task");
        return { name, brief: [brief, task].filter(Boolean).join("\n") };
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
            role: caller === "coordinator" ? "worker" : "helper",
            model: spec.board_model,
            model_alias: alias,
            reasoning_effort: spec.reasoning_effort ?? null,
            provider: spec.provider,
            status: "waiting",
            activity: "Waiting on board",
            steps: 0,
            last_read_seq: head,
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
              source && (source.session_runtime ?? source.provider) === spec.runtime && source.session_id
                ? { runtime: spec.runtime, session_id: source.session_id }
                : null,
          };
          added.push(name);
          if (input.fork === "coordinator") {
            // The host conversation is private. Fork only the public coordination context.
            const history = board
              .readAll()
              .filter((msg) => !msg.control)
              .slice(-16);
            appendTranscript(swarmDir, name, {
              kind: "system",
              text: [d.title, ...history.map((msg) => `[#${msg.seq} @${msg.agent}] ${msg.text}`)].join("\n"),
            });
          } else if (input.fork) copyTranscript(swarmDir, input.fork, name);
          appendTranscript(swarmDir, name, { kind: "system", text: `Assignment from @${caller}: ${brief}` });
        }
      } catch (err) {
        for (const n of added) {
          cleanupMemberWorkspace(d.workspace, swarmDir, n, mode, d.members[n].worktree_path);
          rmSync(join(swarmDir, "transcripts", n + ".jsonl"), { force: true });
        }
        throw err;
      }
      const posts = shards.map(
        (s) => appendPost(d, { swarmDir, agent: caller, text: `@${s.name} ${s.brief}` }).message.seq,
      );
      return {
        ok: true,
        action,
        added,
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
      const m = getMember(d, name);
      if (name === "coordinator" || m.provider === "system") throw new Error("Expected a CLI worker");
      if (caller !== "coordinator" && m.added_by !== caller && !(action === "model" && name === caller))
        throw new Error("Permission denied");
      if (action === "kill") {
        if (!m.killed) {
          if (m.active_pid) killProcessTree(m.active_pid);
          cleanupMemberWorkspace(d.workspace, swarmDir, name, m.workspace_mode ?? "inherit", m.worktree_path);
          if (m.workspace_mode !== "inherit") {
            for (const peer of Object.values(d.members)) {
              if (peer.workspace_mode === "inherit" && peer.worktree_path === m.worktree_path)
                peer.worktree_path = d.workspace;
            }
          }
          Object.assign(m, {
            status: "killed",
            killed: true,
            active_pid: null,
            worktree_path: null,
            activity: `Killed by @${caller}`,
            wait_since: null,
            updated_at: nowIso(),
          });
          for (const kind of ["error", "stall", "quota"]) clearAttention(swarmDir, kind + "-" + name);
          appendPost(d, { swarmDir, agent: "system", kind: "system", text: `@${caller} ended @${name}.` });
        }
        return { ok: true, action, killed: name };
      }
      active(d, name);
      if ((m.status === "working" || m.active_pid) && name !== caller)
        throw new Error("Worker is currently working");
      const effortInput = input.effort ?? input.reasoning_effort;
      if (!input.model && !effortInput) throw new Error("Model or effort is required");
      const { alias, spec } = resolveModel(cfg, input.model || m.model_alias || m.model, undefined, effortInput);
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
      const notice = appendPost(d, { swarmDir, agent: name === caller ? "system" : caller, text });
      return {
        ok: true,
        action,
        member: name,
        model: m.model,
        model_alias: alias,
        display_name: spec.display_name,
        reasoning_effort: spec.reasoning_effort ?? null,
        seq: notice.message.seq,
      };
    }
    if (action !== "channel") throw new Error("Unknown swarm action");
    const op = input.channelOp ?? input.channel_op ?? "create";
    const ch = validateChannelName(input.channel ?? "");
    const existing = d.channels.find((c) => c.name === ch);
    if (existing?.archived || (op === "create" ? existing : !existing))
      throw new Error("Invalid channel state for " + op);
    if (!["create", "archive", "subscribe", "unsubscribe"].includes(op))
      throw new Error("Unknown channel operation");
    const names = [
      ...new Set(op === "create" ? [caller, ...(input.members ?? [])] : (input.members ?? [caller])),
    ];
    for (const name of names) getMember(d, name);
    const record = (c: ChannelControl) =>
      appendPost(
        d,
        {
          swarmDir,
          agent: caller,
          channel: ch,
          kind: "control",
          text: `${c.op} #${ch}${c.members ? " " + c.members.map((n) => "@" + n).join(" ") : ""}`,
        },
        c,
      );
    if (op === "create" || op === "archive") record({ op, channel: ch, topic: input.topic });
    if (op !== "archive") {
      const prev: Record<string, string[] | null> = {},
        next: typeof prev = {};
      for (const name of names) {
        const m = d.members[name];
        prev[name] = m.channels ?? null;
        const eff = effectiveChannels(m.role, m.channels, name);
        if (!eff.includes("*"))
          m.channels = op === "unsubscribe" ? eff.filter((n) => n !== ch) : [...new Set([...eff, ch])];
        next[name] = m.channels ?? null;
      }
      record({ op: op === "unsubscribe" ? op : "subscribe", channel: ch, members: names, prev, next });
    }
    return { ok: true, action, op, channel: ch, channels: d.channels, seq: board.headSeq() };
  });
}
export function updateOverview(
  input: { swarmDir: string; clearAttentionId?: string } & Partial<
    Pick<OverviewDoc, "goal" | "summary" | "groups" | "screenshots">
  >,
) {
  return mutateOverviewDoc(input.swarmDir, (o) => {
    for (const key of ["goal", "summary"] as const) {
      if (input[key] !== undefined && typeof input[key] !== "string") throw new Error("Invalid overview " + key);
    }
    if (
      input.groups !== undefined &&
      (!Array.isArray(input.groups) ||
        !input.groups.every(
          (g) =>
            g &&
            typeof g.id === "string" &&
            typeof g.title === "string" &&
            ["queued", "running", "done", "blocked"].includes(g.status) &&
            Array.isArray(g.owners) &&
            g.owners.every((n) => typeof n === "string"),
        ))
    )
      throw new Error("Invalid overview groups");
    if (
      input.screenshots !== undefined &&
      (!Array.isArray(input.screenshots) ||
        !input.screenshots.every((s) => s && [s.id, s.path, s.caption].every((v) => typeof v === "string")))
    )
      throw new Error("Invalid overview screenshots");
    if (input.goal !== undefined) o.goal = input.goal;
    if (input.summary !== undefined) o.summary = input.summary;
    if (input.groups !== undefined) o.groups = input.groups;
    if (input.screenshots !== undefined) o.screenshots = input.screenshots;
    if (input.clearAttentionId) o.attention = o.attention.filter((a) => a.id !== input.clearAttentionId);
  });
}
export async function closeSwarm({ swarmDir }: { swarmDir: string }) {
  const pid = mutateMembersDoc(swarmDir, (d) => {
    d.status = "closed";
    for (const m of Object.values(d.members)) {
      if (m.active_pid) killProcessTree(m.active_pid);
      if (!m.killed)
        Object.assign(m, { status: "stopped", activity: "Swarm closed", active_pid: null, updated_at: nowIso() });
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
