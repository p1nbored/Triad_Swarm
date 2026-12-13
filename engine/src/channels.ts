import type { BoardMessage, ChannelControl, ChannelInfo, MemberRecord } from "./types";

/**
 * Native Swarm mentions, @#channel addressing, channel control log replay,
 * per-member visibility (`Sees`), and `wake_mode` wakeup matching.
 *
 * Faithfully mirrors Antigravity's native swarm board semantics
 * (`board/mentions.go`, `board/channel_mentions.go`, `board.ChannelsAt`,
 * and `board.Member.Sees`).
 */

export const MAIN_CHANNEL = "main";
export const ALL_CHANNELS = "*";

const NAME_RUNE = /[\p{L}\p{Nd}_-]/u;
const CHANNEL_NAME_RE = /^[a-z][a-z0-9-]{0,23}$/;
const RESERVED_CHANNELS = new Set(["main", "all", "here"]);
const ALL_CHANNELS_BY_ROLE = new Set(["coordinator", "lead", "narrator", "monitor"]);
const ROLE_WORKER_NAME = /^(?:narrator|monitor)(?:-\d+)?$/i;

function prevRune(str: string, index: number): string {
  if (index <= 0) return "";
  const chars = [...str.slice(Math.max(0, index - 2), index)];
  return chars[chars.length - 1] ?? "";
}

function namedToken(lowerText: string, lowerName: string): boolean {
  if (!lowerName) return false;
  for (let i = lowerText.indexOf("@"); i >= 0; i = lowerText.indexOf("@", i + 1)) {
    if (i > 0 && NAME_RUNE.test(prevRune(lowerText, i))) continue;
    if (!lowerText.startsWith(lowerName, i + 1)) continue;
    const j = i + 1 + lowerName.length;
    if (j >= lowerText.length) return true;
    const cp = lowerText.codePointAt(j);
    if (cp === undefined || !NAME_RUNE.test(String.fromCodePoint(cp))) return true;
  }
  return false;
}

export function isNamedInText(lowerText: string, lowerMemberName: string): boolean {
  if (namedToken(lowerText, lowerMemberName)) return true;
  // Numbered shard group match: `@worker` calls on `worker-1..worker-N`
  const shard = lowerMemberName.match(/^(.+)-\d+$/);
  return shard ? namedToken(lowerText, shard[1]) : false;
}

export function mentionsOfRoster(text: string, rosterNames: string[]): { mentions: string[]; all: boolean } {
  const lower = String(text || "").toLowerCase();
  return {
    mentions: rosterNames.filter((n) => isNamedInText(lower, n.toLowerCase())),
    all: namedToken(lower, "all"),
  };
}

export function mentionsMember(text: string, memberName: string): boolean {
  const lower = String(text || "").toLowerCase();
  return isNamedInText(lower, memberName.toLowerCase()) || namedToken(lower, "all");
}

export function extractChannelMentions(text: string): string[] {
  const lower = String(text || "").toLowerCase();
  const out: string[] = [];
  for (let i = lower.indexOf("@#"); i >= 0; i = lower.indexOf("@#", i + 1)) {
    if (i > 0 && NAME_RUNE.test(prevRune(lower, i))) continue;
    let j = i + 2;
    while (j < lower.length) {
      const cp = lower.codePointAt(j);
      if (cp === undefined) break;
      const r = String.fromCodePoint(cp);
      if (!NAME_RUNE.test(r)) break;
      j += r.length;
    }
    const name = lower.slice(i + 2, j);
    if (
      (name === MAIN_CHANNEL || (CHANNEL_NAME_RE.test(name) && !RESERVED_CHANNELS.has(name))) &&
      !out.includes(name)
    ) {
      out.push(name);
    }
  }
  return out;
}

export function validateChannelName(name: string): string {
  const clean = name;
  if (!CHANNEL_NAME_RE.test(clean) || RESERVED_CHANNELS.has(clean)) {
    throw new Error(
      `Invalid channel name "${name}": must match /^[a-z][a-z0-9-]{0,23}$/ and cannot be main, all, or here.`,
    );
  }
  return clean;
}

export function channelOfMessage(msg: Pick<BoardMessage, "channel">): string {
  return typeof msg.channel === "string" && msg.channel ? msg.channel : MAIN_CHANNEL;
}

export function controlOfMessage(msg: Pick<BoardMessage, "control">): ChannelControl | null {
  return msg.control && typeof msg.control === "object" && !Array.isArray(msg.control) ? msg.control : null;
}

