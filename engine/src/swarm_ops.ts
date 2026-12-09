import { copyFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { BoardStore, CursorTracker } from "./board_store";
import {
  ALL_CHANNELS,
  MAIN_CHANNEL,
  buildChannelRegistry,
  computeMemberBoardView,
  effectiveChannels,
  messageWakesMember,
  validateChannelName,
} from "./channels";
import { loadConfig, modelSpec, type EngineConfig, type ModelSpec } from "./config";
import { ControlChannel } from "./control";
import { atomicWriteJson, ensureDir, nowIso, readJson, sleep, truncate, withFileLock } from "./fsx";
import type {
  BoardMessage,
  ChannelControl,
  ChannelInfo,
  MemberRecord,
  MembersDoc,
  ModelAlias,
  PhaseInfo,
  Tier,
  ViewDoc,
  WakeMode,
  WorkspaceMode,
} from "./types";
import { GitWorkspace } from "./wave0_worktree";

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const FORBIDDEN_WORKER_NAMES = new Set(["all", "here", "main", "coordinator", "system", "user"]);
const COORDINATOR_NAMES = new Set(["fable-master", "coordinator", "gemini-liaison", "user"]);
const COORDINATOR_ROLES = new Set(["coordinator", "liaison", "operator"]);

export interface MemberHistoryEntry {
  ts: string;
  kind: "brief" | "read" | "reply" | "model_switch";
  seq?: number;
  text: string;
}

export interface MemberHistoryDoc {
  agent: string;
  forked_from?: string;
  model_alias?: ModelAlias;
  entries: MemberHistoryEntry[];
}

export function memberHistoryFile(runDir: string, agent: string): string {
  const safe = agent.replace(/[^A-Za-z0-9_-]/g, "_");
  return join(runDir, "beads", "members", `${safe}.json`);
}

export function readMemberHistory(runDir: string, agent: string): MemberHistoryDoc {
  const disk = readJson<MemberHistoryDoc>(memberHistoryFile(runDir, agent));
  return disk && Array.isArray(disk.entries) ? disk : { agent, entries: [] };
}

export function appendMemberHistory(
  runDir: string,
  agent: string,
  entry: Omit<MemberHistoryEntry, "ts"> & { ts?: string },
  patch: Partial<Pick<MemberHistoryDoc, "forked_from" | "model_alias">> = {}
): MemberHistoryDoc {
  const file = memberHistoryFile(runDir, agent);
  return withFileLock(`${file}.lock`, () => {
    const doc = readMemberHistory(runDir, agent);
    Object.assign(doc, patch);
    doc.entries.push({ ...entry, ts: entry.ts ?? nowIso(), text: truncate(entry.text, 1600) });
    if (doc.entries.length > 24) doc.entries = doc.entries.slice(-24);
    atomicWriteJson(file, doc);
    return doc;
  });
}

function defaultMembersDoc(): MembersDoc {
  const phase: PhaseInfo = { index: 1, total: 4, label: "Swarm Active" };
  return { title: "Triad Swarm", tier: "M" as Tier, phase, members: {} };
}

export function mutateMembersDoc<T>(runDir: string, fn: (doc: MembersDoc) => T): T {
  const file = join(runDir, "members.json");
  const lock = join(runDir, "members.json.lock");
  return withFileLock(lock, () => {
    const disk = readJson<Partial<MembersDoc>>(file);
    const base = defaultMembersDoc();
    const doc: MembersDoc = {
      title: typeof disk?.title === "string" && disk.title ? disk.title : base.title,
      tier: (disk?.tier as Tier) ?? base.tier,
      phase: disk?.phase && typeof disk.phase === "object" ? { ...base.phase, ...disk.phase } : base.phase,
      ...(Array.isArray(disk?.channels) ? { channels: disk.channels } : {}),
      members: disk?.members && typeof disk.members === "object" && !Array.isArray(disk.members) ? { ...disk.members } : {},
    };
    const result = fn(doc);
    atomicWriteJson(file, doc);
    return result;
  });
}

function updateCursorRead(runDir: string, agent: string, seq: number): void {
  withFileLock(join(runDir, "cursors.json.lock"), () => {
    const cursors = new CursorTracker(runDir);
    cursors.markRead(agent, seq);
    cursors.save();
  });
}

export function resolveModelAlias(cfg: EngineConfig, query?: string, fallbackAlias?: ModelAlias): { alias: ModelAlias; spec: ModelSpec } {
  const entries = Object.entries(cfg.models.models) as Array<[ModelAlias, ModelSpec]>;
  if (!query || !query.trim()) {
    const alias = fallbackAlias ?? cfg.models.routing.squads.medium.worker;
    return { alias, spec: modelSpec(cfg, alias) };
  }
  const needle = query.trim().toLowerCase();
  const hit = entries.find(
    ([alias, spec]) =>
      alias.toLowerCase() === needle ||
      spec.slug.toLowerCase() === needle ||
      spec.board_model.toLowerCase() === needle ||
      spec.display_name.toLowerCase() === needle
  );
  if (!hit) {
    const valid = entries.map(([a, s]) => `${a} (${s.display_name})`).join(", ");
    throw new Error(`Unknown model "${query}". Available models in models.json: ${valid}`);
  }
  return { alias: hit[0], spec: hit[1] };
}

export function inferAliasFromBoardModel(cfg: EngineConfig, boardModel?: string): ModelAlias | undefined {
  if (!boardModel) return undefined;
  const needle = boardModel.toLowerCase();
  const entries = Object.entries(cfg.models.models) as Array<[ModelAlias, ModelSpec]>;
  const exact = entries.find(
    ([alias, spec]) =>
      alias.toLowerCase() === needle ||
      spec.board_model.toLowerCase() === needle ||
      spec.slug.toLowerCase() === needle ||
      spec.display_name.toLowerCase() === needle
  );
  return exact?.[0];
}

function isCoordinator(caller: string, doc: MembersDoc): boolean {
  if (COORDINATOR_NAMES.has(caller)) return true;
  const rec = doc.members[caller];
  return Boolean(rec && COORDINATOR_ROLES.has(rec.role));
}

function validateWorkerBaseName(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!WORKER_NAME_RE.test(clean) || FORBIDDEN_WORKER_NAMES.has(clean) || clean.startsWith("coordinator-")) {
    throw new Error(
      `Invalid worker name "${raw}": must match /^[a-z0-9][a-z0-9_-]{0,23}$/ and cannot be all, main, here, system, user, or coordinator*.`
    );
  }
  return clean;
}

