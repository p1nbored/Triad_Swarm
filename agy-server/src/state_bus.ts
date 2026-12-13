import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import {
  BoardStore,
  readMembersDoc,
  publicRoster,
  wireMessage,
} from "../../engine/src/board_store";
import { effectiveChannels } from "../../engine/src/channels";
import { atomicWriteJson, withFileLock, readJson, isPidAlive } from "../../engine/src/fsx";
import type { MembersDoc, MemberRecord, OverviewDoc, TranscriptEvent } from "../../engine/src/types";
import { loadConfig } from "../../engine/src/config";
import { readPlan, readSmall } from "../../engine/src/plan";
import { redact, safeEvent } from "../../engine/src/privacy";
import { canonicalRole, externalLead } from "../../engine/src/lead";
import { observer } from "../../engine/src/monitor";
import {
  computeDerivedBoard,
  pinnedMessages,
  postedFrames,
  readBoardCached,
  readTranscriptCached,
  readTranscriptPage,
  unreadFor,
  type DerivedBoard,
} from "./board_cache";
import type {
  SwarmSummaryEntry,
  SwarmPollSnapshot,
  PollRequest,
  PollResponse,
  MemberInfo,
  SystemAttention,
  SwarmFrame,
  SwarmView,
  BoardMessage,
} from "./types";