export function effectiveChannels(
  role: string | undefined,
  storedSet: string[] | null | undefined,
  memberName: string,
): string[] {
  if (Array.isArray(storedSet)) return storedSet;
  if (role && ALL_CHANNELS_BY_ROLE.has(role)) return [ALL_CHANNELS];
  if ((!role || role === "worker") && ROLE_WORKER_NAME.test(memberName)) return [ALL_CHANNELS];
  return [];
}

function touchesMember(msg: BoardMessage, name: string): boolean {
  const c = controlOfMessage(msg);
  return Boolean(
    c &&
    (c.op === "subscribe" || c.op === "unsubscribe") &&
    Array.isArray(c.members) &&
    c.members.includes(name),
  );
}

function storedSetFromMap(map: Record<string, string[] | null> | undefined, name: string): string[] | null {
  if (!map || typeof map !== "object") return null;
  const val = map[name];
  return Array.isArray(val) ? val : null;
}

export function channelsAtEachMessage(
  memberName: string,
  currentStored: string[] | null | undefined,
  msgs: BoardMessage[],
): Array<string[] | null> {
  let set: string[] | null = Array.isArray(currentStored) ? currentStored : null;
  const first = msgs.find((m) => touchesMember(m, memberName));
  if (first) set = storedSetFromMap(controlOfMessage(first)?.prev, memberName);
  return msgs.map((m) => {
    if (touchesMember(m, memberName)) {
      set = storedSetFromMap(controlOfMessage(m)?.next, memberName);
    }
    return set;
  });
}

export function buildChannelRegistry(msgs: BoardMessage[]): ChannelInfo[] {
  const byName = new Map<string, ChannelInfo>();
  for (const m of msgs) {
    const c = controlOfMessage(m);
    if (c && typeof c.channel === "string" && c.channel) {
      if (c.op === "create" && !byName.has(c.channel)) {
        byName.set(c.channel, {
          name: c.channel,
          topic: typeof c.topic === "string" ? c.topic : "",
          created_by: m.agent || "system",
          archived: false,
        });
      } else if (c.op === "archive") {
        const existing = byName.get(c.channel) ?? {
          name: c.channel,
          topic: "",
          created_by: m.agent || "system",
          archived: false,
        };
        existing.archived = true;
        byName.set(c.channel, existing);
      }
      continue;
    }
  }
  return Array.from(byName.values());
}

export function activeChannelsAtEachMessage(
  registry: ChannelInfo[],
  msgs: BoardMessage[],
): Array<((ch: string) => boolean) | null> {
  const regMap = new Map(registry.map((c) => [c.name, c]));
  if (regMap.size === 0) return msgs.map(() => null);

  const createdSeq = new Map<string, number>();
  const archivedSeq = new Map<string, number>();
  for (const m of msgs) {
    const c = controlOfMessage(m);
    const channel = channelOfMessage(m);
    if (!createdSeq.has(channel)) createdSeq.set(channel, m.seq);
    if (c?.op === "create") createdSeq.set(c.channel, m.seq);
    if (c?.op === "archive") archivedSeq.set(c.channel, m.seq);
  }

  return msgs.map((m) => (ch: string) => {
    const info = regMap.get(ch);
    if (!info) return false;
    const cSeq = createdSeq.get(ch);
    if (cSeq !== undefined && m.seq < cSeq) return false;
    if (info.archived) {
      const aSeq = archivedSeq.get(ch);
      return aSeq !== undefined && m.seq < aSeq;
    }
    return true;
  });
}

export function mentionsMemberInContext(
  text: string,
  memberName: string,
  effSet: string[],
  isActiveChannel: ((ch: string) => boolean) | null,
): boolean {
  if (mentionsMember(text, memberName)) return true;
  const channels = extractChannelMentions(text);

  if (!isActiveChannel) return false;
  const seesAll = effSet.includes(ALL_CHANNELS);
  return channels.some(
    (ch) => ch !== MAIN_CHANNEL && (seesAll || effSet.includes(ch)) && isActiveChannel(ch),
  );
}

export function memberSeesMessage(
  memberName: string,
  effSet: string[],
  msg: BoardMessage,
  isActiveChannel: ((ch: string) => boolean) | null,
): boolean {
  const ch = channelOfMessage(msg);
  if (ch === MAIN_CHANNEL || msg.agent === memberName) return true;
  if (effSet.includes(ALL_CHANNELS) || effSet.includes(ch)) return true;
  return mentionsMemberInContext(msg.text, memberName, effSet, isActiveChannel);
}

