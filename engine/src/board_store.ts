import { appendFileSync, closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { extractChannelMentions, mentionsOfRoster } from "./channels";
import { atomicWriteJson, ensureDir, nowIso, readJson, sleep, truncate, withFileLock } from "./fsx";
import type {
  AttentionAlert,
  BoardMessage,
  ChannelControl,
  ChannelInfo,
  MemberRecord,
  MembersDoc,
  PhaseInfo,
  Tier,
  ViewDoc,
  WorkstreamCard,
} from "./types";

/**
 * Board store for the Section 4.2 file state bus:
 *
 *  - `BoardStore`     lock-safe, append-only board.jsonl writer
 *  - `CursorTracker`  the four cursors over that log (see below)
 *  - `MembersEmitter` / `ViewEmitter`  atomic write-replace projections
 *  - `QUOTA_RE` + `QuotaWatchdog`      429 / rate-limit pause and resume
 */

// ---------------------------------------------------------------- board.jsonl

const MAX_POST_CHARS = 6000;
const TAIL_WINDOW = 64 * 1024;
const MENTION_RE = /(?:^|[^\w@/])@([A-Za-z][A-Za-z0-9_-]*)/g;
const REF_RE = /(?:^|[^\w&])#(\d{1,7})\b/g;

export interface PostInput {
  agent: string;
  role?: string;
  model?: string;
  text: string;
  mentions?: string[];
  refs?: number[];
  channel?: string;
  kind?: BoardMessage["kind"];
  control?: ChannelControl | null;
  rosterNames?: string[];
}

export function extractMentions(text: string): string[] {
  return Array.from(new Set(Array.from(text.matchAll(MENTION_RE), (m) => m[1])));
}

export function extractRefs(text: string): number[] {
  return Array.from(new Set(Array.from(text.matchAll(REF_RE), (m) => Number(m[1]))));
}

function parseBoardLine(line: string, fallbackSeq: number): BoardMessage | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed) as Partial<BoardMessage> & { message?: string };
    return {
      seq: typeof obj.seq === "number" && Number.isFinite(obj.seq) ? obj.seq : fallbackSeq,
      ts: typeof obj.ts === "string" ? obj.ts : nowIso(),
      agent: typeof obj.agent === "string" ? obj.agent : "system",
      role: typeof obj.role === "string" ? obj.role : undefined,
      model: typeof obj.model === "string" ? obj.model : undefined,
      text: typeof obj.text === "string" ? obj.text : String(obj.message ?? ""),
      mentions: Array.isArray(obj.mentions) ? obj.mentions.filter((m): m is string => typeof m === "string") : [],
      ...(Array.isArray(obj.channel_mentions)
        ? { channel_mentions: obj.channel_mentions.filter((m): m is string => typeof m === "string") }
        : {}),
      ...(typeof obj.all === "boolean" ? { all: obj.all } : {}),
      refs: Array.isArray(obj.refs) ? obj.refs.filter((r): r is number => typeof r === "number") : [],
      channel: typeof obj.channel === "string" && obj.channel ? obj.channel : "main",
      kind: obj.kind,
      ...(obj.control && typeof obj.control === "object" ? { control: obj.control as ChannelControl } : {}),
    };
  } catch {
    return null; // torn line from a writer that does not take the lock
  }
}

export class BoardStore {
  readonly file: string;
  private readonly lockDir: string;

  constructor(runDir: string) {
    ensureDir(runDir);
    this.file = join(runDir, "board.jsonl");
    this.lockDir = join(runDir, "board.jsonl.lock");
  }