export function resolveServerPaths(argv: string[]) {
  const flag = (name: string) => {
    const prefix = "--" + name + "=";
    return argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
  };
  const path = (...values: (string | undefined)[]) => resolve(values.find((v) => v && !v.includes("${"))!);
  const env = process.env;
  const pluginRoot = path(
    flag("plugin-root"),
    env.SWARM_PLUGIN_ROOT,
    env.PLUGIN_ROOT,
    resolve(__dirname, "../.."),
  );
  const dataDir = path(
    flag("data-dir"),
    env.SWARM_PLUGIN_DATA,
    env.PLUGIN_DATA,
    join(homedir(), ".gemini/antigravity/triad-swarm-data"),
  );
  mkdirSync(dataDir, { recursive: true });
  return {
    conversation: env.SWARM_CONVERSATION_ID || env.ANTIGRAVITY_CONVERSATION_ID || "",
    bound: undefined as string | undefined,
    workspace: undefined as string | undefined,
    shared: false,
    pluginRoot,
    dataDir,
    uiHtmlPath: path(env.SWARM_UI_HTML, join(pluginRoot, "ui/dist/board.html")),
    engineBinPath: join(pluginRoot, "engine/bin/swarm-engine"),
    watcher_script: join(pluginRoot, "skills/triad/scripts/watch_board.mjs"),
  };
}
export type ServerPaths = ReturnType<typeof resolveServerPaths>;
export interface Target {
  workspace_dir?: string;
  swarm_id?: string;
  swarm_dir?: string;
}
function hash(v: unknown) {
  return createHash("sha256").update(JSON.stringify(v)).digest("hex");
}
// The engine's readMembersDoc eagerly replays board.jsonl for legacy or lagging
// rosters. Polls join the same committed public/private generation here, deferring
// control replay to computeDerivedBoard so even those runs can use the cache.
function pollRoster(dir: string): MembersDoc {
  type Runtime = Pick<MembersDoc, "daemon_pid" | "codex_server_pid"> & {
    revision: string;
    members: Record<string, Partial<MemberRecord>>;
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    const d = readJson<MembersDoc & { revision?: string }>(join(dir, "members.json"));
    if (!d) throw Error("Missing or invalid members.json in " + dir);
    let runtime: Runtime | undefined;
    if (d.revision) {
      const side = readJson<{ current: Runtime; previous?: Runtime }>(join(dir, ".runtime.json"));
      runtime = [side?.current, side?.previous].find((r) => r?.revision === d.revision);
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
      const stored = m as unknown as { wait_since?: number | string; parked_at?: string; workspace?: string };
      m.status ??= m.killed ? "killed" : m.wake_mode ? "waiting" : "working";
      m.activity ??= "";
      m.provider ??= "unknown";
      m.steps ??= 0;
      m.last_read_seq ??= 0;
      m.updated_at ??= d.updated_at;
      m.worktree_path ??= stored.workspace;
      if (typeof stored.wait_since === "number") {
        m.wait_since_seq = stored.wait_since;
        m.wait_since = stored.parked_at ?? null;
      }
      Object.assign(m, runtime?.members[name] ?? {});
      m.role = canonicalRole(name, m.role);
      if (m.status === "killed") m.killed = true;
    }
    return d;
  }
  throw Error("Missing or inconsistent private runtime generation");
}
function summary(dir: string): SwarmSummaryEntry {
  const swarm_dir = realpathSync(dir);
  if (
    swarm_dir !== resolve(dir) ||
    realpathSync(join(dir, "members.json")) !== join(swarm_dir, "members.json")
  )
    throw Error("Unexpected run symlink");
  const { swarm_id, workspace, title, status, created_at, updated_at } = pollRoster(swarm_dir);
  if (basename(swarm_dir) !== swarm_id || join(realpathSync(workspace), ".swarm", swarm_id) !== swarm_dir)
    throw Error("Invalid swarm directory");
  return { swarm_dir, swarm_id, workspace, title, status, created_at, updated_at };
}
function binding(paths: ServerPaths) {
  return join(paths.dataDir, hash(paths.conversation) + ".binding.json");
}
export function remember(paths: ServerPaths, dir: string) {
  const entry = summary(dir);
  if (paths.conversation) {
    const file = binding(paths);
    withFileLock(file + ".lock", () => atomicWriteJson(file, { dir: entry.swarm_dir }));
  } else if (paths.bound && paths.bound !== entry.swarm_dir) {
    // No trusted conversation ID. The host has reused this connection for
    // distinct runs, so its last selection is no longer a safe default.
    paths.shared = true;
  }
  paths.bound = entry.swarm_dir;
  paths.workspace = undefined;
}
export function discover(paths: ServerPaths, args: Target) {
  const bound = paths.conversation
    ? readJson<{ dir: string }>(binding(paths))?.dir
    : paths.shared || args.workspace_dir || args.swarm_dir ? undefined : paths.bound;
  const explicit = args.swarm_dir ? summary(resolve(args.swarm_dir)) : undefined;
  const local = bound && existsSync(bound) ? summary(bound) : undefined;
  const workspace = args.workspace_dir
    ? realpathSync(args.workspace_dir)
    : (explicit?.workspace ?? local?.workspace ?? paths.workspace ?? realpathSync(process.cwd()));
  if (explicit && explicit.workspace !== workspace) throw Error("Swarm belongs to another workspace");
  if (
    paths.conversation &&
    local &&
    (workspace !== local.workspace ||
      (explicit && explicit.swarm_dir !== local.swarm_dir) ||
      (args.swarm_id && local.swarm_id !== args.swarm_id))
  )
    throw Error("Run outside conversation");
  let selected =
    explicit ??
    (local?.workspace === workspace && (!args.swarm_id || local.swarm_id === args.swarm_id)
      ? local
      : undefined);
  let ambiguous = paths.shared && !args.workspace_dir && !args.swarm_dir && !args.swarm_id;
  if (!selected && !ambiguous && (args.workspace_dir || args.swarm_id || paths.workspace) && !paths.conversation) {
    const parent = join(workspace, ".swarm");
    const runs: SwarmSummaryEntry[] = [];
    if (existsSync(parent) && realpathSync(parent) === parent)
      for (const ent of readdirSync(parent, { withFileTypes: true })) {
        if (!ent.isDirectory() || (args.swarm_id && ent.name !== args.swarm_id)) continue;
        try {
          runs.push(summary(join(parent, ent.name)));
        } catch {
          /* incomplete or moved */
        }
      }
    ambiguous = runs.length > 1;
    if (!ambiguous) selected = runs[0];
  }
  if (args.swarm_id && selected?.swarm_id !== args.swarm_id) throw Error("Unknown swarm");
  const isBound = !!selected && (!!explicit || selected.swarm_dir === (paths.conversation ? bound : paths.bound));
  return { workspace, selected, ambiguous, isBound };
}
export function catalog(paths: ServerPaths) {
  const cfg = loadConfig(join(paths.pluginRoot, "engine"));
  return {
    default_model: cfg.default_model,
    configured_models: Object.entries(cfg.models).map(([alias, m]) => ({ alias, ...m })),
  };
}