export function countsAsUnread(msg: BoardMessage): boolean {
  return !controlOfMessage(msg) && msg.kind !== "control";
}

export function computeMemberBoardView(
  memberName: string,
  member: Pick<MemberRecord, "role" | "channels" | "last_read_seq" | "read_seqs">,
  msgs: BoardMessage[],
  registry = buildChannelRegistry(msgs),
): {
  visible: BoardMessage[];
  unread: BoardMessage[];
  unreadCount: number;
  registry: ChannelInfo[];
} {
  const sets = channelsAtEachMessage(memberName, member.channels, msgs);
  const active = activeChannelsAtEachMessage(registry, msgs);
  const lastRead = member.last_read_seq ?? 0;
  const read = new Set(member.read_seqs);

  const visible: BoardMessage[] = [];
  const unread: BoardMessage[] = [];

  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i];
    const eff = effectiveChannels(member.role, sets[i], memberName);
    if (!memberSeesMessage(memberName, eff, m, active[i])) continue;
    visible.push(m);
    if (m.seq > lastRead && !read.has(m.seq) && countsAsUnread(m) && m.agent !== memberName) {
      unread.push(m);
    }
  }

  return { visible, unread, unreadCount: unread.length, registry };
}

/**
 * Determines whether a single board message should wake `memberName` out of
 * `waiting` (`swarm_wait`), honoring `wake_mode` ("mentions" vs "anything"),
 * `@name`, shard-prefix `@<prefix>`, `@all`, and `@#<channel>`.
 */
export function messageWakesMember(
  memberName: string,
  member: Pick<MemberRecord, "role" | "status" | "wake_mode" | "channels" | "quota_paused_at">,
  msg: BoardMessage,
  registry: ChannelInfo[],
): boolean {
  if (member.status === "killed") return false;
  if (msg.agent === memberName) return false;
  if (!countsAsUnread(msg) || msg.kind === "system") return false;

  const eff = effectiveChannels(member.role, member.channels, memberName);
  const isActive = (ch: string): boolean => {
    const found = registry.find((r) => r.name === ch);
    return Boolean(found && !found.archived);
  };

  if (member.wake_mode === "anything" || member.quota_paused_at !== undefined) {
    return memberSeesMessage(memberName, eff, msg, isActive);
  }
  return mentionsMemberInContext(msg.text, memberName, eff, isActive);
}

// Replay subscriptions and channel lifetimes at the message, including when offline.
export function inbox(name: string, m: MemberRecord, all: BoardMessage[]) {
  if (!all.length || m.last_read_seq >= all[all.length - 1].seq || m.killed)
    return { unread: [], waking: [] };
  const view = computeMemberBoardView(name, m, all);
  const sets = channelsAtEachMessage(name, m.channels, all);
  const activeAt = activeChannelsAtEachMessage(view.registry, all);
  const indices = new Map(all.map((msg, i) => [msg.seq, i]));
  const waking = view.unread.filter((msg) => {
    // An unsuccessful claim leaves its entire delta unread. Only a newer
    // qualifying post may trigger another attempt to deliver that delta.
    if (msg.kind === "system" || msg.seq <= (m.retry_after_seq ?? 0)) return false;
    if (m.quota_paused_at !== undefined) return msg.seq > m.quota_paused_at;
    if (m.wake_mode === "anything") return true;
    const i = indices.get(msg.seq)!;
    return mentionsMemberInContext(msg.text, name, effectiveChannels(m.role, sets[i], name), activeAt[i]);
  });
  return { unread: view.unread, waking };
}

export function projectMessages(members: Record<string, MemberRecord>, all: BoardMessage[]) {
  const active = activeChannelsAtEachMessage(buildChannelRegistry(all), all);
  const names = Object.keys(members);
  const sets = new Map(names.map((name) => [name, channelsAtEachMessage(name, members[name].channels, all)]));
  return all.map((msg, i) => {
    const { mentions, all: broadcast } = mentionsOfRoster(msg.control ? "" : msg.text, names);
    const channel_mentions = extractChannelMentions(msg.control ? "" : msg.text).filter(
      (c) => c !== "main" && active[i]?.(c),
    );
    const via_channel = names.filter(
      (n) =>
        n !== msg.agent &&
        !mentions.includes(n) &&
        channel_mentions.some((c) => {
          const cs = effectiveChannels(members[n].role, sets.get(n)![i], n);
          return cs.includes("*") || cs.includes(c);
        }),
    );
    return { ...msg, mentions, all: broadcast, channel_mentions, via_channel };
  });
}