  /**
   * Appends one post. The sequence number is taken from the file's real tail
   * while holding the lock, so several engine processes (supervisor,
   * `intervene`) and agy-server's own appends cannot hand out duplicates.
   */
  append(input: PostInput): BoardMessage {
    return withFileLock(this.lockDir, () => {
      const { lastSeq, endsWithNewline } = this.tailInfo();
      const text = truncate(input.text, MAX_POST_CHARS);
      const rosterParsed = input.rosterNames ? mentionsOfRoster(text, input.rosterNames) : null;
      const rawMentions = extractMentions(text).filter((m) => m.toLowerCase() !== "all");
      const allFlag = rosterParsed ? rosterParsed.all : /(?:^|[^\w@/])@all\b/i.test(text);
      const chMentions = extractChannelMentions(text);
      const mergedMentions = Array.from(
        new Set([...(input.mentions ?? []), ...(rosterParsed ? rosterParsed.mentions : []), ...rawMentions])
      );
      const message: BoardMessage = {
        seq: lastSeq + 1,
        ts: nowIso(),
        agent: input.agent,
        role: input.role,
        model: input.model,
        text,
        mentions: mergedMentions,
        ...(chMentions.length > 0 ? { channel_mentions: chMentions } : {}),
        ...(allFlag ? { all: true } : {}),
        refs: Array.from(new Set([...(input.refs ?? []), ...extractRefs(text)])),
        channel: input.channel ?? "main",
        kind: input.kind ?? (input.control ? "control" : "post"),
        ...(input.control ? { control: input.control } : {}),
      };
      appendFileSync(this.file, `${endsWithNewline ? "" : "\n"}${JSON.stringify(message)}\n`, "utf8");
      return message;
    });
  }

  private tailInfo(): { lastSeq: number; endsWithNewline: boolean } {
    if (!existsSync(this.file)) return { lastSeq: 0, endsWithNewline: true };
    const size = statSync(this.file).size;
    if (size === 0) return { lastSeq: 0, endsWithNewline: true };
    const start = Math.max(0, size - TAIL_WINDOW);
    const buf = Buffer.alloc(size - start);
    const fd = openSync(this.file, "r");
    try {
      readSync(fd, buf, 0, buf.length, start);
    } finally {
      closeSync(fd);
    }
    const chunk = buf.toString("utf8");
    const lines = chunk.split("\n");
    for (let i = lines.length - 1; i >= (start > 0 ? 1 : 0); i -= 1) {
      const parsed = parseBoardLine(lines[i], -1);
      if (parsed && parsed.seq >= 0) return { lastSeq: parsed.seq, endsWithNewline: chunk.endsWith("\n") };
    }
    // Nothing parseable in the window: count the whole file instead.
    const all = this.readAll();
    return { lastSeq: all.length ? all[all.length - 1].seq : 0, endsWithNewline: chunk.endsWith("\n") };
  }

  readAll(): BoardMessage[] {
    return this.readFrom(0, 0).messages;
  }

  headSeq(): number {
    return this.tailInfo().lastSeq;
  }

  /**
   * Reads complete lines from a byte offset. A trailing partial line is left
   * for the next call, so a concurrent append is never half-consumed.
   */
  readFrom(offset: number, afterSeq: number): { messages: BoardMessage[]; nextOffset: number; lastSeq: number } {
    if (!existsSync(this.file)) return { messages: [], nextOffset: 0, lastSeq: afterSeq };
    const size = statSync(this.file).size;
    if (offset > size) offset = 0; // log was replaced
    if (size === offset) return { messages: [], nextOffset: offset, lastSeq: afterSeq };
    const buf = Buffer.alloc(size - offset);
    const fd = openSync(this.file, "r");
    try {
      readSync(fd, buf, 0, buf.length, offset);
    } finally {
      closeSync(fd);
    }
    const lastNewline = buf.lastIndexOf(0x0a);
    if (lastNewline < 0) return { messages: [], nextOffset: offset, lastSeq: afterSeq };
    const messages: BoardMessage[] = [];
    let seq = afterSeq;
    for (const line of buf.subarray(0, lastNewline).toString("utf8").split("\n")) {
      const parsed = parseBoardLine(line, seq + 1);
      if (!parsed) continue;
      seq = Math.max(seq, parsed.seq);
      messages.push(parsed);
    }
    return { messages, nextOffset: offset + lastNewline + 1, lastSeq: seq };
  }
}

// ---------------------------------------------------------------- 4-cursor tracker