const lastGood = new Map<string, { json: Record<string, unknown>; mtime: number }>();
function viewAt(dir: string): SwarmView | null {
  const json = readSmall(dir, "view.json");
  const html = readSmall(dir, "view.html");
  let error: string | undefined;
  if (!json && !existsSync(join(dir, "view.json"))) {
    lastGood.delete(dir);
    if (!html && !existsSync(join(dir, "view.html"))) return null;
  } else if (json) {
    try {
      const v = JSON.parse(json.text);
      if (!v || typeof v !== "object" || Array.isArray(v) || v.version !== 1) throw Error("Invalid view");
      if (lastGood.size >= 64 && !lastGood.has(dir)) lastGood.delete(lastGood.keys().next().value!);
      lastGood.set(dir, { json: v, mtime: json.mtime });
    } catch {
      error = "invalid";
    }
  } else error = "too_large";
  const good = lastGood.get(dir);
  const template = html?.text.trim() ? html.text : undefined;
  return {
    exists: true,
    dir,
    json: good?.json ?? null,
    json_mtime: good?.mtime,
    json_error: error,
    html: template,
    html_error: template ? undefined : html ? "empty" : existsSync(join(dir, "view.html")) ? "too_large" : undefined,
    html_key: template ? hash(template) : undefined,
  };
}
function legacy(dir: string) {
  const file = readSmall(dir, "overview.json");
  if (!file) return null;
  try {
    const doc = JSON.parse(file.text);
    if (doc.version !== 1 || !Array.isArray(doc.screenshots) || !Array.isArray(doc.groups)) return null;
    return doc as OverviewDoc;
  } catch {
    return null;
  }
}
function framesOf(posted: SwarmFrame[], view: SwarmView | null, overview: OverviewDoc | null) {
  const reel = view?.json?.reel as { frames?: SwarmFrame[] } | undefined;
  if (Array.isArray(reel?.frames) && reel.frames.length)
    return reel.frames.filter((f) => typeof f?.path === "string" && Number.isSafeInteger(f.seq)).slice(-24);
  if (posted.length || !overview) return posted;
  const frames = new Map<string, SwarmFrame>();
  for (const f of overview.screenshots) {
    if (typeof f?.path === "string")
      frames.set(f.path, { path: f.path, caption: f.caption, seq: f.seq ?? 0, agent: f.agent });
  }
  return [...frames.values()].slice(-24);
}
// Match the engine's transcript and media readers: a row commits at its newline.
function latestStep(
  lines: string[],
  total: number,
  _mtime: number,
  _partial: boolean,
  provisional: boolean,
) {
  const end = lines.length - Number(provisional);
  for (let i = end - 1; i >= Math.max(0, end - 64); i--) {
    try {
      const last = safeEvent(JSON.parse(lines[i]));
      // A successful Triad turn can end in a bookkeeping record. Only a
      // reply from the same turn counts. A swarm_wait park is not a reply.
      let replied = last.kind === "text";
      if (last.kind === "system" && last.text === "Turn completed" && i > 0) {
        try {
          const prior = safeEvent(JSON.parse(lines[i - 1]));
          replied = prior.turn === last.turn && prior.kind === "text";
        } catch {
          // A malformed previous step cannot invalidate the completion.
        }
      }
      return { last, replied, steps: total - Number(provisional) };
    } catch {
      // Skip malformed or torn events, as on the transcript endpoint.
    }
  }
  return null;
}

