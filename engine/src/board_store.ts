import {
  appendFileSync,
  copyFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { extractChannelMentions, mentionsOfRoster } from "./channels";
import { atomicWriteJson, ensureDir, nowIso, readJson, sleep, truncate, withFileLock } from "./fsx";
import type { AttentionAlert, BoardMessage, ChannelControl, MembersDoc, OverviewDoc, TranscriptEvent } from "./types";
const TAIL_WINDOW = 64 * 1024;
const MENTION_RE = /(?:^|[^\p{L}\p{Nd}_@-])@([A-Za-z0-9][A-Za-z0-9_-]*)/gu;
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

function parseBoardLine(line: string): BoardMessage | null {
  try {
    const m = JSON.parse(line);
    return m && Number.isSafeInteger(m.seq) && m.seq > 0 && typeof m.text === "string" ? m : null;
  } catch {
    return null; // A writer can die mid-append. The next append starts on a new line.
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

  /** Allocate sequence numbers under the same lock as the append. */
  append(input: PostInput): BoardMessage {
    return withFileLock(this.lockDir, () => {
      const { lastSeq, endsWithNewline } = this.tailInfo();
      const text = input.text;
      const rosterParsed = input.rosterNames ? mentionsOfRoster(text, input.rosterNames) : null;
      const rawMentions = extractMentions(text).filter((m) => m.toLowerCase() !== "all");
      const allFlag = rosterParsed ? rosterParsed.all : /(?:^|[^\w@/])@all\b/i.test(text);
      const chMentions = extractChannelMentions(text);
      const mergedMentions = Array.from(
        new Set([...(input.mentions ?? []), ...(rosterParsed ? rosterParsed.mentions : []), ...rawMentions]),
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
      const parsed = parseBoardLine(lines[i]);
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
  readFrom(offset = 0, afterSeq = 0): { messages: BoardMessage[]; nextOffset: number; lastSeq: number } {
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
      const parsed = parseBoardLine(line);
      if (!parsed) continue;
      seq = Math.max(seq, parsed.seq);
      if (parsed.seq > afterSeq) messages.push(parsed);
    }
    return { messages, nextOffset: offset + lastNewline + 1, lastSeq: seq };
  }
}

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

  const relative =
    /\bin\s+((?:\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i.exec(text);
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

function readDoc<T>(dir: string, name: string): T {
  const doc = readJson<T>(join(dir, name));
  if (!doc) throw new Error(`Missing or invalid ${name} in ${dir}`);
  return doc;
}

export const readMembersDoc = (dir: string) => readDoc<MembersDoc>(dir, "members.json");
export const readOverviewDoc = (dir: string) => readDoc<OverviewDoc>(dir, "overview.json");

export function mutateMembersDoc<T>(dir: string, fn: (doc: MembersDoc) => T): T {
  return withFileLock(join(dir, "members.json.lock"), () => {
    const doc = readMembersDoc(dir);
    const result = fn(doc);
    doc.updated_at = nowIso();
    atomicWriteJson(join(dir, "members.json"), doc);
    return result;
  });
}

export function fitOverview(doc: OverviewDoc): OverviewDoc {
  const size = () => Buffer.byteLength(JSON.stringify(doc, null, 2) + "\n");
  if (size() <= 65536) return doc;
  doc.goal = truncate(doc.goal, 2000);
  if (doc.summary) doc.summary = truncate(doc.summary, 4000);
  for (const entries of [doc.screenshots, doc.groups, doc.attention]) {
    while (entries.length && size() > 65536) entries.splice(0, Math.ceil(entries.length / 4));
  }
  return doc;
}
export function mutateOverviewDoc(dir: string, fn: (doc: OverviewDoc) => void) {
  return withFileLock(join(dir, "overview.json.lock"), () => {
    const doc = readOverviewDoc(dir);
    fn(doc);
    doc.updated_at = nowIso();
    atomicWriteJson(join(dir, "overview.json"), fitOverview(doc));
    return doc;
  });
}
export function raiseAttention(dir: string, alert: Omit<AttentionAlert, "ts">) {
  return mutateOverviewDoc(dir, (d) => {
    d.attention = d.attention.filter((a) => a.id !== alert.id);
    d.attention.push({ ...alert, ts: nowIso() });
  });
}
export function clearAttention(dir: string, id: string) {
  return mutateOverviewDoc(dir, (d) => {
    d.attention = d.attention.filter((a) => a.id !== id);
  });
}

function transcriptFile(dir: string, member: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(member)) throw new Error("Invalid transcript member");
  return join(dir, "transcripts", member + ".jsonl");
}
export function copyTranscript(dir: string, source: string, target: string) {
  const from = transcriptFile(dir, source);
  withFileLock(from + ".lock", () => {
    if (existsSync(from)) copyFileSync(from, transcriptFile(dir, target));
  });
}

export function appendTranscript(dir: string, member: string, event: Omit<TranscriptEvent, "ts"> & { ts?: string }) {
  const file = transcriptFile(dir, member);
  withFileLock(file + ".lock", () =>
    appendFileSync(
      file,
      JSON.stringify({
        ...event,
        ts: event.ts ?? nowIso(),
        title: event.title && truncate(event.title, 160),
        text: truncate(event.text, 8192),
      }) + "\n",
    ),
  );
}
export function readTranscript(
  dir: string,
  member: string,
  opts: { sinceIndex?: number; limit?: number } = {},
): TranscriptEvent[] {
  const file = transcriptFile(dir, member);
  if (!existsSync(file)) return [];
  const raw = readFileSync(file, "utf8");
  const lines = raw.split("\n").slice(0, -1);
  const index = opts.sinceIndex ?? 0;
  const start = index < 0 ? Math.max(0, lines.length + index) : index;
  return lines
    .slice(start, opts.limit === undefined ? undefined : Math.max(0, start) + opts.limit)
    .map((l) => JSON.parse(l));
}