/**
 * Four cursors over board.jsonl, persisted in cursors.json:
 *
 *  1. `write_seq`    last sequence number this supervisor appended
 *  2. `ingest_*`     how far the supervisor has consumed posts written by
 *                    others (human steering notes arrive this way)
 *  3. `view_seq`     the `as_of_seq` last projected into view.json
 *  4. `member_read`  per-member `last_read_seq`, mirrored into members.json
 */
export interface Cursors {
  write_seq: number;
  ingest_seq: number;
  ingest_offset: number;
  view_seq: number;
  member_read: Record<string, number>;
}

export class CursorTracker {
  private readonly file: string;
  private state: Cursors;

  constructor(runDir: string) {
    this.file = join(runDir, "cursors.json");
    const disk = readJson<Partial<Cursors>>(this.file);
    this.state = {
      write_seq: disk?.write_seq ?? 0,
      ingest_seq: disk?.ingest_seq ?? 0,
      ingest_offset: disk?.ingest_offset ?? 0,
      view_seq: disk?.view_seq ?? 0,
      member_read: { ...(disk?.member_read ?? {}) },
    };
  }

  get(): Cursors {
    return { ...this.state, member_read: { ...this.state.member_read } };
  }

  noteWrite(seq: number): void {
    if (seq > this.state.write_seq) this.state.write_seq = seq;
  }

  noteView(seq: number): void {
    if (seq > this.state.view_seq) this.state.view_seq = seq;
  }

  markRead(member: string, seq: number): void {
    if (seq > (this.state.member_read[member] ?? 0)) this.state.member_read[member] = seq;
  }

  /** Pulls posts appended since the last call, whoever wrote them. */
  ingest(board: BoardStore): BoardMessage[] {
    const res = board.readFrom(this.state.ingest_offset, this.state.ingest_seq);
    this.state.ingest_offset = res.nextOffset;
    this.state.ingest_seq = res.lastSeq;
    return res.messages;
  }

  save(): void {
    atomicWriteJson(this.file, this.state);
  }
}

// ---------------------------------------------------------------- members.json

const FLUSH_INTERVAL_MS = 200;

/** Coalesces bursts of mutations into at most one atomic write per interval. */
abstract class ThrottledEmitter {
  private timer: NodeJS.Timeout | null = null;
  private lastFlush = 0;

  protected abstract write(): void;

  protected touch(): void {
    const wait = FLUSH_INTERVAL_MS - (Date.now() - this.lastFlush);
    if (wait <= 0) {
      this.flushNow();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flushNow(), wait);
      this.timer.unref();
    }
  }

  flushNow(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.lastFlush = Date.now();
    this.write();
  }
}

function inferProvider(model: string): string {
  if (/astra|gpt|codex/i.test(model)) return "codex";
  if (/gemini|antigravity|host|flash/i.test(model)) return "antigravity";
  return "claude";
}

export class MembersEmitter extends ThrottledEmitter {
  private readonly file: string;
  private readonly lockDir: string;
  private doc: MembersDoc;
  private readonly dirtyMeta = new Set<"title" | "tier" | "phase" | "channels">();
  private readonly dirtyFields = new Map<string, Set<string>>();

  constructor(runDir: string, seed: { title: string; tier: Tier; phase: PhaseInfo }) {
    super();
    this.file = join(runDir, "members.json");
    this.lockDir = join(runDir, "members.json.lock");
    // agy-server bootstraps this file before `start`; keep whatever it seeded.
    const disk = readJson<Partial<MembersDoc>>(this.file);
    this.doc = {
      title: typeof disk?.title === "string" && disk.title ? disk.title : seed.title,
      tier: seed.tier,
      phase: disk?.phase && typeof disk.phase === "object" ? { ...seed.phase, ...disk.phase } : seed.phase,
      ...(Array.isArray(disk?.channels) ? { channels: disk.channels } : {}),
      members: {},
    };
    this.dirtyMeta.add("tier");
    if (disk?.members && typeof disk.members === "object" && !Array.isArray(disk.members)) {
      for (const [name, raw] of Object.entries(disk.members)) {
        if (raw && typeof raw === "object") this.doc.members[name] = this.normalize(raw as Partial<MemberRecord>);
      }
    }
  }

