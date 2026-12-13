import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  lstatSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, basename, dirname } from "node:path";
import { canonicalRole } from "./lead";
import { safeEvent, redact } from "./privacy";
import { buildChannelRegistry, extractChannelMentions, mentionsOfRoster } from "./channels";
import { atomicWriteJson, ensureDir, nowIso, readJson, withFileLock } from "./fsx";
import type { BoardMessage, ChannelControl, MembersDoc, TranscriptEvent } from "./types";
const TAIL_WINDOW = 64 * 1024;
const MENTION_RE = /(?<![\p{L}\p{Nd}_-])@([a-z0-9][a-z0-9_-]*)(?![\p{L}\p{Nd}_-])/giu;
const REF_RE = /(?<![\w&])#(\d+)\b/g;

export interface PostInput {
  request_id?: string;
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
  return Array.from(new Set(Array.from(text.matchAll(MENTION_RE), (m) => m[1].toLowerCase())));
}

export function extractRefs(text: string): number[] {
  return Array.from(
    new Set(
      Array.from(text.matchAll(REF_RE), (m) => Number(m[1])).filter((n) => n > 0 && Number.isSafeInteger(n)),
    ),
  );
}

function localTime(ts: string) {
  const dt = new Date(ts);
  return new Date(+dt - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace("T", " ");
}

export function wireMessage(m: BoardMessage) {
  return {
    seq: m.seq,
    agent: m.agent,
    text: m.text,
    time: m.time ?? localTime(m.ts),
    kind: m.kind === "post" ? undefined : m.kind,
    request_id: m.request_id,
    channel: m.channel === "main" ? undefined : m.channel,
    control: m.control ?? undefined,
  };
}
function parseBoardLine(line: string): BoardMessage | null {
  try {
    const m = JSON.parse(line);
    if (
      !m ||
      !Number.isSafeInteger(m.seq) ||
      m.seq < 1 ||
      typeof m.text !== "string" ||
      typeof m.agent !== "string"
    )
      return null;
    const ts = new Date(m.ts ?? String(m.time).replace(" ", "T")).toISOString();
    const control = m.control || undefined;
    const body = control ? "" : m.text;
    return {
      seq: m.seq,
      agent: m.agent,
      text: m.text,
      time: m.time ?? localTime(ts),
      ts,
      channel: m.channel || "main",
      control,
      kind: m.kind ?? (control ? "control" : "post"),
      request_id: m.request_id,
      refs: extractRefs(body),
      mentions: extractMentions(body).filter((n) => n !== "all"),
      all: mentionsOfRoster(body, []).all,
      channel_mentions: extractChannelMentions(body),
    };
  } catch {
    return null;
  }
}

export class BoardStore {
  readonly file: string;
  private readonly lockDir: string;

  constructor(runDir: string) {
    this.file = join(runDir, "board.jsonl");
    if (existsSync(this.file) && realpathSync(this.file) !== this.file)
      throw new Error("Unexpected board symlink");
    this.lockDir = join(runDir, "board.jsonl.lock");
  }

  /** Allocate sequence numbers under the same lock as the append. */
  append(input: PostInput): BoardMessage {
    return withFileLock(this.lockDir, () => {
      if (input.request_id) {
        const prior = this.readAll().find((m) => m.request_id === input.request_id);
        if (prior) return prior;
      }
      const { lastSeq, endsWithNewline } = this.tailInfo();
      const text = input.text;
      const rosterParsed = input.rosterNames ? mentionsOfRoster(text, input.rosterNames) : null;
      const rawMentions = extractMentions(text).filter((m) => m.toLowerCase() !== "all");
      const allFlag = rosterParsed ? rosterParsed.all : /(?:^|[^\w@/])@all\b/i.test(text);
      const chMentions = extractChannelMentions(text);
      const mergedMentions = Array.from(
        new Set([...(input.mentions ?? []), ...(rosterParsed?.mentions ?? rawMentions)]),
      );
      const message: BoardMessage = {
        seq: lastSeq + 1,
        ts: nowIso(),
        request_id: input.request_id,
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
      message.time = localTime(message.ts);
      if (input.control) Object.assign(message, { mentions: [], all: false, channel_mentions: [] });
      appendFileSync(
        this.file,
        `${endsWithNewline ? "" : "\n"}${JSON.stringify(wireMessage(message))}\n`,
        "utf8",
      );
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

function readDoc<T>(dir: string, name: string): T {
  const doc = readJson<T>(join(dir, name));
  if (!doc) throw new Error(`Missing or invalid ${name} in ${dir}`);
  return doc;
}

// Public roster is the commit point. Retain the previous private generation so
// readers racing either rename can always reconstruct the committed version.
type PrivateRuntime = {
  revision: string;
  daemon_pid?: number | null;
  codex_server_pid?: number | null;
  members: Record<string, Partial<MembersDoc["members"][string]>>;
};
type Sidecar = { current: PrivateRuntime; previous?: PrivateRuntime };
export function publicRoster(d: MembersDoc) {
  return {
    format_version: d.format_version,
    swarm_id: d.swarm_id,
    title: d.title,
    workspace: d.workspace,
    status: d.status,
    created_at: d.created_at,
    updated_at: d.updated_at,
    channels: d.channels,
    members: Object.fromEntries(
      Object.entries(d.members).map(([name, m]) => [
        name,
        {
          role: canonicalRole(name, m.role),
          model: m.model,
          model_alias: m.model_alias,
          reasoning_effort: m.reasoning_effort,
          provider: m.provider,
          status: m.status,
          activity: redact(m.activity ?? ""),
          steps: m.steps,
          channels: m.channels,
          last_read_seq: m.last_read_seq,
          last_nudged_seq: m.last_nudged_seq,
          last_park_blocked_seq: m.last_park_blocked_seq,
          added_by: m.added_by,
          workspace_mode: m.workspace_mode,
          workspace: m.worktree_path,
          branch_name: m.branch_name,
          killed: !!m.killed,
          conversation_id: m.conversation_id,
          wake_mode: m.wake_mode,
          wait_since: m.wait_since_seq ?? 0,
          parked_at: m.wait_since,
          updated_at: m.updated_at,
        },
      ]),
    ),
  };
}

export function saveMembersDoc(dir: string, d: MembersDoc) {
  const revision = randomUUID();
  const path = join(dir, ".runtime.json");
  const runtime = readJson<Sidecar>(path);
  const committed = readJson<{ revision: string }>(join(dir, "members.json"))?.revision;
  const previous = runtime?.current.revision === committed ? runtime?.current : runtime?.previous;
  const current: PrivateRuntime = {
    revision,
    daemon_pid: d.daemon_pid,
    codex_server_pid: d.codex_server_pid,
    members: Object.fromEntries(
      Object.entries(d.members).map(([name, m]) => [
        name,
        {
          active_pid: m.active_pid,
          session_id: m.session_id,
          session_runtime: m.session_runtime,
          pending_fork_session: m.pending_fork_session,
          forked_from: m.forked_from,
          error: m.error,
          brief: m.brief,
          read_seqs: m.read_seqs,
          quota_paused_at: m.quota_paused_at,
          claimed_seq: m.claimed_seq,
          delivered_seq: m.delivered_seq,
          retry_after_seq: m.retry_after_seq,
          pending_run: m.pending_run,
          parked_turn: m.parked_turn,
          monitor: m.monitor,
          turns: m.turns,
          brief_seq: m.brief_seq,
          cleanup_pending: m.cleanup_pending,
        },
      ]),
    ),
  };
  atomicWriteJson(path, { current, previous });
  atomicWriteJson(join(dir, "members.json"), {
    ...publicRoster(d),
    revision,
    feed_size: lstatSync(join(dir, "board.jsonl"), { throwIfNoEntry: false })?.size ?? 0,
  });
}
// Only the fixed lead address can be reused. Pin an MCP
// connection to its original appointment, including reads under the roster
// lock. A slow call from a retired process must not mutate the new lead.
const appointment = new AsyncLocalStorage<{ dir: string; agent: string; id: string }>();
export function withAppointment<T>(dir: string, agent: string, id: string, fn: () => T): T {
  return appointment.run({ dir, agent, id }, fn);
}

export function readMembersDoc(dir: string): MembersDoc {
  for (let attempt = 0; attempt < 4; attempt++) {
    const d = readDoc<MembersDoc & { revision?: string; feed_size?: number }>(dir, "members.json");
    const binding = appointment.getStore();
    if (binding && (binding.dir !== dir || d.members[binding.agent]?.conversation_id !== binding.id))
      throw Error("Lead appointment has expired");
    let runtime: PrivateRuntime | undefined;
    if (d.revision) {
      const side = readJson<Sidecar>(join(dir, ".runtime.json"));
      runtime = [side?.current, side?.previous].find((x) => x?.revision === d.revision);
      if (!runtime) continue;
      d.daemon_pid = runtime.daemon_pid;
      d.codex_server_pid = runtime.codex_server_pid;
    }
    d.workspace ??= dirname(dirname(dir));
    d.swarm_id ??= basename(dir);
    d.status ??= "active";
    d.title ??= "";
    d.created_at ??= new Date(0).toISOString();
    d.updated_at ??= d.created_at;
    for (const [name, m] of Object.entries(d.members)) {
      const row = m as unknown as { wait_since?: number | string; parked_at?: string; workspace?: string };
      m.status ??= m.killed ? "killed" : m.wake_mode ? "waiting" : "working";
      m.activity ??= "";
      m.provider ??= "unknown";
      m.steps ??= 0;
      m.last_read_seq ??= 0;
      m.updated_at ??= d.updated_at;
      m.worktree_path ??= row.workspace;
      if (typeof row.wait_since === "number") {
        m.wait_since_seq = row.wait_since;
        m.wait_since = row.parked_at ?? null;
      }
      Object.assign(m, runtime?.members[name] ?? {});
      m.role = canonicalRole(name, m.role);
      // A legacy retirement can have only the status marker.
      if (m.status === "killed") m.killed = true;
    }
    if (
      !d.channels ||
      !d.format_version ||
      (d.feed_size ?? 0) !== (lstatSync(join(dir, "board.jsonl"), { throwIfNoEntry: false })?.size ?? 0)
    )
      reconcileControls(d, new BoardStore(dir).readAll());
    return d;
  }
  throw new Error("Missing or inconsistent private runtime generation");
}
export function reconcileControls(doc: MembersDoc, rows: BoardMessage[]) {
  doc.channels = buildChannelRegistry(rows);
  for (const row of rows) {
    const c = row.control;
    if (!c?.next) continue;
    for (const n of c.members ?? [])
      if (Object.hasOwn(doc.members, n) && Object.hasOwn(c.next, n)) doc.members[n].channels = c.next[n];
  }
}

export function mutateMembersDoc<T>(dir: string, fn: (doc: MembersDoc) => T): T {
  return withFileLock(join(dir, "members.json.lock"), () => {
    recoverBatch(dir);
    const doc = readMembersDoc(dir);
    if (doc.format_version !== 2) throw new Error("Legacy runs are read-only. Start a new swarm.");
    const result = fn(doc);
    doc.updated_at = nowIso();
    saveMembersDoc(dir, doc);
    rmSync(join(dir, ".pending.json"), { force: true });
    return result;
  });
}

// Persist the intended batch before publishing its one shared brief. Recovery is
// idempotent when a process dies between the feed append and roster replacement.
export function stageBatch(dir: string, doc: MembersDoc, input: PostInput) {
  atomicWriteJson(join(dir, ".pending.json"), { doc, input });
}
function recoverBatch(dir: string) {
  const path = join(dir, ".pending.json");
  if (!existsSync(path)) return;
  const { doc, input } = readDoc<{ doc: MembersDoc; input: PostInput }>(dir, ".pending.json");
  if (!input.request_id || doc.swarm_id !== basename(dir) || doc.format_version !== 2)
    throw Error("Invalid pending batch");
  new BoardStore(dir).append(input);
  saveMembersDoc(dir, doc);
  rmSync(path);
}
function transcriptFile(dir: string, member: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(member)) throw new Error("Invalid transcript member");
  const file = join(dir, "transcripts", member + ".jsonl");
  for (const target of [dirname(file), file]) {
    if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error("Unexpected transcript symlink");
  }
  return file;
}
export function copyTranscript(dir: string, source: string, target: string) {
  const from = transcriptFile(dir, source);
  withFileLock(from + ".lock", () => {
    if (existsSync(from)) copyFileSync(from, transcriptFile(dir, target));
  });
}

export function appendTranscript(
  dir: string,
  member: string,
  event: Omit<TranscriptEvent, "ts"> & { ts?: string },
) {
  const file = transcriptFile(dir, member);
  ensureDir(dirname(file));
  withFileLock(file + ".lock", () =>
    appendFileSync(file, JSON.stringify(safeEvent({ ...event, ts: event.ts ?? nowIso() })) + "\n"),
  );
}
export function readTranscript(
  dir: string,
  member: string,
  opts: { sinceIndex?: number; limit?: number } = {},
): TranscriptEvent[] {
  const file = transcriptFile(dir, member);
  if (!existsSync(file)) return [];
  if (realpathSync(file) !== file) throw Error("Unexpected transcript symlink");
  const raw = readFileSync(file, "utf8");
  const lines = raw.split("\n").slice(0, -1);
  const index = opts.sinceIndex ?? 0;
  const start = index < 0 ? Math.max(0, lines.length + index) : index;
  return lines
    .slice(start, opts.limit === undefined ? undefined : Math.max(0, start) + opts.limit)
    .flatMap((l) => {
      try {
        return [safeEvent(JSON.parse(l))];
      } catch {
        return [];
      }
    });
}
