import type {
  BoardMessage,
  MemberInfo,
  SwarmHistory,
  SwarmPollSnapshot,
  SwarmTarget,
  SwarmUnchanged,
} from "./types";
import { projectOverview } from "./render_overview";

// The host keeps its permanent board identity while a named agent leads.
// Use role and retirement state, never a name alone (including legacy runs).
export function coordinator<T extends Pick<MemberInfo, "role" | "name" | "killed" | "status">>(members: T[]) {
  const live = (m: T) => m.role === "coordinator" && !m.killed && m.status !== "killed";
  return members.find((m) => m.name !== "coordinator" && live(m)) ??
    members.find((m) => m.name === "coordinator" && live(m));
}

export const donePost = (text: string) =>
  /^(@[A-Za-z0-9_-]+[\s,:–—-]*)*(?:\*\*|\*|`|_)?\[done\]/i.test(text.trim());

// A host may reopen the same iframe for a different run. A delayed result
// must not replace an explicit target. The scoped poll remains authoritative
// if the server canonicalized a relative path.
export function openerTarget(request: SwarmTarget, snapshot?: SwarmPollSnapshot): SwarmTarget | null {
  const { workspace_dir, swarm_dir, swarm_id } = request;
  if (snapshot?.has_swarm) {
    if (swarm_id && swarm_id !== snapshot.swarm_id) return null;
    if (swarm_dir && swarm_dir !== snapshot.swarm_dir) return null;
    if (workspace_dir && workspace_dir !== snapshot.workspace) return null;
    // A result-only opener has no tool arguments to carry the run on later
    // polls. Pin it instead of following another conversation's binding.
    if (snapshot.swarm_dir) return { swarm_dir: snapshot.swarm_dir };
  }
  return { workspace_dir, swarm_dir, swarm_id };
}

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
  const narrator = s.narrator;
  const observer = narrator && s.members_state.members.find((m) => m.name === narrator.name);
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
    narrator: narrator && {
      ...narrator,
      transcriptMtime: narrator.transcript_mtime ?? observer?.transcript_mtime,
      conversation_id: narrator.conversation_id ?? observer?.conversation_id,
      reason: narrator.reason ?? observer?.failure?.kind,
      detail: narrator.detail ?? observer?.failure?.text,
    },
    narratorState: narrator?.state ?? "absent",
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