  /** Pulls external member mutations (from worker MCP servers or CLI `board` ops) into memory. */
  reload(): MembersDoc {
    const disk = readJson<Partial<MembersDoc>>(this.file);
    if (!disk || typeof disk !== "object") return this.doc;
    if (!this.dirtyMeta.has("title") && typeof disk.title === "string" && disk.title) this.doc.title = disk.title;
    if (!this.dirtyMeta.has("tier") && typeof disk.tier === "string") this.doc.tier = disk.tier as Tier;
    if (!this.dirtyMeta.has("phase") && disk.phase && typeof disk.phase === "object") {
      this.doc.phase = { ...this.doc.phase, ...disk.phase };
    }
    if (!this.dirtyMeta.has("channels") && Array.isArray(disk.channels)) this.doc.channels = disk.channels;
    if (disk.members && typeof disk.members === "object" && !Array.isArray(disk.members)) {
      for (const [name, raw] of Object.entries(disk.members)) {
        if (!raw || typeof raw !== "object") continue;
        const fromDisk = this.normalize(raw as Partial<MemberRecord>);
        const dirty = this.dirtyFields.get(name);
        const local = this.doc.members[name];
        if (!local || !dirty || dirty.size === 0) {
          this.doc.members[name] = fromDisk;
        } else {
          const merged: Record<string, unknown> = { ...fromDisk };
          for (const key of dirty) {
            merged[key] = (local as unknown as Record<string, unknown>)[key];
          }
          merged.last_read_seq = Math.max(fromDisk.last_read_seq, local.last_read_seq);
          if (fromDisk.last_nudged_seq !== undefined || local.last_nudged_seq !== undefined) {
            merged.last_nudged_seq = Math.max(fromDisk.last_nudged_seq ?? 0, local.last_nudged_seq ?? 0);
          }
          if (fromDisk.killed || fromDisk.status === "killed") {
            merged.status = "killed";
            merged.killed = true;
          }
          this.doc.members[name] = this.normalize(merged as Partial<MemberRecord>);
        }
      }
    }
    return this.doc;
  }

  private normalize(raw: Partial<MemberRecord>): MemberRecord {
    const model = typeof raw.model === "string" ? raw.model : "claude-fable";
    const status = (raw.status as MemberRecord["status"]) ?? "waiting";
    return {
      role: typeof raw.role === "string" ? raw.role : "worker",
      model,
      provider: typeof raw.provider === "string" ? raw.provider : inferProvider(model),
      status,
      activity: typeof raw.activity === "string" ? raw.activity : "",
      steps: typeof raw.steps === "number" ? raw.steps : 0,
      last_read_seq: typeof raw.last_read_seq === "number" ? raw.last_read_seq : 0,
      ...(typeof raw.last_nudged_seq === "number" ? { last_nudged_seq: raw.last_nudged_seq } : {}),
      ...(raw.wake_mode ? { wake_mode: raw.wake_mode } : {}),
      ...(raw.wait_since !== undefined ? { wait_since: raw.wait_since } : {}),
      ...(raw.channels !== undefined ? { channels: raw.channels } : {}),
      ...(raw.added_by ? { added_by: raw.added_by } : {}),
      ...(raw.workspace_mode ? { workspace_mode: raw.workspace_mode } : {}),
      ...(raw.worktree_path !== undefined ? { worktree_path: raw.worktree_path } : {}),
      ...(raw.brief ? { brief: raw.brief } : {}),
      ...(raw.killed || status === "killed" ? { killed: true } : {}),
      updated_at: typeof raw.updated_at === "string" ? raw.updated_at : nowIso(),
    };
  }

  snapshot(): MembersDoc {
    return JSON.parse(JSON.stringify(this.doc)) as MembersDoc;
  }

  has(name: string): boolean {
    return name in this.doc.members;
  }

