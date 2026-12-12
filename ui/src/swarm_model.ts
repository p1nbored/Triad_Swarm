import type { BoardMessage, MemberInfo, SwarmHistory, SwarmPollSnapshot, SwarmUnchanged } from "./types";
import { projectOverview } from "./render_overview";

function millis(value?: string | number | null) {
  if (typeof value === "number") return value;
  if (!value) return NaN;
  return Date.parse(value.replace(" ", "T"));
}

function post(m: BoardMessage) {
  return {
    ...m,
    ts: millis(m.ts ?? m.time),
    mentions: m.mentions ?? [],
    control: m.control || (m.kind === "control" ? {} : undefined),
  };
}

function member(m: MemberInfo) {
  return {
    ...m,
    roleWorker: m.role_worker ?? /^(?:narrator|monitor)(?:-\d+)?$/.test(m.name),
    killed: Boolean(m.killed || m.status === "killed"),
    unread: m.unread_count,
    wait_since: m.wait_since_seq || 0,
    replyAsk: m.reply_ask,
    activityKind: m.activity_kind,
    lastPostSeq: m.last_post_seq,
    lastPostTs: millis(m.last_post_ts),
    transcriptMtime: m.transcript_mtime,
  };
}

export function projectSnapshot(s: SwarmPollSnapshot | SwarmUnchanged) {
  const id = s.swarm_id || s.swarm_dir;
  if (s.not_modified) return { unchanged: true, swarm: id, member: s.member, meta: s };
  if (!s.has_swarm) return { swarm: null, member: null };
  if (!id || !s.swarm_dir || !s.members_state || !Array.isArray(s.messages))
    throw new Error("Incomplete snapshot");
  return {
    id,
    swarm: id,
    member: s.member,
    dir: s.swarm_dir,
    title: s.members_state.title,
    etag: s.etag,
    head: s.head_seq,
    delta: s.is_delta,
    messages: s.messages.map(post),
    messagesOffset: s.messages_offset,
    pinnedMessages: s.pinned_messages?.map(post),
    totalMessages: s.total_messages,
    firstPostTs: millis(s.first_post_ts),
    firstUnreadSeq: s.first_unread_seq,
    unseen: s.unseen,
    nonControlCount: s.non_control_count,
    channels: (s.channels ?? s.members_state.channels ?? []).filter((c) => c.name !== "main"),
    channelCounts: s.channel_counts,
    extraPosters: s.extra_posters,
    members: s.members_state.members.map(member),
    rosterKey: s.roster_key,
    viewKey: s.view_key,
    builtinOverview: s.builtin_overview,
    graphTab: s.graph_tab,
    rawTab: s.raw_tab,
    source: s.source,
    systemAttention: s.system_attention ?? [],
    plan: s.plan,
    view: projectOverview(s.view, s.plan ? null : s.overview),
    frames: s.frames ?? [],
    narrator: s.narrator,
    narratorState: s.narrator?.state ?? "absent",
    initial_tab: s.initial_tab,
    initial_replay: s.initial_replay,
    dto: s,
  };
}

export function projectHistory(r: SwarmHistory, id: string) {
  if (r.swarm_id !== id || "stale" in r) return { stale: true };
  if ("not_found" in r) return { notFound: true };
  return { ...r, messages: r.messages.map(post) };
}