function transcriptPath(dir: string, name: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(name)) throw Error("Invalid transcript member");
  const file = join(dir, "transcripts", name + ".jsonl");
  for (const target of [dirname(file), file])
    if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error("Unexpected transcript symlink");
  return file;
}
function memberProjection(dir: string, d: MembersDoc, board: DerivedBoard, now: number) {
  const lead = externalLead(d) ?? null;
  const system_attention: SystemAttention[] = [];
  const members = Object.entries(d.members).map(([name, m]): MemberInfo => {
    const { posts, last } = board.members.get(name)!;
    const observerRole = observer(name) ?? (["monitor", "narrator"].includes(m.role) ? m.role : undefined);
    const file = transcriptPath(dir, name);
    const tr = readTranscriptCached(file, latestStep, { retainTail: !m.killed && m.status !== "killed" });
    const step = tr.summary?.last;
    const mtime = step && "mtime" in tr ? tr.mtime : undefined;
    const when = mtime || Date.parse(m.updated_at);
    const background = !!step?.background;
    const killed = !!m.killed || m.status === "killed";
    // A prior background step cannot undo a lead's stopped or waiting state.
    const status = killed ? "killed" : background && name !== lead ? "working" : m.status;
    const failed = step?.type === "ERROR_MESSAGE" || (step?.status === "ERROR" && now - when >= 60000);
    const detail = redact(String(m.error || (failed ? step?.text || "Step failed" : "")));
    const failure = detail
      ? {
          kind:
            /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i.test(detail) ||
            m.quota_paused_at !== undefined
              ? "quota"
              : "error",
          text: detail,
        }
      : null;
    const stuck = status === "working" && !background && !!mtime && now - when > 600000;
    if (!observerRole && !killed && (failure || stuck)) {
      const kind = failure?.kind ?? "stuck";
      system_attention.push({
        id: "sys-" + name + "-" + kind,
        kind,
        member: name,
        conversation_id: m.conversation_id,
        text: failure
          ? name + ": last step failed (" + kind + ")"
          : name + ": no progress, and not waiting on the board",
        detail,
        since: failure ? undefined : when,
      });
    }
    return {
      name,
      role: m.role === "helper" ? "worker" : m.role,
      model: m.model ?? "",
      model_alias: m.model_alias,
      provider: m.provider,
      runtime: m.provider,
      reasoning_effort: m.reasoning_effort,
      killed,
      role_worker: !!observerRole,
      narrator: observerRole === "narrator",
      added_by: m.added_by,
      workspace: m.worktree_path ?? undefined,
      worktree_path: m.worktree_path,
      workspace_mode: m.workspace_mode,
      status,
      channels: effectiveChannels(m.role, m.channels, name),
      wake_mode: m.wake_mode,
      wait_since: m.wait_since,
      wait_since_seq: m.wait_since_seq,
      last_read_seq: m.last_read_seq,
      last_nudged_seq: m.last_nudged_seq,
      last_park_blocked_seq: m.last_park_blocked_seq,
      read_seqs: m.read_seqs,
      unread_count: unreadFor(board, name, m).count,
      posts,
      last_post_seq: last?.seq,
      last_post_ts: last?.ts,
      can_switch_model:
        d.format_version === 2 &&
        d.status === "active" &&
        (!lead || name === lead) &&
        status === "waiting" &&
        !m.killed &&
        !m.active_pid &&
        m.claimed_seq === undefined &&
        ["claude", "codex"].includes(m.provider),
      activity: m.activity === "[private]" && step?.kind === "thinking" ? "Thinking" : redact(m.activity),
      activity_kind: step?.kind,
      steps: d.format_version === 2 ? m.steps : m.steps || tr.summary?.steps || 0,
      transcript_mtime: mtime,
      failure,
      conversation_id: m.conversation_id,
      replied: !!tr.summary?.replied && status === "waiting",
      local: true,
    };
  });
  // The commander is first. The relay keeps its own identity and read cursor.
  const rank = (m: MemberInfo) => m.name === lead ? 0 : m.name === "coordinator" ? 1 : 2;
  members.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return { lead, members, system_attention };
}