  get(name: string): MemberRecord | undefined {
    return this.doc.members[name];
  }

  names(): string[] {
    return Object.keys(this.doc.members);
  }

  setMeta(meta: { title?: string; tier?: Tier; phase?: PhaseInfo; channels?: ChannelInfo[] }): void {
    if (meta.title) {
      this.doc.title = meta.title;
      this.dirtyMeta.add("title");
    }
    if (meta.tier) {
      this.doc.tier = meta.tier;
      this.dirtyMeta.add("tier");
    }
    if (meta.phase) {
      this.doc.phase = meta.phase;
      this.dirtyMeta.add("phase");
    }
    if (meta.channels) {
      this.doc.channels = meta.channels;
      this.dirtyMeta.add("channels");
    }
    this.touch();
  }

  upsert(name: string, patch: Partial<MemberRecord>): MemberRecord {
    const existed = name in this.doc.members;
    const next = this.normalize({ ...this.doc.members[name], ...patch, updated_at: nowIso() });
    if (patch.activity !== undefined) next.activity = truncate(patch.activity.replace(/\s+/g, " ").trim(), 160);
    this.doc.members[name] = next;
    let dirty = this.dirtyFields.get(name);
    if (!dirty) {
      dirty = new Set<string>();
      this.dirtyFields.set(name, dirty);
    }
    for (const key of existed ? [...Object.keys(patch), "updated_at"] : Object.keys(next)) {
      dirty.add(key);
    }
    this.touch();
    return next;
  }

  /** One observable unit of agent work: a tool call, a command, a subagent line. */
  step(name: string, activity: string): void {
    const current = this.doc.members[name];
    this.upsert(name, { activity, steps: (current?.steps ?? 0) + 1, status: "working" });
  }

  /** Marks every still-active member, e.g. when the mission is aborted. */
  settleAll(status: MemberRecord["status"], activity: string, only: MemberRecord["status"][] = ["working", "waiting", "paused"]): void {
    this.reload();
    for (const [name, member] of Object.entries(this.doc.members)) {
      if (only.includes(member.status)) this.upsert(name, { status, activity });
    }
  }

  protected write(): void {
    withFileLock(this.lockDir, () => {
      this.reload();
      this.dirtyMeta.clear();
      this.dirtyFields.clear();
      atomicWriteJson(this.file, this.doc);
    });
  }
}

// ---------------------------------------------------------------- view.json

export function emptyView(seed: { headline: string; summary?: string; tier: Tier; phase: PhaseInfo }): ViewDoc {
  return {
    version: 1,
    as_of_seq: 0,
    headline: seed.headline,
    summary: seed.summary,
    tier: seed.tier,
    phase: seed.phase,
    attention: [],
    workstreams: [],
    screenshots: [],
    proposals: null,
    reviews: null,
    ratchet: null,
  };
}

function shrinkStrings(node: unknown, max: number): unknown {
  if (typeof node === "string") return truncate(node, max);
  if (Array.isArray(node)) return node.map((item) => shrinkStrings(item, max));
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) out[key] = shrinkStrings(value, max);
    return out;
  }
  return node;
}

/**
 * Serialises a view within `maxBytes` (Section 4.2 caps view.json at 64KB).
 * Each pass discards the least valuable detail first; the document shape the
 * Aux Pane reads is preserved throughout.
 */
