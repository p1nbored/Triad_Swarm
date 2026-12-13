import { closeSync, constants, fstatSync, openSync, readSync, statSync, type Stats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { extractRefs, reconcileControls, wireMessage } from "../../engine/src/board_store";
import { computeMemberBoardView, projectMessages } from "../../engine/src/channels";
import { observer } from "../../engine/src/monitor";
import { safeEvent } from "../../engine/src/privacy";
import type { BoardMessage, MembersDoc, MemberRecord, TranscriptEvent } from "../../engine/src/types";
import type { SwarmFrame } from "./types";

const ANCHOR = 64;
const TAIL_LINES = 1024;
const TAIL_BYTES = 256 * 1024;
const MAX_WINDOW = 2 * 1024 * 1024;
const MAX_TAIL_BYTES = 64 * 1024 * 1024;
const MAX_TRANSCRIPTS = 4096;

// ctime also changes on a same-size overwrite followed by restoration of mtime.
const fileStat = (s: Stats) => ({ mtime: s.mtimeMs, size: s.size, ino: s.ino, ctime: s.ctimeMs });
type FileStat = ReturnType<typeof fileStat>;
const missing = { mtime: 0, size: -1, ino: 0, ctime: 0 };
export function statOf(path: string): FileStat {
  try {
    return fileStat(statSync(path));
  } catch {
    return missing;
  }
}
const statKey = (s: FileStat) => `${s.mtime}:${s.size}:${s.ino}:${s.ctime}`;
function touch<T>(cache: Map<string, T>, path: string, entry: T, limit = Infinity) {
  cache.delete(path);
  cache.set(path, entry);
  if (cache.size > limit) cache.delete(cache.keys().next().value!);
  return entry;
}

interface Cursor {
  readOffset: number;
  headAnchor: Buffer;
  anchor: Buffer;
  remBuf: Buffer;
}
type Chunk = FileStat & Cursor & { completeBuf: Buffer };
function withFile<T>(path: string, read: (fd: number, s: FileStat) => T): T | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = fstatSync(fd);
    return s.isFile() ? read(fd, fileStat(s)) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
function readExact(fd: number, start: number, length: number) {
  const bytes = Buffer.allocUnsafe(length);
  for (let i = 0; i < length;) {
    const n = readSync(fd, bytes, i, length - i, start + i);
    if (!n) throw Error("File changed while reading");
    i += n;
  }
  return bytes;
}

// Read the incomplete line again as bytes, even when a UTF-8 character straddles writes.
function readAppendedTail(path: string, prev?: Pick<FileStat, "size" | "ino"> & Cursor, maxBytes = Infinity) {
  return withFile(path, (fd, s): Chunk | null => {
    const start = prev?.readOffset ?? 0;
    if (
      prev &&
      (s.ino !== prev.ino ||
        s.size <= prev.size ||
        s.size - start > maxBytes ||
        !readExact(fd, 0, prev.headAnchor.length).equals(prev.headAnchor) ||
        !readExact(fd, start - prev.anchor.length, prev.anchor.length).equals(prev.anchor))
    )
      return null;
    const buf = readExact(fd, start, s.size - start);
    if (prev && !buf.subarray(0, prev.remBuf.length).equals(prev.remBuf)) return null;
    const end = buf.lastIndexOf(10) + 1;
    const completeBuf = buf.subarray(0, end);
    const head = prev?.headAnchor ?? Buffer.alloc(0);
    const headAnchor =
      head.length === ANCHOR ? head : Buffer.concat([head, completeBuf.subarray(0, ANCHOR - head.length)]);
    const tail = end >= ANCHOR ? completeBuf : Buffer.concat([prev?.anchor ?? Buffer.alloc(0), completeBuf]);
    return {
      ...s,
      readOffset: start + end,
      headAnchor,
      anchor: Buffer.from(tail.subarray(-ANCHOR)),
      completeBuf,
      remBuf: Buffer.from(buf.subarray(end)),
    };
  });
}

// Decode one line at a time. A cached substring of a whole-file string can retain the entire file.
function* linesOf(buf: Buffer) {
  for (let start = 0; start < buf.length;) {
    const nl = buf.indexOf(10, start);
    const end = nl < 0 ? buf.length : nl;
    const line = buf.toString("utf8", start, end);
    if (line.trim()) yield line;
    start = end + 1;
  }
}

// Legacy control rows can carry just the kind, without a channel mutation payload.
const isControl = (m: BoardMessage) => !!m.control || m.kind === "control";

// Match BoardStore's wire and legacy input. Roster-dependent mentions are projected once below.
function parseBoardLine(line: string): BoardMessage | null {
  try {
    const m = JSON.parse(line);
    if (
      !Number.isSafeInteger(m?.seq) ||
      m.seq < 1 ||
      typeof m.text !== "string" ||
      typeof m.agent !== "string"
    )
      return null;
    const ts = new Date(m.ts ?? String(m.time).replace(" ", "T")).toISOString();
    const control = m.control || undefined;
    return {
      seq: m.seq,
      agent: m.agent,
      text: m.text,
      ts,
      time: m.time ?? wireMessage({ ...m, ts }).time,
      channel: m.channel || "main",
      kind: m.kind ?? (control ? "control" : "post"),
      request_id: m.request_id,
      control,
      refs: isControl(m) ? [] : extractRefs(m.text),
      mentions: [],
    };
  } catch {
    return null;
  }
}

type BoardRead = FileStat & { epoch: number; msgs: BoardMessage[] };
type BoardEntry = BoardRead & Cursor & { completeMsgs: BoardMessage[] };
const boards = new Map<string, BoardEntry>();
let nextEpoch = 0;
function readBoardEntry(path: string): BoardEntry | null {
  const s = statOf(path);
  const hit = boards.get(path);
  if (hit && statKey(s) === statKey(hit)) return touch(boards, path, hit);
  const delta = hit && s.size > hit.size && s.ino === hit.ino ? readAppendedTail(path, hit) : null;
  const chunk = delta ?? (s.size >= 0 ? readAppendedTail(path) : null);
  if (!chunk) {
    boards.delete(path);
    return null;
  }
  const { completeBuf, ...cursor } = chunk;
  const base = delta ? hit : undefined;
  // A provisional last message may change or disappear. Never append it twice.
  const completeMsgs = base?.completeMsgs ?? [];
  for (const line of linesOf(completeBuf)) {
    const msg = parseBoardLine(line);
    if (msg) completeMsgs.push(msg);
  }
  const provisional = cursor.remBuf.length ? parseBoardLine(cursor.remBuf.toString("utf8")) : null;
  const msgs = provisional ? completeMsgs.concat(provisional) : completeMsgs;
  const epoch = base && !base.remBuf.length ? base.epoch : ++nextEpoch;
  return touch(boards, path, { ...cursor, msgs, completeMsgs, epoch }, 256);
}

export function readBoardCached(path: string, { completeOnly = false } = {}): BoardRead {
  const entry = readBoardEntry(path);
  if (!entry) return { ...missing, msgs: [], epoch: 0 };
  return completeOnly && entry.msgs !== entry.completeMsgs ? { ...entry, msgs: entry.completeMsgs } : entry;
}

type Summarize<T> = (
  lines: string[],
  total: number,
  mtime: number,
  partial: boolean,
  provisional: boolean,
) => T | null;
type Slim<T> = Omit<FileStat, "ctime"> & { key: string; summary: T | null };
type Tail<T> = Slim<T> & Cursor & { tailLines: string[]; completeCount: number; isPartial: boolean };
type Transcript<T> = Slim<T> | Tail<T>;
const transcripts = new Map<string, Transcript<unknown>>();
const tailCosts = new Map<string, number>();
let tailBytes = 0;
export const NO_TRANSCRIPT = { key: "-", summary: null };

function slim<T>({ key, size, mtime, ino, summary }: Slim<T>): Slim<T> {
  return { key, size, mtime, ino, summary };
}
function forgetTail(path: string) {
  tailBytes -= tailCosts.get(path) ?? 0;
  tailCosts.delete(path);
}
function storeTranscript<T>(path: string, entry: Tail<T>, budget: number, retain: boolean): Transcript<T> {
  forgetTail(path);
  const cost = retain ? entry.tailLines.reduce((n, line) => n + line.length * 2, entry.remBuf.length) : 0;
  const stored = cost && cost <= budget ? entry : slim(entry);
  if (stored === entry) {
    tailBytes += cost;
    tailCosts.set(path, cost);
  }
  touch(transcripts, path, stored);
  if (transcripts.size > MAX_TRANSCRIPTS) {
    const oldest = transcripts.keys().next().value!;
    forgetTail(oldest);
    transcripts.delete(oldest);
  }
  while (tailBytes > budget) {
    const oldest = tailCosts.keys().next().value!;
    forgetTail(oldest);
    transcripts.set(oldest, slim(transcripts.get(oldest)!));
  }
  return stored;
}

function summarizeChunk<T>(chunk: Chunk, summarize: Summarize<T>, hit?: Tail<T>): Tail<T> | null {
  const { completeBuf, ...cursor } = chunk;
  const added = Array.from(linesOf(completeBuf));
  const completeCount = (hit?.completeCount ?? 0) + added.length;
  const complete = hit ? hit.tailLines.concat(added).slice(-TAIL_LINES) : added;
  const rem = cursor.remBuf.toString("utf8");
  const lines = rem.trim() ? complete.concat(rem) : complete;
  const summary = summarize(
    lines,
    completeCount + (lines.length - complete.length),
    cursor.mtime,
    !!hit && (hit.isPartial || completeCount > complete.length),
    lines !== complete,
  );
  if (hit && summary == null) return null;
  return {
    ...cursor,
    key: statKey(chunk),
    summary,
    completeCount,
    tailLines: complete.slice(-TAIL_LINES),
    isPartial: !!hit?.isPartial || completeCount > TAIL_LINES,
  };
}

// Native indexes start at 0. Triad starts at 1 and may prepend unindexed setup
// events. Convert the first numbered event to its zero-based JSONL position.
function indexOffset(head: Buffer) {
  let position = 0;
  for (const line of linesOf(head)) {
    try {
      const index = JSON.parse(line)?.step_index;
      if (index === 0 || index === 1) return position - index;
      if (Number.isFinite(index)) break;
    } catch {
      // The last line of this bounded prefix may be incomplete.
    }
    position++;
  }
  return 0;
}

// A missing step_index requires a complete count. A missing turn boundary can be
// resolved by doubling the window. Discard the first, potentially split, line.
function readTranscriptTailFromEOF<T>(path: string, summarize: Summarize<T>) {
  return withFile(path, (fd, s): Tail<T> | null => {
    if (s.size <= TAIL_BYTES) return null;
    const head = readExact(fd, 0, 64 * 1024);
    const offset = indexOffset(head);
    for (let size = TAIL_BYTES; size < s.size && size <= MAX_WINDOW; size *= 2) {
      const buf = readExact(fd, s.size - size, size);
      const first = buf.indexOf(10);
      const end = buf.lastIndexOf(10) + 1;
      if (first < 0 || end <= first + 1) continue;
      const lines = Array.from(linesOf(buf.subarray(first + 1, end)));
      if (!lines.length) continue;
      const rem = buf.toString("utf8", end);
      const work = rem.trim() ? lines.concat(rem) : lines;
      let count = 0;
      for (let i = work.length - 1; i >= 0; i--) {
        let step;
        try {
          step = JSON.parse(work[i]);
        } catch {
          continue;
        }
        if (!step || typeof step !== "object") continue;
        if (!Number.isFinite(step.step_index) || step.step_index + offset < i) return null;
        count = Math.floor(step.step_index) + offset + work.length - i;
        break;
      }
      if (!count) continue;
      const summary = summarize(work, count, s.mtime, true, work !== lines);
      if (summary == null) continue;
      const readOffset = s.size - size + end;
      const n = Math.min(ANCHOR, readOffset);
      return {
        ...s,
        key: statKey(s),
        readOffset,
        summary,
        headAnchor: Buffer.from(head.subarray(0, n)),
        anchor: readExact(fd, readOffset - n, n),
        remBuf: Buffer.from(buf.subarray(end)),
        tailLines: lines.slice(-TAIL_LINES),
        completeCount: count - (work.length - lines.length),
        isPartial: true,
      };
    }
    return null;
  });
}

export function readTranscriptCached<T>(
  path: string,
  summarizeLines: Summarize<T>,
  { retainTail = true, maxTailBytes = MAX_TAIL_BYTES } = {},
) {
  const budget = maxTailBytes >= 0 ? Math.min(MAX_TAIL_BYTES, maxTailBytes) : MAX_TAIL_BYTES;
  const s = statOf(path);
  const hit = transcripts.get(path) as Transcript<T> | undefined;
  if (hit && hit.key === statKey(s)) {
    if (!retainTail && "tailLines" in hit) {
      forgetTail(path);
      const record = slim(hit);
      touch(transcripts, path, record);
      return record;
    }
    if (tailCosts.has(path)) touch(tailCosts, path, tailCosts.get(path)!);
    touch(transcripts, path, hit);
    return hit;
  }
  const prev = hit && "tailLines" in hit && s.ino === hit.ino && s.size > hit.size ? hit : undefined;
  const append = (limit: number) => {
    const chunk = prev && readAppendedTail(path, prev, limit);
    return chunk ? summarizeChunk(chunk, summarizeLines, prev) : null;
  };
  const large = prev && s.size - prev.readOffset > TAIL_BYTES;
  let entry = prev && !large ? append(TAIL_BYTES) : null;
  if (!entry && s.size > TAIL_BYTES) entry = readTranscriptTailFromEOF(path, summarizeLines);
  if (!entry && large) entry = append(Infinity); // Large append without step_index.
  if (!entry && s.size >= 0) {
    const full = readAppendedTail(path);
    if (full) entry = summarizeChunk(full, summarizeLines);
  }
  if (entry) return storeTranscript(path, entry, budget, retainTail);
  forgetTail(path);
  transcripts.delete(path);
  return NO_TRANSCRIPT;
}

// The open member drawer polls from the end of the last page. Keep only its
// verified byte cursor and count of valid events. Unlike the activity summary,
// the drawer cannot infer event offsets from step_index (forks, malformed rows).
const drawerCursors = new Map<string, FileStat & Cursor & { total: number }>();
export function readTranscriptPage(path: string, since: number, limit?: number) {
  const s = statOf(path);
  const hit = drawerCursors.get(path);
  if (s.size < 0) {
    drawerCursors.delete(path);
    return { events: [], offset: 0, total: 0 };
  }
  const prev = hit && since >= hit.total ? hit : undefined;
  if (prev && statKey(prev) === statKey(s)) return { events: [], offset: prev.total, total: prev.total };
  const append = prev && s.size > prev.size && s.ino === prev.ino ? readAppendedTail(path, prev) : null;
  const chunk = append ?? readAppendedTail(path);
  if (!chunk) throw Error("Transcript unavailable");
  const { completeBuf, ...cursor } = chunk;
  const base = append ? prev!.total : 0;
  const rows: TranscriptEvent[] = [];
  for (const line of linesOf(completeBuf)) {
    try {
      rows.push(safeEvent(JSON.parse(line)));
    } catch {
      // Match the engine reader: malformed lines do not occupy a cursor.
    }
  }
  const total = base + rows.length;
  if (cursor.remBuf.length <= 65536) touch(drawerCursors, path, { ...cursor, total }, 64);
  else drawerCursors.delete(path);
  const offset = since < 0 ? Math.max(0, total + since) : Math.min(total, since);
  const start = offset - base;
  return { events: rows.slice(start, limit === undefined ? undefined : start + limit), total, offset };
}

export function postedFrames(doc: MembersDoc, rows: BoardMessage[], frames = new Map<string, SwarmFrame>()) {
  for (const p of rows) {
    const m = doc.members[p.agent];
    if (
      !m ||
      !["worker", "helper"].includes(m.role) ||
      observer(p.agent) ||
      isControl(p) ||
      p.kind === "brief"
    )
      continue;
    for (const g of p.text.matchAll(
      /^\s*(?:[-*]\s*)?screenshot:\s*\x60?(\/[^\s\x60|]+\.(?:png|jpe?g|webp))\x60?\s*(?:\|\s*(.+?))?\s*$/gim,
    )) {
      frames.delete(g[1]);
      frames.set(g[1], {
        path: g[1],
        caption: (g[2] ?? "").slice(0, 80),
        seq: p.seq,
        agent: p.agent,
        ts: p.ts,
      });
      if (frames.size > 24) frames.delete(frames.keys().next().value!);
    }
  }
  return [...frames.values()];
}

type MemberStats = {
  channels?: string[] | null;
  eligible: number[];
  posts: number;
  last?: BoardMessage;
};
type Edge = { from: string; to: string; count: number; direct: number; viaAll: number };
const derivedBoards = new Map<string, DerivedBoard>();
// Epochs are local to this process. Do not accept another process's offsets by accident.
const generation = randomUUID();

function emptyBoard(dir: string, boardEpoch: number, rosterKey: string, doc: MembersDoc) {
  const members = new Map<string, MemberStats>();
  for (const [name, m] of Object.entries(doc.members))
    members.set(name, { channels: m.channels, eligible: [], posts: 0 });
  return {
    fullKey: "",
    boardEpoch,
    rosterKey,
    members,
    channels: doc.channels,
    rosterToken: createHash("sha256")
      .update(JSON.stringify([generation, dir, boardEpoch, rosterKey]))
      .digest("hex"),
    messages: [] as BoardMessage[],
    edges: new Map<string, Edge>(),
    unseen: [] as number[],
    index: new Map<number, number>(),
    monotone: true,
    lastControl: 0,
    channelCounts: new Map<string, number>(),
    extraPosters: new Set<string>(),
    nonControlCount: 0,
    firstPostTs: undefined as string | undefined,
    pins: new Set<number>(),
    latest: new Map<string, number>(),
    pinned: undefined as { key: string; rows: BoardMessage[] } | undefined,
    frameMap: new Map<string, SwarmFrame>(),
    posted: [] as SwarmFrame[],
  };
}
export type DerivedBoard = ReturnType<typeof emptyBoard>;

function indexMessages(out: DerivedBoard, doc: MembersDoc, rows: BoardMessage[], replayVisibility: boolean) {
  out.pinned = undefined;
  const names = [...out.members.keys()];
  const isObserver = (name: string) =>
    observer(name) || ["monitor", "narrator"].includes(doc.members[name]?.role);
  for (const p of rows) {
    const i = out.messages.length;
    if (i && out.messages[i - 1].seq >= p.seq) out.monotone = false;
    out.index.set(p.seq, i);
    out.messages.push(p);
    out.channelCounts.set(p.channel, (out.channelCounts.get(p.channel) ?? 0) + 1);
    if (isControl(p)) {
      if (!p.control) Object.assign(p, { mentions: [], all: false, channel_mentions: [], via_channel: [] });
      out.lastControl = i + 1;
      continue;
    }
    out.nonControlCount++;
    if (out.nonControlCount === 1) {
      out.firstPostTs = p.ts;
      out.pins.add(p.seq);
    }
    if (p.kind === "brief" || /\[stall\]/i.test(p.text)) out.pins.add(p.seq);
    for (const ref of p.refs) out.pins.add(ref);
    out.latest.set(p.agent, p.seq);
    const direct = new Set([...p.mentions, ...(p.via_channel ?? [])]);
    for (const n of direct) out.latest.set("to:" + n, p.seq);
    if (p.all && !isObserver(p.agent)) out.latest.set("to:all", p.seq);
    const member = out.members.get(p.agent);
    if (member) {
      member.posts++;
      member.last = p;
    } else out.extraPosters.add(p.agent);
    if (!replayVisibility) for (const [name, m] of out.members) if (name !== p.agent) m.eligible.push(p.seq);
    if (isObserver(p.agent)) continue;
    for (const to of p.all ? names : direct) {
      if (to === p.agent || isObserver(to)) continue;
      const key = p.agent + "\0" + to;
      const edge = out.edges.get(key) ?? { from: p.agent, to, count: 0, direct: 0, viaAll: 0 };
      edge.count++;
      if (direct.has(to)) edge.direct++;
      else edge.viaAll++;
      out.edges.set(key, edge);
    }
  }
  if (replayVisibility) {
    for (const [name, m] of out.members) {
      // Store eligibility independently of read cursors. A cursor update cannot change delivery history.
      const viewer = { role: doc.members[name].role, channels: m.channels, last_read_seq: 0 };
      const view = computeMemberBoardView(name, viewer, out.messages, out.channels);
      m.eligible = view.unread.map((p) => p.seq);
      if (name === "coordinator") {
        const visible = new Set(view.visible.map((p) => p.seq));
        out.unseen = out.messages.filter((p) => !visible.has(p.seq)).map((p) => p.seq);
      }
    }
  }
  out.posted = postedFrames(doc, rows, out.frameMap);
}

export function computeDerivedBoard(dir: string, board: BoardRead, doc: MembersDoc): DerivedBoard {
  const rosterKey = JSON.stringify(
    Object.entries(doc.members).map(([name, m]) => [name, m.role, m.channels, m.killed]),
  );
  const fullKey = `${statKey(board)}\0${board.epoch}\0${rosterKey}`;
  const prev = derivedBoards.get(dir);
  const sameShape = prev && prev.boardEpoch === board.epoch && prev.rosterKey === rosterKey;
  const start = prev?.messages.length ?? 0;
  const hit = prev?.fullKey === fullKey && start === board.msgs.length;
  const tail =
    sameShape && !prev.channels.length && board.msgs.length > start ? board.msgs.slice(start) : null;
  let out: DerivedBoard;
  if (prev && (hit || tail?.every((p) => p.channel === "main" && !isControl(p) && !p.text.includes("@#")))) {
    out = prev;
    doc.channels = out.channels;
    for (const [name, m] of out.members) doc.members[name].channels = m.channels;
    if (tail) indexMessages(out, doc, projectMessages(doc.members, tail), false);
  } else {
    reconcileControls(doc, board.msgs);
    out = emptyBoard(dir, board.epoch, rosterKey, doc);
    const replay = doc.channels.length > 0 || board.msgs.some((p) => p.channel !== "main" || isControl(p));
    indexMessages(out, doc, projectMessages(doc.members, board.msgs), replay);
  }
  out.fullKey = fullKey;
  return touch(derivedBoards, dir, out, 64);
}

function lowerBound(seqs: number[], target: number) {
  let lo = 0,
    hi = seqs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (seqs[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
export function unreadFor(board: DerivedBoard, name: string, member: MemberRecord) {
  const seqs = board.members.get(name)!.eligible;
  const cursor = member.last_read_seq ?? 0;
  const read = new Set(member.read_seqs);
  if (!board.monotone) {
    const unread = seqs.filter((s) => s > cursor && !read.has(s));
    return { count: unread.length, first: unread[0] };
  }
  let i = cursor ? lowerBound(seqs, cursor + 1) : 0;
  let count = seqs.length - i;
  for (const seq of read) if (seq > cursor && seqs[lowerBound(seqs, seq)] === seq) count--;
  while (i < seqs.length && read.has(seqs[i])) i++;
  return { count, first: seqs[i] };
}

export function pinnedMessages(board: DerivedBoard, offset: number, frames: SwarmFrame[], attention?: unknown) {
  if (!offset) return [];
  const seqs = frames.map((f) => f.seq);
  // The narrator can change links without posting. Keep omitted attention
  // citations and Board actions available for the overview and Hive cards.
  const cite = (seq: unknown) => {
    if (typeof seq === "string" && /^\d+$/.test(seq)) seq = Number(seq);
    if (typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0) seqs.push(seq);
  };
  if (Array.isArray(attention)) for (const item of attention) {
    if (Array.isArray(item?.refs)) for (const ref of item.refs) cite(ref?.seq);
    if (Array.isArray(item?.actions))
      for (const action of item.actions) if (action?.type === "board_post") cite(action.target);
  }
  const key = JSON.stringify([offset, seqs]);
  if (board.pinned?.key === key) return board.pinned.rows;
  const pins = new Set([...board.pins, ...board.latest.values(), ...seqs]);
  const selected = board.monotone
    ? [...pins]
        .sort((a, b) => a - b)
        .flatMap((seq) => {
          const i = board.index.get(seq);
          return i !== undefined && i < offset ? [board.messages[i]] : [];
        })
    : board.messages.slice(0, offset).filter((p) => pins.has(p.seq));
  const rows = selected.map((p) => (/\[stall\]/i.test(p.text) ? p : { ...p, text: p.text.slice(0, 2048) }));
  board.pinned = { key, rows };
  return rows;
}