// ---------------------------------------------------------------- swarm_post

export interface SwarmPostOptions {
  runDir: string;
  agent: string;
  text: string;
  channel?: string;
  role?: string;
  model?: string;
  kind?: BoardMessage["kind"];
}

export interface SwarmPostResult {
  ok: true;
  message: BoardMessage;
  woke_members: string[];
  channels: ChannelInfo[];
}

export function swarmPost(opts: SwarmPostOptions): SwarmPostResult {
  const runDir = resolve(opts.runDir);
  const text = String(opts.text ?? "").trim();
  if (!text) throw new Error("swarm_post requires non-empty `text`.");
  const channel = opts.channel && opts.channel.trim() && opts.channel.trim().toLowerCase() !== MAIN_CHANNEL
    ? validateChannelName(opts.channel)
    : MAIN_CHANNEL;

  const board = new BoardStore(runDir);
  const preMsgs = board.readAll();
  const preRegistry = buildChannelRegistry(preMsgs);
  if (channel !== MAIN_CHANNEL) {
    const existing = preRegistry.find((c) => c.name === channel);
    if (existing?.archived) {
      throw new Error(`Channel "#${channel}" is archived and cannot receive new posts.`);
    }
  }

  const snap = readJson<MembersDoc>(join(runDir, "members.json"));
  const senderRec = snap?.members?.[opts.agent];
  if (senderRec && (senderRec.killed || senderRec.status === "killed")) {
    throw new Error(`Member "@${opts.agent}" has been killed and cannot post to the board.`);
  }
  const rosterNames = Object.keys(snap?.members ?? {});

  const message = board.append({
    agent: opts.agent,
    role: opts.role ?? senderRec?.role ?? (opts.agent === "user" ? "operator" : "worker"),
    model: opts.model ?? senderRec?.model ?? (opts.agent === "user" ? "human" : undefined),
    text,
    channel,
    kind: opts.kind ?? "post",
    rosterNames,
  });

  const allMsgs = [...preMsgs, message];
  const channels = buildChannelRegistry(allMsgs);
  const wokeMembers: string[] = [];

  mutateMembersDoc(runDir, (doc) => {
    doc.channels = channels;
    const sender = doc.members[opts.agent];
    if (sender) {
      sender.last_read_seq = Math.max(sender.last_read_seq ?? 0, message.seq);
      sender.updated_at = nowIso();
    }
    for (const [name, rec] of Object.entries(doc.members)) {
      if (name === opts.agent) continue;
      if (messageWakesMember(name, rec, message, channels)) {
        rec.last_nudged_seq = Math.max(rec.last_nudged_seq ?? 0, message.seq);
        rec.updated_at = nowIso();
        wokeMembers.push(name);
      }
    }
  });
  updateCursorRead(runDir, opts.agent, message.seq);

  const viewFile = join(runDir, "view.json");
  const viewDisk = readJson<ViewDoc>(viewFile);
  if (viewDisk && message.seq > (viewDisk.as_of_seq ?? 0)) {
    viewDisk.as_of_seq = message.seq;
    atomicWriteJson(viewFile, viewDisk);
  }

  return { ok: true, message, woke_members: wokeMembers, channels };
}