export function fitView(view: ViewDoc, maxBytes: number): { doc: ViewDoc; json: string } {
  const render = (doc: ViewDoc): string => JSON.stringify(doc, null, 2) + "\n";
  let doc = view;
  let json = render(doc);
  const passes: Array<(d: ViewDoc) => ViewDoc> = [
    (d) => shrinkStrings(d, 1200) as ViewDoc,
    (d) => ({
      ...d,
      screenshots: d.screenshots.slice(-24),
      attention: d.attention.slice(-20),
      reviews: d.reviews ? { ...d.reviews, findings: d.reviews.findings.slice(0, 40) } : null,
    }),
    (d) => ({ ...(shrinkStrings(d, 400) as ViewDoc), workstreams: d.workstreams.map((w) => ({ ...w, files: w.files.slice(0, 20) })) }),
    (d) => ({
      ...(shrinkStrings(d, 160) as ViewDoc),
      screenshots: d.screenshots.slice(-8),
      attention: d.attention.slice(-8),
      workstreams: d.workstreams.slice(0, 24).map((w) => ({ ...w, files: w.files.slice(0, 6) })),
      reviews: d.reviews
        ? { ...(shrinkStrings(d.reviews, 160) as ViewDoc["reviews"] & object), findings: d.reviews.findings.slice(0, 12) }
        : null,
    }),
    (d) => ({ ...(shrinkStrings(d, 80) as ViewDoc), screenshots: [], proposals: null }),
  ];
  for (const pass of passes) {
    if (Buffer.byteLength(json, "utf8") <= maxBytes) break;
    doc = pass(doc);
    json = render(doc);
  }
  if (Buffer.byteLength(json, "utf8") > maxBytes) {
    throw new Error(`view.json cannot be reduced below ${maxBytes} bytes`);
  }
  return { doc, json };
}

export class ViewEmitter extends ThrottledEmitter {
  private readonly file: string;
  private doc: ViewDoc;

  constructor(
    runDir: string,
    seed: { headline: string; summary?: string; tier: Tier; phase: PhaseInfo },
    private readonly maxBytes: number,
    private readonly cursors?: CursorTracker
  ) {
    super();
    this.file = join(runDir, "view.json");
    const disk = readJson<Partial<ViewDoc>>(this.file);
    this.doc = { ...emptyView(seed), ...(disk && typeof disk === "object" ? disk : {}) };
    this.doc.tier = seed.tier;
    for (const key of ["attention", "workstreams", "screenshots"] as const) {
      if (!Array.isArray(this.doc[key])) (this.doc[key] as unknown[]) = [];
    }
  }

  snapshot(): ViewDoc {
    return JSON.parse(JSON.stringify(this.doc)) as ViewDoc;
  }

  mutate(fn: (view: ViewDoc) => void): void {
    fn(this.doc);
    this.touch();
  }

  setSeq(seq: number): void {
    if (seq > this.doc.as_of_seq) {
      this.doc.as_of_seq = seq;
      this.touch();
    }
  }

  raise(alert: Omit<AttentionAlert, "ts"> & { ts?: string }): void {
    this.mutate((view) => {
      view.attention = view.attention.filter((a) => a.id !== alert.id);
      view.attention.push({ ...alert, ts: alert.ts ?? nowIso() });
    });
  }

  clear(alertId: string): void {
    if (this.doc.attention.some((a) => a.id === alertId)) {
      this.mutate((view) => {
        view.attention = view.attention.filter((a) => a.id !== alertId);
      });
    }
  }

  upsertWorkstream(card: Partial<WorkstreamCard> & { id: string }): void {
    this.mutate((view) => {
      const existing = view.workstreams.find((w) => w.id === card.id);
      if (existing) Object.assign(existing, card);
      else view.workstreams.push({ title: card.id, status: "queued", files: [], refs: [], ...card });
    });
  }

  protected write(): void {
    // The Aux Pane's "adopt ratchet" button flips these fields in place.
    const disk = readJson<Partial<ViewDoc>>(this.file);
    if (this.doc.ratchet && disk?.ratchet?.adopted && disk.ratchet.rule === this.doc.ratchet.rule) {
      this.doc.ratchet.adopted = true;
      this.doc.ratchet.adopted_at = disk.ratchet.adopted_at;
    }
    const { json } = fitView(this.doc, this.maxBytes);
    ensureDir(join(this.file, ".."));
    atomicWriteJson(this.file, JSON.parse(json));
    this.cursors?.noteView(this.doc.as_of_seq);
  }
}

// ---------------------------------------------------------------- quota watchdog