const flag = (name: string) => !["false", "0"].includes(process.env[name] ?? "");
// Budget the actual UTF-8 JSON, including escaping, metadata and separators.
// Leave room for the RPC envelope and hosts that duplicate structured content.
const POLL_BYTES = 3_500_000;
// Antigravity keeps up to 1 MiB on a trajectory step. Reserve space for the
// tool result envelope. App-only history and live polls use the larger budget.
const OPENER_BYTES = 1024 * 1024 - 4096;
const wireSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
function bounded<T>(value: T, label = "Snapshot"): T {
  if (wireSize(value) > POLL_BYTES) throw Error(label + " exceeds MCP transport size limit");
  return value;
}
function tailStart(rows: BoardMessage[], start: number, end: number, budget: number) {
  let i = end;
  while (i > start) {
    budget -= wireSize(rows[i - 1]) + 1;
    if (budget < 0) break;
    i--;
  }
  return i;
}
function sanitize(v: unknown) {
  return JSON.stringify(v, (k, value) =>
    /^(?:active_pid|daemon_pid|codex_server_pid|pending_fork_session|session_id|session_runtime|forked_from|thread_id|brief|api_key|authorization|access_token)$/i.test(
      k,
    )
      ? undefined
      : typeof value === "string"
        ? redact(value)
        : value,
  );
}
export function poll(paths: ServerPaths, args: PollRequest, { opener = false } = {}): PollResponse {
  const { selected, workspace, isBound } = discover(paths, args);
  const dir = selected?.swarm_dir;
  const doc = dir ? pollRoster(dir) : null;
  const file = dir ? readBoardCached(new BoardStore(dir).file, { completeOnly: true }) : null;
  const derived = dir && doc && file ? computeDerivedBoard(dir, file, doc) : null;
  const rows = file?.msgs ?? [];
  const board = derived?.messages ?? [];
  const raw_tab = ["1", "true"].includes(process.env.SWARM_RAW_TAB ?? ""),
    graph_tab = flag("SWARM_GRAPH_TAB"),
    builtin_overview = flag("SWARM_OVERVIEW");
  const view = dir ? viewAt(dir) : null;
  const swarm_id = selected?.swarm_id ?? null;
  if (args.mode === "raw") {
    if (!raw_tab) throw Error("Raw tab disabled");
    return bounded(
      {
        swarm_id,
        raw: doc
          ? {
              members: sanitize(publicRoster(doc)),
              board: rows.map((x) => sanitize(wireMessage(x))).join("\n"),
              view: view?.json ? sanitize(view.json) : "",
            }
          : null,
      },
      "Raw file",
    );
  }
  const { lead, members, system_attention } =
    dir && doc && derived
      ? memberProjection(dir, doc, derived, Date.now())
      : { lead: null, members: [], system_attention: [] };
  // An explicit pane launch selects this run on success. Project the same
  // coordinator cursor on its first frame as on subsequent polls, including
  // hosts with a transport-local selection and no conversation environment.
  const viewer = (isBound || opener) && doc?.members.coordinator ? "coordinator" : null;
  const member = doc && viewer ? doc.members[viewer] : undefined;
  const visibility = derived && viewer && member ? unreadFor(derived, viewer, member) : undefined;
  // The epoch binds offsets to one verified append chain. Controls invalidate older projections.
  const key = (count: number) => count + "." + hash([derived?.rosterToken, viewer, count, derived?.lastControl]);
  const roster_key = key(rows.length);
  const matches = (token: string | undefined, known: number) =>
    !!token && known >= (derived?.lastControl ?? 0) && known <= rows.length && token === key(known);
  if (args.mode === "history") {
    const { before, before_seq, from_seq, limit = 200 } = args;
    const base = { swarm_id, roster_key };
    if (!matches(args.roster_key, Number(args.roster_key.split(".")[0])) || board[before]?.seq !== before_seq)
      return { ...base, stale: true };
    const target =
      from_seq === undefined ? Math.max(0, before - limit) : board.findIndex((p) => p.seq === from_seq);
    if (target < 0 || target >= before) return { ...base, not_found: true };
    const page = {
      ...base,
      roster_key: args.roster_key,
      before,
      offset: target,
      total_messages: board.length,
      messages: [] as BoardMessage[],
    };
    page.offset = tailStart(board, target, before, POLL_BYTES - wireSize(page) - 32);
    if (page.offset === before) throw Error("History row exceeds MCP transport size limit");
    page.messages = board.slice(page.offset, before);
    return bounded(page, "History");
  }
  const plan = dir && builtin_overview ? readPlan(dir) : null;
  const overview = dir && !plan && !view?.json ? legacy(dir) : null;
  const frames = derived ? framesOf(derived.posted, view, overview) : [];
  const catalogData = catalog(paths);
  const daemon_alive = doc?.format_version === 2 && isPidAlive(doc.daemon_pid);
  const read_only = doc?.format_version !== 2 || doc.status !== "active";
  const view_key = hash([view, plan, overview, frames]);
  const etag = hash([
    workspace,
    swarm_id,
    doc?.title,
    doc?.status,
    read_only,
    daemon_alive,
    catalogData,
    roster_key,
    view_key,
    members,
    system_attention,
    builtin_overview,
    raw_tab,
    graph_tab,
  ]);
  const meta = {
    workspace,
    swarm_id,
    swarm_dir: dir ?? null,
    status: selected?.status ?? ("idle" as const),
    member: viewer,
    lead,
    external_coordinator: lead,
    read_only,
    daemon_alive,
    server_time: new Date().toISOString(),
    etag,
  };
  if (args.etag === etag) return bounded({ ...meta, not_modified: true as const });
  const known = args.known ?? -1;
  const delta =
    known >= 0 &&
    matches(args.roster_key, known) &&
    (known === 0 ? 0 : rows[known - 1]?.seq) === args.since_seq;
  const tail = Math.max(0, board.length - Math.max(1, args.tail ?? 200));
  const offset = delta ? known : tail;
  const rank = (m: MemberInfo) => Number(/-(\d+)$/.exec(m.name)?.[1] ?? 1);
  const narrator = members
    .filter((m) => m.narrator)
    .sort((a, b) => Number(a.killed) - Number(b.killed) || rank(b) - rank(a))[0];
  const narratorInfo = narrator && {
    name: narrator.name,
    conversation_id: narrator.conversation_id,
    state: narrator.killed ? "killed" : narrator.failure ? "paused" : narrator.status,
    reason: narrator.failure?.kind,
    detail: narrator.failure?.text,
    last_read_seq: narrator.last_read_seq,
    transcript_mtime: narrator.transcript_mtime,
  };
  const snapshot: SwarmPollSnapshot = {
    ...meta,
    ...catalogData,
    has_swarm: !!doc,
    not_modified: false,
    is_delta: delta,
    head_seq: board.at(-1)?.seq ?? 0,
    total_messages: board.length,
    messages_offset: offset,
    messages: [],
    members_state: doc ? { title: doc.title, channels: doc.channels, members } : null,
    channels: doc?.channels ?? [],
    roster_key,
    view_key,
    unseen: visibility ? derived!.unseen : [],
    first_unread_seq: visibility?.first,
    non_control_count: derived?.nonControlCount ?? 0,
    first_post_ts: derived?.firstPostTs,
    channel_counts: Object.fromEntries(derived?.channelCounts ?? []),
    extra_posters: [...(derived?.extraPosters ?? [])],
    pinned_messages: [],
    builtin_overview,
    graph_tab,
    raw_tab,
    plan,
    overview,
    view,
    frames,
    system_attention,
    narrator: narratorInfo ?? null,
  };
  // A delta must represent the whole suffix after known. On overflow send
  // a fresh tail so clients never append a page across a gap.
  const header = wireSize(snapshot) + 32;
  // Always keep a join anchor. An exceptionally large roster + newest row
  // can still require the host's input-only launch and app-only first poll.
  const capacity = opener
    ? Math.min(POLL_BYTES, Math.max(OPENER_BYTES, header + (board.length ? wireSize(board.at(-1)) + 1 : 0)))
    : POLL_BYTES;
  const budget = capacity - header;
  const start = tailStart(board, offset, board.length, budget);
  if (delta && start !== known) snapshot.is_delta = false;
  snapshot.messages_offset = snapshot.is_delta ? known : Math.max(start, tail);
  if (offset < board.length && snapshot.messages_offset === board.length)
    throw Error("Newest row exceeds MCP transport size limit");
  snapshot.messages = board.slice(snapshot.messages_offset);
  const pins = derived
    ? pinnedMessages(derived, snapshot.messages_offset, frames, view?.json?.attention)
    : [];
  const room = capacity - wireSize(snapshot);
  snapshot.pinned_messages = pins.slice(tailStart(pins, 0, pins.length, room));
  return bounded(snapshot);
}