// ---------------------------------------------------------------- swarm_read

export interface SwarmReadOptions {
  runDir: string;
  agent: string;
  sinceSeq?: number;
  channel?: string;
  unreadOnly?: boolean;
  limit?: number;
  markRead?: boolean;
}

export interface SwarmReadResult {
  ok: true;
  agent: string;
  head_seq: number;
  unread_before: number;
  last_read_seq: number;
  messages: BoardMessage[];
  channels: ChannelInfo[];
}

export function swarmRead(opts: SwarmReadOptions): SwarmReadResult {
  const runDir = resolve(opts.runDir);
  const board = new BoardStore(runDir);
  const allMsgs = board.readAll();
  const headSeq = allMsgs.length > 0 ? allMsgs[allMsgs.length - 1].seq : 0;
  const doc = readJson<MembersDoc>(join(runDir, "members.json")) ?? defaultMembersDoc();
  const member: Pick<MemberRecord, "role" | "channels" | "last_read_seq"> = doc.members[opts.agent] ?? {
    role: COORDINATOR_NAMES.has(opts.agent) ? "coordinator" : "worker",
    channels: null,
    last_read_seq: 0,
  };

  const view = computeMemberBoardView(opts.agent, member, allMsgs);
  let filtered = opts.unreadOnly ? view.unread : view.visible;
  if (typeof opts.sinceSeq === "number" && Number.isFinite(opts.sinceSeq)) {
    filtered = filtered.filter((m) => m.seq > (opts.sinceSeq as number));
  }
  if (opts.channel && opts.channel.trim()) {
    const targetCh = opts.channel.trim().replace(/^#/, "").toLowerCase();
    filtered = filtered.filter((m) => (m.channel || MAIN_CHANNEL) === targetCh);
  }
  const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
  if (filtered.length > limit) filtered = filtered.slice(-limit);

  let nextReadSeq = member.last_read_seq ?? 0;
  if (opts.markRead !== false && headSeq > nextReadSeq) {
    nextReadSeq = headSeq;
    mutateMembersDoc(runDir, (mDoc) => {
      if (mDoc.members[opts.agent]) {
        mDoc.members[opts.agent].last_read_seq = Math.max(mDoc.members[opts.agent].last_read_seq ?? 0, headSeq);
        mDoc.members[opts.agent].updated_at = nowIso();
      }
      mDoc.channels = view.registry;
    });
    updateCursorRead(runDir, opts.agent, headSeq);
  }

  return {
    ok: true,
    agent: opts.agent,
    head_seq: headSeq,
    unread_before: view.unreadCount,
    last_read_seq: nextReadSeq,
    messages: filtered,
    channels: view.registry,
  };
}

// ---------------------------------------------------------------- swarm_wait

export interface SwarmWaitOptions {
  runDir: string;
  agent: string;
  sinceSeq?: number;
  wakeMode?: WakeMode;
  timeoutMs?: number;
  park?: boolean;
}

export interface SwarmWaitResult {
  ok: boolean;
  woke: boolean;
  parked: boolean;
  timed_out?: boolean;
  reason?: string;
  wake_mode: WakeMode;
  head_seq: number;
  messages: BoardMessage[];
}

export async function swarmWait(opts: SwarmWaitOptions): Promise<SwarmWaitResult> {
  const runDir = resolve(opts.runDir);
  const wakeMode: WakeMode = opts.wakeMode === "anything" ? "anything" : "mentions";
  const board = new BoardStore(runDir);
  const control = new ControlChannel(runDir);

  const checkWaking = (baseline: number): { headSeq: number; killed: boolean; waking: BoardMessage[]; unread: BoardMessage[] } => {
    const msgs = board.readAll();
    const headSeq = msgs.length > 0 ? msgs[msgs.length - 1].seq : 0;
    const registry = buildChannelRegistry(msgs);
    const doc = readJson<MembersDoc>(join(runDir, "members.json")) ?? defaultMembersDoc();
    const rec: MemberRecord = doc.members[opts.agent] ?? {
      role: "worker",
      model: "worker",
      provider: "claude",
      status: "waiting",
      activity: "",
      steps: 0,
      last_read_seq: baseline,
      wake_mode: wakeMode,
      updated_at: nowIso(),
    };
    if (rec.killed || rec.status === "killed") {
      return { headSeq, killed: true, waking: [], unread: [] };
    }
    const candidateRec = { ...rec, wake_mode: wakeMode, last_read_seq: baseline };
    const waking = msgs.filter((m) => m.seq > baseline && messageWakesMember(opts.agent, candidateRec, m, registry));
    const view = computeMemberBoardView(opts.agent, candidateRec, msgs, registry);
    return { headSeq, killed: false, waking, unread: view.unread };
  };

  const initialDoc = readJson<MembersDoc>(join(runDir, "members.json"));
  const baselineSeq =
    typeof opts.sinceSeq === "number" && Number.isFinite(opts.sinceSeq)
      ? opts.sinceSeq
      : (initialDoc?.members?.[opts.agent]?.last_read_seq ?? 0);

  // Fast path: check before parking in case a peer already replied!
  const immediate = checkWaking(baselineSeq);
  if (immediate.killed) {
    return { ok: false, woke: false, parked: true, reason: "killed", wake_mode: wakeMode, head_seq: immediate.headSeq, messages: [] };
  }
  if (immediate.waking.length > 0) {
    mutateMembersDoc(runDir, (doc) => {
      const m = doc.members[opts.agent];
      if (m) {
        m.status = "working";
        m.wake_mode = wakeMode;
        m.wait_since = null;
        m.last_read_seq = Math.max(m.last_read_seq ?? 0, immediate.headSeq);
        m.activity = `Woken by @${immediate.waking[immediate.waking.length - 1].agent}`;
        m.updated_at = nowIso();
      }
    });
    updateCursorRead(runDir, opts.agent, immediate.headSeq);
    return {
      ok: true,
      woke: true,
      parked: false,
      wake_mode: wakeMode,
      head_seq: immediate.headSeq,
      messages: immediate.unread.length > 0 ? immediate.unread : immediate.waking,
    };
  }

  // Put member into waiting state on the board
  mutateMembersDoc(runDir, (doc) => {
    const m = doc.members[opts.agent];
    if (m && !m.killed && m.status !== "killed") {
      m.status = "waiting";
      m.wake_mode = wakeMode;
      m.wait_since = nowIso();
      m.activity = wakeMode === "anything" ? "Waiting on board (for any post)" : "Waiting on board (for @mentions)";
      m.updated_at = nowIso();
    }
  });

  if (opts.park || opts.timeoutMs === 0) {
    return {
      ok: true,
      woke: false,
      parked: true,
      wake_mode: wakeMode,
      head_seq: immediate.headSeq,
      messages: [],
    };
  }

  const maxWait = Math.max(200, Math.min(180000, opts.timeoutMs ?? 30000));
  const deadline = Date.now() + maxWait;

  while (Date.now() < deadline) {
    const ctrlStatus = control.read().status;
    if (ctrlStatus === "aborted" || ctrlStatus === "paused") {
      return {
        ok: true,
        woke: false,
        parked: true,
        reason: ctrlStatus,
        wake_mode: wakeMode,
        head_seq: board.headSeq(),
        messages: [],
      };
    }

    await sleep(150);
    const polled = checkWaking(baselineSeq);
    if (polled.killed) {
      return { ok: false, woke: false, parked: true, reason: "killed", wake_mode: wakeMode, head_seq: polled.headSeq, messages: [] };
    }
    if (polled.waking.length > 0) {
      mutateMembersDoc(runDir, (doc) => {
        const m = doc.members[opts.agent];
        if (m) {
          m.status = "working";
          m.wake_mode = wakeMode;
          m.wait_since = null;
          m.last_read_seq = Math.max(m.last_read_seq ?? 0, polled.headSeq);
          m.activity = `Woken by @${polled.waking[polled.waking.length - 1].agent}`;
          m.updated_at = nowIso();
        }
      });
      updateCursorRead(runDir, opts.agent, polled.headSeq);
      return {
        ok: true,
        woke: true,
        parked: false,
        wake_mode: wakeMode,
        head_seq: polled.headSeq,
        messages: polled.unread.length > 0 ? polled.unread : polled.waking,
      };
    }
  }

  return {
    ok: true,
    woke: false,
    parked: true,
    timed_out: true,
    wake_mode: wakeMode,
    head_seq: board.headSeq(),
    messages: [],
  };
}

// ---------------------------------------------------------------- swarm (roster & channels)

export type SwarmAction = "status" | "models" | "add" | "model" | "kill" | "title" | "channel";

export interface SwarmManageInput {
  cfg?: EngineConfig;
  runDir: string;
  workspace?: string;
  caller: string;
  action: SwarmAction;
  // add / model / kill
  name?: string;
  brief?: string;
  model?: string;
  n?: number;
  tasks?: string[];
  workspaceMode?: WorkspaceMode;
  fork?: string;
  role?: string;
  // models
  all?: boolean;
  // title
  title?: string;
  // channel
  channelOp?: ChannelControl["op"];
  channel?: string;
  topic?: string;
  members?: string[];
}

function provisionWorkerWorkspace(
  cfg: EngineConfig,
  runDir: string,
  workspace: string | undefined,
  workerName: string,
  mode: WorkspaceMode,
  callerWorktree?: string | null
): string | null {
  if (!workspace || !existsSync(workspace)) return callerWorktree ?? null;
  if (mode === "inherit") {
    if (callerWorktree && existsSync(callerWorktree)) return callerWorktree;
    return workspace;
  }
  const brief = readJson<{ mission_id?: string; base_ref?: string }>(join(runDir, "brief.json"));
  const missionId = brief?.mission_id ?? "swarm";
  const git = new GitWorkspace(workspace, missionId, cfg.models.worktree.commit_author, cfg.models.worktree.symlink_if_present);
  try {
    git.assertRepo();
    git.ensureExcluded();
    git.createIntegrationBranch(brief?.base_ref ?? "HEAD");
    const wt = git.provisionWorktree(`member-${workerName}`);
    return wt.path;
  } catch {
    return callerWorktree ?? workspace;
  }
}

function removeWorkerWorkspace(cfg: EngineConfig, runDir: string, workspace: string | undefined, workerName: string): void {
  if (!workspace || !existsSync(workspace)) return;
  const brief = readJson<{ mission_id?: string }>(join(runDir, "brief.json"));
  const missionId = brief?.mission_id ?? "swarm";
  const git = new GitWorkspace(workspace, missionId, cfg.models.worktree.commit_author, cfg.models.worktree.symlink_if_present);
  try {
    git.removeWorktree(`member-${workerName}`);
  } catch {
    // best-effort cleanup
  }
}

export function swarmManage(input: SwarmManageInput): Record<string, unknown> {
  const cfg = input.cfg ?? loadConfig();
  const runDir = resolve(input.runDir);
  const caller = input.caller || "user";
  const board = new BoardStore(runDir);

  if (input.action === "models") {
    const models = Object.entries(cfg.models.models).map(([alias, spec]) => ({
      alias,
      slug: spec.slug,
      runtime: spec.runtime,
      provider: spec.provider,
      display_name: spec.display_name,
      board_model: spec.board_model,
      context_window_tokens: spec.context_window_tokens,
    }));
    return { ok: true, action: "models", models };
  }

  if (input.action === "status") {
    const msgs = board.readAll();
    const registry = buildChannelRegistry(msgs);
    const doc = readJson<MembersDoc>(join(runDir, "members.json")) ?? defaultMembersDoc();
    const members = Object.entries(doc.members).map(([name, rec]) => {
      const view = computeMemberBoardView(name, rec, msgs, registry);
      return {
        name,
        role: rec.role,
        model: rec.model,
        provider: rec.provider,
        status: rec.status,
        activity: rec.activity,
        steps: rec.steps,
        wake_mode: rec.wake_mode ?? "mentions",
        unread: view.unreadCount,
        last_read_seq: rec.last_read_seq,
        last_nudged_seq: rec.last_nudged_seq ?? 0,
        added_by: rec.added_by ?? null,
        workspace_mode: rec.workspace_mode ?? "inherit",
        channels: effectiveChannels(rec.role, rec.channels, name),
        killed: Boolean(rec.killed || rec.status === "killed"),
      };
    });
    return {
      ok: true,
      action: "status",
      title: doc.title,
      tier: doc.tier,
      phase: doc.phase,
      head_seq: msgs.length > 0 ? msgs[msgs.length - 1].seq : 0,
      channels: registry,
      members,
    };
  }

  if (input.action === "title") {
    const nextTitle = String(input.title ?? "").trim();
    if (!nextTitle) throw new Error("swarm action 'title' requires non-empty `title`.");
    mutateMembersDoc(runDir, (doc) => {
      if (!isCoordinator(caller, doc)) {
        throw new Error(`Only the coordinator can rename the swarm (caller: "@${caller}").`);
      }
      doc.title = truncate(nextTitle, 140);
    });
    const viewFile = join(runDir, "view.json");
    const view = readJson<ViewDoc>(viewFile);
    if (view) {
      view.headline = truncate(nextTitle, 140);
      atomicWriteJson(viewFile, view);
    }
    return { ok: true, action: "title", title: truncate(nextTitle, 140) };
  }

  if (input.action === "add") {
    if (!input.name) throw new Error("swarm action 'add' requires `name`.");
    const baseName = validateWorkerBaseName(input.name);
    const briefText = String(input.brief ?? "").trim();
    if (!briefText) throw new Error("swarm action 'add' requires a public `brief` describing what the worker owns and what done looks like.");

    const currentDoc = readJson<MembersDoc>(join(runDir, "members.json")) ?? defaultMembersDoc();
    const callerRec = currentDoc.members[caller];
    if (callerRec && (callerRec.killed || callerRec.status === "killed")) {
      throw new Error(`Killed member "@${caller}" cannot add workers.`);
    }
    const inheritedAlias = inferAliasFromBoardModel(cfg, callerRec?.model);
    const resolvedModel = resolveModelAlias(cfg, input.model, inheritedAlias);
    const wsMode: WorkspaceMode = input.workspaceMode ?? "inherit";

    const tasks = Array.isArray(input.tasks) && input.tasks.length > 0 ? input.tasks.map((t) => String(t)) : null;
    const count = tasks ? tasks.length : Math.max(1, Math.min(16, input.n ?? 1));
    const specs: Array<{ workerName: string; fullBrief: string }> = [];
    if ( !tasks && (input.n === undefined || input.n <= 1)) {
      specs.push({ workerName: baseName, fullBrief: briefText });
    } else {
      for (let i = 0; i < count; i += 1) {
        const suffix = `${baseName}-${i + 1}`;
        validateWorkerBaseName(suffix);
        const sliceNote = tasks ? `\n\nAssigned slice (${i + 1}/${count}): ${tasks[i]}` : "";
        specs.push({ workerName: suffix, fullBrief: `${briefText}${sliceNote}` });
      }
    }

    const startSeq = board.headSeq();
    mutateMembersDoc(runDir, (doc) => {
      for (const s of specs) {
        const existing = doc.members[s.workerName];
        if (existing && (existing.killed || existing.status === "killed")) {
          throw new Error(`Worker "@${s.workerName}" was killed and cannot be revived; add a new worker under a fresh name.`);
        }
        if (existing) {
          throw new Error(`Member "@${s.workerName}" already exists on the roster.`);
        }
      }

      for (const s of specs) {
        const wtPath = provisionWorkerWorkspace(cfg, runDir, input.workspace, s.workerName, wsMode, callerRec?.worktree_path);
        doc.members[s.workerName] = {
          role: input.role?.trim() || (isCoordinator(caller, doc) ? "worker" : "helper"),
          model: resolvedModel.spec.board_model,
          provider: resolvedModel.spec.provider,
          status: "waiting",
          activity: `Added by @${caller} · awaiting wakeup`,
          steps: 0,
          last_read_seq: startSeq,
          wake_mode: "mentions",
          wait_since: nowIso(),
          added_by: caller,
          workspace_mode: wsMode,
          worktree_path: wtPath,
          brief: truncate(s.fullBrief, 1200),
          updated_at: nowIso(),
        };
      }
    });

    // Optional conversation fork from an existing member
    if (input.fork) {
      const forkSource = input.fork === "coordinator" ? "fable-master" : input.fork;
      const srcFile = memberHistoryFile(runDir, forkSource);
      for (const s of specs) {
        if (existsSync(srcFile)) {
          const dstFile = memberHistoryFile(runDir, s.workerName);
          ensureDir(join(dstFile, ".."));
          copyFileSync(srcFile, dstFile);
        }
        appendMemberHistory(
          runDir,
          s.workerName,
          { kind: "brief", text: `Forked from @${forkSource}. Assignment from @${caller}: ${s.fullBrief}` },
          { forked_from: forkSource, model_alias: resolvedModel.alias }
        );
      }
    } else {
      for (const s of specs) {
        appendMemberHistory(
          runDir,
          s.workerName,
          { kind: "brief", text: `Assignment from @${caller}: ${s.fullBrief}` },
          { model_alias: resolvedModel.alias }
        );
      }
    }

    for (const s of specs) {
      updateCursorRead(runDir, s.workerName, startSeq);
    }

    // Post public assignment brief(s) on the board mentioning each spawned worker
    const posts: BoardMessage[] = [];
    if (tasks) {
      for (const s of specs) {
        posts.push(swarmPost({ runDir, agent: caller, text: `@${s.workerName} ${s.fullBrief}` }).message);
      }
    } else if (specs.length > 1) {
      const mentions = specs.map((s) => `@${s.workerName}`).join(" ");
      posts.push(swarmPost({ runDir, agent: caller, text: `${mentions} ${briefText}` }).message);
    } else {
      posts.push(swarmPost({ runDir, agent: caller, text: `@${specs[0].workerName} ${specs[0].fullBrief}` }).message);
    }

    return {
      ok: true,
      action: "add",
      added: specs.map((s) => s.workerName),
      model: resolvedModel.spec.board_model,
      provider: resolvedModel.spec.provider,
      workspace_mode: wsMode,
      posts: posts.map((p) => p.seq),
    };
  }

  if (input.action === "model") {
    const target = (input.name?.trim() || caller).toLowerCase();
    if (!input.model) throw new Error("swarm action 'model' requires `model`.");
    const resolvedModel = resolveModelAlias(cfg, input.model);

    mutateMembersDoc(runDir, (doc) => {
      const rec = doc.members[target];
      if (!rec) throw new Error(`Member "@${target}" does not exist.`);
      if (rec.killed || rec.status === "killed") throw new Error(`Member "@${target}" has been killed and cannot switch models.`);
      if (!isCoordinator(caller, doc) && target !== caller && rec.added_by !== caller) {
        throw new Error(`"@${caller}" may only switch models on itself or helpers it added (not "@${target}").`);
      }
      if (rec.status === "working" && target !== caller) {
        throw new Error(`Member "@${target}" is currently working; wait for it to enter 'waiting' before switching its model.`);
      }
      rec.model = resolvedModel.spec.board_model;
      rec.provider = resolvedModel.spec.provider;
      rec.activity = `Switched to ${resolvedModel.spec.display_name}`;
      rec.updated_at = nowIso();
    });

    appendMemberHistory(
      runDir,
      target,
      { kind: "model_switch", text: `Model switched to ${resolvedModel.spec.display_name} (${resolvedModel.spec.board_model}) by @${caller}.` },
      { model_alias: resolvedModel.alias }
    );
    const notice = swarmPost({
      runDir,
      agent: caller,
      kind: "system",
      text: `Switched @${target} to **${resolvedModel.spec.display_name}** (\`${resolvedModel.spec.board_model}\`).`,
    });

    return {
      ok: true,
      action: "model",
      member: target,
      model: resolvedModel.spec.board_model,
      display_name: resolvedModel.spec.display_name,
      provider: resolvedModel.spec.provider,
      seq: notice.message.seq,
    };
  }

  if (input.action === "kill") {
    if (!input.name) throw new Error("swarm action 'kill' requires `name`.");
    const target = input.name.trim().toLowerCase();
    if (target === "fable-master" || target === "gemini-liaison") {
      throw new Error(`Core member "@${target}" cannot be killed.`);
    }

    let wsMode: WorkspaceMode = "inherit" as WorkspaceMode;
    mutateMembersDoc(runDir, (doc) => {
      const rec = doc.members[target];
      if (!rec) throw new Error(`Member "@${target}" does not exist.`);
      if (!isCoordinator(caller, doc) && rec.added_by !== caller) {
        throw new Error(`"@${caller}" may only kill helpers it added (not "@${target}").`);
      }
      wsMode = rec.workspace_mode ?? "inherit";
      rec.status = "killed";
      rec.killed = true;
      rec.wait_since = null;
      rec.worktree_path = null;
      rec.activity = `Killed by @${caller}`;
      rec.updated_at = nowIso();
    });

    if (wsMode !== "inherit") {
      removeWorkerWorkspace(cfg, runDir, input.workspace, target);
    }

    const post = board.append({
      agent: caller,
      kind: "control",
      text: `Ended worker @${target} permanently.`,
      rosterNames: Object.keys((readJson<MembersDoc>(join(runDir, "members.json")) ?? defaultMembersDoc()).members),
    });

    return { ok: true, action: "kill", killed: target, seq: post.seq };
  }

  if (input.action === "channel") {
    const op = input.channelOp ?? "create";
    if (!input.channel) throw new Error(`swarm channel '${op}' requires \`channel\`.`);
    const ch = validateChannelName(input.channel);
    const prevMap: Record<string, string[] | null> = {};
    const nextMap: Record<string, string[] | null> = {};
    let targetMembers: string[] = [];

    if (op === "subscribe" || op === "unsubscribe") {
      targetMembers = Array.isArray(input.members) && input.members.length > 0 ? input.members : [caller];
      mutateMembersDoc(runDir, (doc) => {
        for (const mName of targetMembers) {
          const rec = doc.members[mName];
          if (!rec) continue;
          const prev = Array.isArray(rec.channels) ? [...rec.channels] : null;
          prevMap[mName] = prev;
          const eff = effectiveChannels(rec.role, prev, mName);
          if (eff.includes(ALL_CHANNELS)) {
            nextMap[mName] = prev;
            continue;
          }
          const set = new Set(prev ?? []);
          if (op === "subscribe") set.add(ch);
          else set.delete(ch);
          const next = Array.from(set);
          rec.channels = next;
          rec.updated_at = nowIso();
          nextMap[mName] = next;
        }
      });
    }

    const control: ChannelControl = {
      op,
      channel: ch,
      ...(op === "create" && input.topic ? { topic: truncate(input.topic.trim(), 200) } : {}),
      ...(targetMembers.length > 0 ? { members: targetMembers, prev: prevMap, next: nextMap } : {}),
    };

    const summaryText =
      op === "create"
        ? `Created channel #${ch}${input.topic ? ` — ${truncate(input.topic.trim(), 120)}` : ""}`
        : op === "archive"
          ? `Archived channel #${ch}`
          : op === "subscribe"
            ? `Subscribed ${targetMembers.map((m) => `@${m}`).join(", ")} to #${ch}`
            : `Unsubscribed ${targetMembers.map((m) => `@${m}`).join(", ")} from #${ch}`;

    const msg = board.append({
      agent: caller,
      channel: ch,
      kind: "control",
      control,
      text: summaryText,
    });

    const registry = buildChannelRegistry(board.readAll());
    mutateMembersDoc(runDir, (doc) => {
      doc.channels = registry;
    });

    // When creating a channel with initial members, subscribe them automatically
    if (op === "create") {
      const autoMembers = Array.from(new Set([caller, ...(input.members ?? [])]));
      if (autoMembers.length > 0) {
        swarmManage({
          cfg,
          runDir,
          workspace: input.workspace,
          caller,
          action: "channel",
          channelOp: "subscribe",
          channel: ch,
          members: autoMembers,
        });
      }
    }

    return { ok: true, action: "channel", op, channel: ch, seq: msg.seq, channels: buildChannelRegistry(board.readAll()) };
  }

  throw new Error(`Unsupported swarm action "${String(input.action)}"`);
}