/** Matches provider throttling in CLI error output. Overridable via models.json `quota.pattern`. */
export const QUOTA_RE =
  /\b429\b|rate[\s_-]?limit|usage limit|hit your (?:[a-z]+ )?limit|temporarily limiting requests|quota (?:exceeded|exhausted|reached)|too many requests|limit reached|overloaded_error|resource[_ ]exhausted|insufficient_quota|try again (?:in|at)/i;

const UNIT_MS: Record<string, number> = { s: 1000, m: 60000, h: 3600000 };

/**
 * Best-effort parse of when a limit lifts: "try again in 5 minutes",
 * "retry-after: 120", "resets at 3:30pm", or a unix timestamp after a `|`.
 */
export function parseResumeAt(text: string, now: Date = new Date()): Date | null {
  const epoch = /\|\s*(\d{10})\b/.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1000);

  const retryAfter = /retry[- ]after[:=\s]+(\d+)/i.exec(text);
  if (retryAfter) return new Date(now.getTime() + Number(retryAfter[1]) * 1000);

  const relative = /\bin\s+((?:\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i.exec(text);
  if (relative) {
    let total = 0;
    for (const part of relative[1].matchAll(/(\d+(?:\.\d+)?)\s*([hms])/gi)) {
      total += Number(part[1]) * UNIT_MS[part[2].toLowerCase()];
    }
    if (total > 0) return new Date(now.getTime() + total);
  }

  const clock = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(text);
  if (clock) {
    let hour = Number(clock[1]);
    const minute = Number(clock[2] ?? 0);
    const meridiem = clock[3]?.toLowerCase();
    if (meridiem === "pm" && hour < 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;
    if (hour > 23 || minute > 59) return null;
    const at = new Date(now);
    at.setHours(hour, minute, 0, 0);
    if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
    return at;
  }
  return null;
}

export interface QuotaHit {
  provider: string;
  agent: string;
  detail: string;
  resumeAt: Date;
  attempt: number;
}

export interface QuotaWatchdogOptions {
  pattern?: RegExp;
  backoffMs: number[];
  maxRetries: number;
  onPause?: (hit: QuotaHit) => void;
  onResume?: (hit: QuotaHit) => void;
}

/**
 * A rate limit is account-wide, so a hit on one agent closes a gate for the
 * whole provider: nothing new launches on it until the window reopens, then
 * the throttled invocation is retried.
 */
export class QuotaWatchdog {
  private readonly pattern: RegExp;
  private readonly gates = new Map<string, number>();

  constructor(private readonly opts: QuotaWatchdogOptions) {
    this.pattern = opts.pattern ?? QUOTA_RE;
  }

  matches(text: string | undefined | null): boolean {
    return Boolean(text) && this.pattern.test(text as string);
  }

  resumeTime(provider: string): number {
    return this.gates.get(provider) ?? 0;
  }

  /** Records a hit. Returns null once the retry budget for this invocation is spent. */
  trip(provider: string, agent: string, detail: string, attempt: number): QuotaHit | null {
    if (attempt >= this.opts.maxRetries) return null;
    const backoff = this.opts.backoffMs[Math.min(attempt, this.opts.backoffMs.length - 1)];
    const parsed = parseResumeAt(detail);
    const resumeAt = parsed && parsed.getTime() > Date.now() ? parsed : new Date(Date.now() + backoff);
    this.gates.set(provider, Math.max(this.resumeTime(provider), resumeAt.getTime()));
    const hit: QuotaHit = { provider, agent, detail: truncate(detail.trim(), 300), resumeAt, attempt };
    this.opts.onPause?.(hit);
    return hit;
  }

  /** Sleeps until the provider gate reopens. `check` throws to cut the wait short. */
  async waitUntilClear(provider: string, check?: () => void): Promise<void> {
    for (;;) {
      check?.();
      const remaining = this.resumeTime(provider) - Date.now();
      if (remaining <= 0) return;
      await sleep(Math.min(remaining, 500));
    }
  }

  async pauseFor(hit: QuotaHit, check?: () => void): Promise<void> {
    await this.waitUntilClear(hit.provider, check);
    this.opts.onResume?.(hit);
  }
}