export function transcript(dir: string, member: string, since = 0, limit?: number) {
  if (!Object.hasOwn(pollRoster(dir).members, member)) throw Error("Unknown transcript member");
  const { events, total, offset } = readTranscriptPage(transcriptPath(dir, member), since, limit);
  const page = { ok: true, member, total, offset, events: [] as TranscriptEvent[] };
  let budget = POLL_BYTES - wireSize(page);
  for (const event of events) {
    budget -= wireSize(event) + 1;
    if (budget < 0) break;
    page.events.push(event);
  }
  if (events.length && !page.events.length) throw Error("Transcript event exceeds MCP transport size limit");
  return page;
}
const MEDIA_CHUNK_BYTES = 1_572_864;
export function loadSafeMedia(
  s: SwarmSummaryEntry,
  path: string,
  offset?: number,
  maxBytes = MEDIA_CHUNK_BYTES,
) {
  const dir = s.swarm_dir;
  const d = readMembersDoc(dir);
  const registered = framesOf(
    postedFrames(d, new BoardStore(dir).readAll()),
    viewAt(dir),
    readPlan(dir) ? null : legacy(dir),
  );
  if (!registered.some((f) => f.path === path)) throw Error("Unregistered frame");
  const workspace = realpathSync(s.workspace);
  const file = realpathSync(resolve(workspace, path));
  if (
    !file.startsWith(workspace + sep) ||
    (file.startsWith(join(workspace, ".swarm") + sep) && !file.startsWith(realpathSync(dir) + sep))
  )
    throw Error("Media outside selected run");
  const mime: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
  };
  const type = mime[extname(file).toLowerCase()],
    stat = statSync(file);
  if (!type || !stat.isFile() || stat.size > 8 * 1024 * 1024)
    throw Error("Expected registered PNG, JPEG or WebP up to 8 MiB");
  const start = offset ?? 0;
  if (
    !Number.isSafeInteger(start) ||
    start < 0 ||
    start >= stat.size ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 3
  )
    throw Error("Invalid media byte range");
  const direct = offset === undefined && stat.size <= MEDIA_CHUNK_BYTES;
  const limit = direct ? stat.size : Math.min(maxBytes, MEDIA_CHUNK_BYTES);
  const remaining = stat.size - start;
  const length = remaining > limit ? limit - (limit % 3) : remaining;
  // Reopen and verify the same bounded regular file for every page, including
  // the header when reading a later offset. Never cache a frame capability.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    function checkFile() {
      const current = fstatSync(fd);
      if (
        !current.isFile() ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino ||
        current.size !== stat.size ||
        current.mtimeMs !== stat.mtimeMs ||
        realpathSync(file) !== file
      )
        throw Error("Frame changed while reading");
    }
    function read(start: number, length: number) {
      const data = Buffer.alloc(length);
      for (let n = 0; n < length;) {
        const count = readSync(fd, data, n, length - n, start + n);
        if (!count) throw Error("Frame changed while reading");
        n += count;
      }
      return data;
    }
    checkFile();
    const header = read(0, Math.min(stat.size, 12));
    if (
      type === "image/png"
        ? !header.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
        : type === "image/jpeg"
          ? header[0] !== 0xff || header[1] !== 0xd8
          : header.toString("latin1", 0, 4) !== "RIFF" || header.toString("latin1", 8, 12) !== "WEBP"
    )
      throw Error("Invalid image content");
    const data = read(start, length).toString("base64");
    checkFile();
    const meta = { ok: true, mime_type: type, total_bytes: stat.size, complete: length === remaining };
    if (direct) return { ...meta, data_url: "data:" + type + ";base64," + data };
    return {
      ...meta,
      chunk_base64: data,
      offset: start,
      next_offset: start + length,
      mtime_ms: stat.mtimeMs,
    };
  } finally {
    closeSync(fd);
  }
}
