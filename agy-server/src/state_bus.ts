import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, normalize, resolve, sep } from "node:path";
import type {
  AttentionAlert,
  BeadMissionState,
  BoardMessage,
  BoardPollSnapshot,
  ChannelControl,
  ChannelInfo,
  ConfiguredModelOption,
  MemberInfo,
  NormalizedMembers,
  NormalizedView,
  OutboxEventItem,
  PhaseInfo,
  ProposalCard,
  ProposalsSection,
  RatchetRule,
  ReviewFinding,
  ReviewerVerdict,
  ReviewsSection,
  RunSummaryEntry,
  ScreenshotEntry,
  WorkstreamCard,
} from "./types.js";

export interface ServerPaths {
  pluginRoot: string;
  dataDir: string;
  uiHtmlPath: string;
  engineBinPath: string;
}

interface ActiveRunsFile {
  last_workspace?: string;
  last_run_dir?: string;
  last_mission_id?: string;
  runs: RunSummaryEntry[];
}

function isUnexpandedVar(val: string | undefined): boolean {
  return !val || val.includes("${");
}

export function resolveServerPaths(argv: string[]): ServerPaths {
  let cliPluginRoot: string | undefined;
  let cliDataDir: string | undefined;

  for (const arg of argv) {
    if (arg.startsWith("--plugin-root=")) {
      cliPluginRoot = arg.slice("--plugin-root=".length);
    } else if (arg.startsWith("--data-dir=")) {
      cliDataDir = arg.slice("--data-dir=".length);
    }
  }

  // Fallback to 2 levels above agy-server/dist/index.cjs
  const fallbackRoot = resolve(__dirname, "..", "..");
  const rawRoot = !isUnexpandedVar(cliPluginRoot)
    ? cliPluginRoot!
    : !isUnexpandedVar(process.env.TRIAD_PLUGIN_ROOT)
      ? process.env.TRIAD_PLUGIN_ROOT!
      : !isUnexpandedVar(process.env.PLUGIN_ROOT)
        ? process.env.PLUGIN_ROOT!
        : fallbackRoot;

  const pluginRoot = resolve(rawRoot);

  const fallbackDataDir = resolve(homedir(), ".gemini", "antigravity", "triad-swarm-data");
  const rawData = !isUnexpandedVar(cliDataDir)
    ? cliDataDir!
    : !isUnexpandedVar(process.env.TRIAD_PLUGIN_DATA)
      ? process.env.TRIAD_PLUGIN_DATA!
      : !isUnexpandedVar(process.env.PLUGIN_DATA)
        ? process.env.PLUGIN_DATA!
        : fallbackDataDir;

  const dataDir = resolve(rawData);
  mkdirSync(dataDir, { recursive: true });

  const rawUi = process.env.TRIAD_UI_HTML;
  const uiHtmlPath =
    rawUi && !rawUi.includes("${")
      ? resolve(rawUi)
      : resolve(pluginRoot, "ui", "dist", "board.html");

  const engineBinPath = resolve(pluginRoot, "engine", "bin", "triad-engine");

  return { pluginRoot, dataDir, uiHtmlPath, engineBinPath };
}

export function atomicWriteJson(targetPath: string, value: unknown): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(value, null, 2) + "\n", "utf8");
  renameSync(tmpPath, targetPath);
}

export function safeReadJson<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function registryPath(dataDir: string): string {
  return resolve(dataDir, "active_runs.json");
}

export function loadActiveRunsRegistry(dataDir: string): ActiveRunsFile {
  const parsed = safeReadJson<ActiveRunsFile>(registryPath(dataDir));
  if (!parsed || !Array.isArray(parsed.runs)) {
    return { runs: [] };
  }
  return parsed;
}

export function recordRunInRegistry(dataDir: string, entry: RunSummaryEntry): void {
  const reg = loadActiveRunsRegistry(dataDir);
  const idx = reg.runs.findIndex(
    (r) => r.run_dir === entry.run_dir || (r.workspace === entry.workspace && r.mission_id === entry.mission_id)
  );
  if (idx >= 0) {
    reg.runs[idx] = { ...reg.runs[idx], ...entry };
  } else {
    reg.runs.unshift(entry);
  }
  reg.runs = reg.runs
    .sort((a, b) => Date.parse(b.updated_at || "") - Date.parse(a.updated_at || ""))
    .slice(0, 30);
  reg.last_workspace = entry.workspace;
  reg.last_run_dir = entry.run_dir;
  reg.last_mission_id = entry.mission_id;
  atomicWriteJson(registryPath(dataDir), reg);
}

export function writeActiveLock(
  workspace: string,
  payload: {
    mission_id: string;
    run_dir: string;
    conversation_id?: string;
    pid?: number;
    status?: string;
  }
): string {
  const lockPath = resolve(workspace, ".triad", "active.lock");
  atomicWriteJson(lockPath, {
    ...payload,
    status: payload.status ?? "running",
    created_at: new Date().toISOString(),
  });
  return lockPath;
}

export function readActiveLock(workspace: string): Record<string, unknown> | null {
  return safeReadJson<Record<string, unknown>>(resolve(workspace, ".triad", "active.lock"));
}

export function clearActiveLock(workspace: string, missionId?: string): boolean {
  const lockPath = resolve(workspace, ".triad", "active.lock");
  if (!existsSync(lockPath)) return false;
  if (missionId) {
    const cur = readActiveLock(workspace);
    if (cur && typeof cur.mission_id === "string" && cur.mission_id !== missionId) {
      return false;
    }
  }
  try {
    rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function inferWorkspaceFromRunDir(runDir: string): string {
  const norm = normalize(resolve(runDir));
  const marker = `${sep}.triad${sep}runs${sep}`;
  const idx = norm.indexOf(marker);
  if (idx > 0) {
    return norm.slice(0, idx);
  }
  return dirname(dirname(dirname(norm)));
}

export function discoverWorkspaceRuns(workspace: string): RunSummaryEntry[] {
  const runsRoot = resolve(workspace, ".triad", "runs");
  if (!existsSync(runsRoot)) return [];
  let dirs: string[];
  try {
    dirs = readdirSync(runsRoot);
  } catch {
    return [];
  }

  const out: RunSummaryEntry[] = [];
  for (const dirName of dirs) {
    const runDir = resolve(runsRoot, dirName);
    try {
      const st = statSync(runDir);
      if (!st.isDirectory()) continue;
      const membersRaw = safeReadJson<Record<string, unknown>>(resolve(runDir, "members.json"));
      const viewRaw = safeReadJson<Record<string, unknown>>(resolve(runDir, "view.json"));
      const briefRaw = safeReadJson<Record<string, unknown>>(resolve(runDir, "brief.json"));
      const controlRaw = safeReadJson<Record<string, unknown>>(resolve(runDir, "control.json"));

      const title =
        (typeof membersRaw?.title === "string" && membersRaw.title) ||
        (typeof viewRaw?.headline === "string" && viewRaw.headline) ||
        (typeof briefRaw?.title === "string" && briefRaw.title) ||
        dirName;
      const tier =
        (typeof membersRaw?.tier === "string" && membersRaw.tier) ||
        (typeof viewRaw?.tier === "string" && viewRaw.tier) ||
        (typeof briefRaw?.tier === "string" && briefRaw.tier) ||
        "M";
      const status = deriveMissionStatus(workspace, runDir, dirName, controlRaw);

      let latestMtime = st.mtimeMs;
      for (const f of ["board.jsonl", "members.json", "view.json"]) {
        const fp = resolve(runDir, f);
        if (existsSync(fp)) {
          latestMtime = Math.max(latestMtime, statSync(fp).mtimeMs);
        }
      }

      out.push({
        mission_id: dirName,
        workspace,
        run_dir: runDir,
        title,
        tier,
        status,
        updated_at: new Date(latestMtime).toISOString(),
      });
    } catch {
      // skip inaccessible run directory
    }
  }

  return out.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
}

function deriveMissionStatus(
  workspace: string,
  runDir: string,
  missionId: string,
  controlRaw?: Record<string, unknown> | null
): "running" | "paused" | "escalated" | "completed" | "aborted" {
  const ctrl = controlRaw ?? safeReadJson<Record<string, unknown>>(resolve(runDir, "control.json"));
  if (ctrl?.status === "aborted") return "aborted";
  if (ctrl?.status === "completed") return "completed";
  if (ctrl?.status === "paused") return "paused";

  const outbox = scanOutboxEvents(runDir);
  if (outbox.some((e) => e.type === "MISSION_COMPLETE")) {
    return "completed";
  }
  if (outbox.some((e) => e.type === "USER_ESCALATION" && !e.answered)) {
    return "escalated";
  }

  const beads = safeReadJson<Record<string, unknown>>(resolve(runDir, "beads", "mission_state.json"));
  if (beads?.status === "completed" || beads?.status === "done") return "completed";
  if (beads?.status === "aborted") return "aborted";
  if (beads?.status === "paused") return "paused";

  const lock = readActiveLock(workspace);
  if (lock && (!lock.mission_id || lock.mission_id === missionId)) {
    if (lock.status === "paused") return "paused";
    return "running";
  }

  return existsSync(resolve(runDir, "report.json")) ? "completed" : "running";
}

export function resolveRunContext(
  dataDir: string,
  params: { workspace?: string; mission_id?: string; run_dir?: string }
): {
  workspace: string | null;
  missionId: string | null;
  runDir: string | null;
  availableRuns: RunSummaryEntry[];
} {
  const reg = loadActiveRunsRegistry(dataDir);
  const candidateWorkspaces = new Set<string>();

  if (params.workspace && params.workspace.trim()) {
    candidateWorkspaces.add(resolve(params.workspace.trim()));
  }
  if (params.run_dir && params.run_dir.trim()) {
    candidateWorkspaces.add(inferWorkspaceFromRunDir(params.run_dir.trim()));
  }
  if (reg.last_workspace && existsSync(reg.last_workspace)) {
    candidateWorkspaces.add(resolve(reg.last_workspace));
  }
  for (const r of reg.runs) {
    if (r.workspace && existsSync(r.workspace)) {
      candidateWorkspaces.add(resolve(r.workspace));
    }
  }
  if (existsSync(resolve(process.cwd(), ".triad"))) {
    candidateWorkspaces.add(resolve(process.cwd()));
  }

  const allRunsMap = new Map<string, RunSummaryEntry>();
  for (const ws of candidateWorkspaces) {
    for (const r of discoverWorkspaceRuns(ws)) {
      allRunsMap.set(r.run_dir, r);
    }
  }
  for (const r of reg.runs) {
    if (existsSync(r.run_dir) && !allRunsMap.has(r.run_dir)) {
      allRunsMap.set(r.run_dir, r);
    }
  }

  const availableRuns = Array.from(allRunsMap.values()).sort(
    (a, b) => Date.parse(b.updated_at || "") - Date.parse(a.updated_at || "")
  );

  // 1. Explicit run_dir
  if (params.run_dir && existsSync(params.run_dir)) {
    const rd = resolve(params.run_dir);
    const ws = params.workspace ? resolve(params.workspace) : inferWorkspaceFromRunDir(rd);
    return {
      workspace: ws,
      missionId: params.mission_id || basename(rd),
      runDir: rd,
      availableRuns,
    };
  }

  // 2. Explicit workspace + mission_id
  if (params.workspace && params.mission_id) {
    const ws = resolve(params.workspace);
    const rd = resolve(ws, ".triad", "runs", params.mission_id);
    if (existsSync(rd)) {
      return { workspace: ws, missionId: params.mission_id, runDir: rd, availableRuns };
    }
  }

  // 3. Explicit mission_id across known runs
  if (params.mission_id) {
    const found = availableRuns.find((r) => r.mission_id === params.mission_id);
    if (found) {
      return {
        workspace: found.workspace,
        missionId: found.mission_id,
        runDir: found.run_dir,
        availableRuns,
      };
    }
  }

  // 4. Explicit workspace -> check active.lock, then newest run in workspace
  if (params.workspace) {
    const ws = resolve(params.workspace);
    const lock = readActiveLock(ws);
    if (lock) {
      const lockRunDir =
        typeof lock.run_dir === "string" && existsSync(lock.run_dir)
          ? resolve(lock.run_dir)
          : typeof lock.mission_id === "string"
            ? resolve(ws, ".triad", "runs", lock.mission_id)
            : null;
      if (lockRunDir && existsSync(lockRunDir)) {
        return {
          workspace: ws,
          missionId: basename(lockRunDir),
          runDir: lockRunDir,
          availableRuns,
        };
      }
    }
    const wsRuns = availableRuns.filter((r) => r.workspace === ws);
    if (wsRuns.length > 0) {
      return {
        workspace: ws,
        missionId: wsRuns[0].mission_id,
        runDir: wsRuns[0].run_dir,
        availableRuns,
      };
    }
    return { workspace: ws, missionId: null, runDir: null, availableRuns };
  }

  // 5. No workspace/mission specified (Aux Pane / Global entrypoint `{}`)
  if (reg.last_run_dir && existsSync(reg.last_run_dir)) {
    const rd = resolve(reg.last_run_dir);
    return {
      workspace: reg.last_workspace ? resolve(reg.last_workspace) : inferWorkspaceFromRunDir(rd),
      missionId: reg.last_mission_id || basename(rd),
      runDir: rd,
      availableRuns,
    };
  }

  if (availableRuns.length > 0) {
    return {
      workspace: availableRuns[0].workspace,
      missionId: availableRuns[0].mission_id,
      runDir: availableRuns[0].run_dir,
      availableRuns,
    };
  }

  return { workspace: null, missionId: null, runDir: null, availableRuns: [] };
}

export function computeRunEtag(workspace: string | null, runDir: string | null): string {
  if (!runDir || !existsSync(runDir)) return "empty-0";
  const hash = createHash("sha1");
  const watchedFiles = [
    resolve(runDir, "board.jsonl"),
    resolve(runDir, "members.json"),
    resolve(runDir, "view.json"),
    resolve(runDir, "control.json"),
    resolve(runDir, "beads", "mission_state.json"),
    ...(workspace ? [resolve(workspace, ".triad", "active.lock")] : []),
  ];

  for (const fp of watchedFiles) {
    if (!existsSync(fp)) {
      hash.update(`${fp}:0:0;`);
      continue;
    }
    try {
      const st = statSync(fp);
      hash.update(`${fp}:${st.size}:${st.mtimeMs};`);
    } catch {
      hash.update(`${fp}:err;`);
    }
  }

  for (const sub of ["outbox", "inbox"]) {
    const dir = resolve(runDir, "events", sub);
    if (!existsSync(dir)) continue;
    try {
      const names = readdirSync(dir).sort();
      hash.update(`${sub}:${names.join(",")};`);
    } catch {
      // ignore
    }
  }

  return hash.digest("hex").slice(0, 16);
}

export function readBoardMessages(runDir: string): BoardMessage[] {
  const boardPath = resolve(runDir, "board.jsonl");
  if (!existsSync(boardPath)) return [];
  let raw: string;
  try {
    raw = readFileSync(boardPath, "utf8");
  } catch {
    return [];
  }

  const lines = raw.split("\n");
  const out: BoardMessage[] = [];
  let autoSeq = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      autoSeq += 1;
      const seq = typeof obj.seq === "number" && Number.isFinite(obj.seq) ? obj.seq : autoSeq;
      autoSeq = Math.max(autoSeq, seq);
      const mentions = Array.isArray(obj.mentions)
        ? obj.mentions.filter((x): x is string => typeof x === "string")
        : [];
      const channel_mentions = Array.isArray(obj.channel_mentions)
        ? obj.channel_mentions.filter((x): x is string => typeof x === "string")
        : undefined;
      const refs = Array.isArray(obj.refs)
        ? obj.refs.filter((x): x is number => typeof x === "number")
        : [];
      const control =
        obj.control && typeof obj.control === "object" && !Array.isArray(obj.control)
          ? (obj.control as ChannelControl)
          : undefined;

      out.push({
        seq,
        ts: typeof obj.ts === "string" ? obj.ts : new Date().toISOString(),
        agent: typeof obj.agent === "string" ? obj.agent : "system",
        role: typeof obj.role === "string" ? obj.role : undefined,
        model: typeof obj.model === "string" ? obj.model : undefined,
        text: typeof obj.text === "string" ? obj.text : String(obj.message ?? ""),
        mentions,
        ...(channel_mentions && channel_mentions.length > 0 ? { channel_mentions } : {}),
        ...(typeof obj.all === "boolean" ? { all: obj.all } : {}),
        refs,
        channel: typeof obj.channel === "string" && obj.channel ? obj.channel : "main",
        kind: typeof obj.kind === "string" ? obj.kind : control ? "control" : "post",
        ...(control ? { control } : {}),
      });
    } catch {
      // ignore partial trailing line during concurrent append
    }
  }
  return out;
}

export function appendBoardMessage(
  runDir: string,
  msg: Omit<BoardMessage, "seq" | "ts"> & { seq?: number; ts?: string }
): BoardMessage {
  mkdirSync(runDir, { recursive: true });
  const existing = readBoardMessages(runDir);
  const nextSeq =
    msg.seq ?? (existing.length > 0 ? existing[existing.length - 1].seq + 1 : 1);
  const full: BoardMessage = {
    seq: nextSeq,
    ts: msg.ts ?? new Date().toISOString(),
    agent: msg.agent,
    role: msg.role,
    model: msg.model,
    text: msg.text,
    mentions: msg.mentions ?? [],
    refs: msg.refs ?? [],
    channel: msg.channel || "main",
    kind: msg.kind ?? "post",
  };
  appendFileSync(resolve(runDir, "board.jsonl"), JSON.stringify(full) + "\n", "utf8");
  return full;
}

function normalizePhase(raw: unknown): PhaseInfo {
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    return {
      index: typeof obj.index === "number" ? obj.index : 1,
      total: typeof obj.total === "number" ? obj.total : 4,
      label: typeof obj.label === "string" ? obj.label : "Initializing",
    };
  }
  if (typeof raw === "string" && raw) {
    return { index: 1, total: 4, label: raw };
  }
  return { index: 1, total: 4, label: "Initializing" };
}

export function buildChannelRegistryFromMessages(messages: BoardMessage[]): ChannelInfo[] {
  const byName = new Map<string, ChannelInfo>();
  for (const m of messages) {
    const c = m.control;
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
    const ch = m.channel || "main";
    if (ch !== "main" && !byName.has(ch)) {
      byName.set(ch, {
        name: ch,
        topic: "",
        created_by: m.agent || "system",
        archived: false,
      });
    }
  }
  return Array.from(byName.values());
}

export function readConfiguredModels(pluginRoot: string): ConfiguredModelOption[] {
  const parsed = safeReadJson<{
    models?: Record<
      string,
      {
        runtime?: string;
        slug?: string;
        provider?: string;
        display_name?: string;
        board_model?: string;
      }
    >;
  }>(resolve(pluginRoot, "models.json"));
  if (!parsed?.models || typeof parsed.models !== "object") return [];
  return Object.entries(parsed.models).map(([alias, spec]) => ({
    alias,
    slug: typeof spec.slug === "string" ? spec.slug : alias,
    runtime: typeof spec.runtime === "string" ? spec.runtime : "claude",
    provider: typeof spec.provider === "string" ? spec.provider : "claude",
    display_name: typeof spec.display_name === "string" ? spec.display_name : alias,
    board_model: typeof spec.board_model === "string" ? spec.board_model : alias,
  }));
}

function computeMemberUnreadCount(member: MemberInfo, messages: BoardMessage[]): number {
  if (messages.length === 0) return 0;
  const seesAll =
    ["coordinator", "liaison", "narrator", "monitor"].includes(member.role) ||
    (Array.isArray(member.channels) && member.channels.includes("*"));
  const subSet = new Set(Array.isArray(member.channels) ? member.channels : []);
  const shard = member.name.match(/^(.+)-\d+$/)?.[1]?.toLowerCase() ?? null;
  const lowerName = member.name.toLowerCase();
  let count = 0;

  for (const m of messages) {
    if (m.seq <= member.last_read_seq) continue;
    if (m.agent === member.name) continue;
    if (m.control || m.kind === "control") continue;
    const ch = m.channel || "main";
    const namedDirectly =
      m.all === true ||
      m.mentions.some((x) => {
        const lx = x.toLowerCase();
        return lx === lowerName || (shard !== null && lx === shard);
      }) ||
      (Array.isArray(m.channel_mentions) && m.channel_mentions.some((c) => seesAll || subSet.has(c)));
    const visible = ch === "main" || seesAll || subSet.has(ch) || namedDirectly;
    if (visible) count += 1;
  }
  return count;
}

export function readNormalizedMembers(runDir: string, allMessages: BoardMessage[] = []): NormalizedMembers | null {
  const raw = safeReadJson<Record<string, unknown>>(resolve(runDir, "members.json"));
  if (!raw) return null;

  const list: MemberInfo[] = [];
  const rawMembers = raw.members;
  if (Array.isArray(rawMembers)) {
    for (const item of rawMembers) {
      if (!item || typeof item !== "object") continue;
      const m = item as Record<string, unknown>;
      const name = typeof m.name === "string" ? m.name : "worker";
      list.push(normalizeMemberRecord(name, m, allMessages));
    }
  } else if (rawMembers && typeof rawMembers === "object") {
    for (const [name, val] of Object.entries(rawMembers as Record<string, unknown>)) {
      if (!val || typeof val !== "object") continue;
      list.push(normalizeMemberRecord(name, val as Record<string, unknown>, allMessages));
    }
  }

  const channels = buildChannelRegistryFromMessages(allMessages);
  return {
    title: typeof raw.title === "string" ? raw.title : basename(runDir),
    tier: typeof raw.tier === "string" ? raw.tier : "M",
    phase: normalizePhase(raw.phase),
    channels,
    members: list,
  };
}

function normalizeMemberRecord(name: string, m: Record<string, unknown>, allMessages: BoardMessage[] = []): MemberInfo {
  const model = typeof m.model === "string" ? m.model : "worker";
  const defaultProvider = model.includes("codex") || model.includes("gpt") || model.includes("astra")
    ? "codex"
    : model.includes("gemini") || model.includes("antigravity") || model.includes("host")
      ? "antigravity"
      : "claude";
  const status = typeof m.status === "string" ? m.status : "waiting";

  const info: MemberInfo = {
    name,
    role: typeof m.role === "string" ? m.role : "worker",
    model,
    provider: typeof m.provider === "string" ? m.provider : defaultProvider,
    status,
    activity: typeof m.activity === "string" ? m.activity : "",
    steps: typeof m.steps === "number" ? m.steps : 0,
    last_read_seq: typeof m.last_read_seq === "number" ? m.last_read_seq : 0,
    ...(typeof m.last_nudged_seq === "number" ? { last_nudged_seq: m.last_nudged_seq } : {}),
    wake_mode: typeof m.wake_mode === "string" ? m.wake_mode : "mentions",
    wait_since: typeof m.wait_since === "string" ? m.wait_since : null,
    channels: Array.isArray(m.channels) ? m.channels.map(String) : null,
    ...(typeof m.added_by === "string" ? { added_by: m.added_by } : {}),
    workspace_mode: typeof m.workspace_mode === "string" ? m.workspace_mode : "inherit",
    killed: Boolean(m.killed || status === "killed"),
    updated_at: typeof m.updated_at === "string" ? m.updated_at : new Date().toISOString(),
  };
  info.unread_count = computeMemberUnreadCount(info, allMessages);
  return info;
}

function normalizeProposalCard(
  fallbackAuthor: string,
  fallbackModel: string,
  raw: unknown
): ProposalCard | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  return {
    author: typeof p.author === "string" ? p.author : fallbackAuthor,
    model: typeof p.model === "string" ? p.model : fallbackModel,
    summary:
      typeof p.summary === "string"
        ? p.summary
        : typeof p.overview === "string"
          ? p.overview
          : typeof p.architecture === "string"
            ? p.architecture
            : "Proposal submitted.",
    architecture: typeof p.architecture === "string" ? p.architecture : undefined,
    key_decisions: Array.isArray(p.key_decisions)
      ? p.key_decisions.map(String)
      : Array.isArray(p.decisions)
        ? p.decisions.map(String)
        : undefined,
    touched_files: Array.isArray(p.touched_files)
      ? p.touched_files.map(String)
      : Array.isArray(p.files)
        ? p.files.map(String)
        : undefined,
    risks: Array.isArray(p.risks) ? p.risks.map(String) : undefined,
    estimated_slices: typeof p.estimated_slices === "number" ? p.estimated_slices : undefined,
    is_base_winner: Boolean(p.is_base_winner),
  };
}

function normalizeProposals(raw: unknown): ProposalsSection | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;

  let gemini = normalizeProposalCard("Proposal A", "host", obj.gemini);
  let claude = normalizeProposalCard("Proposal B", "claude", obj.claude ?? obj.fable);
  let gpt = normalizeProposalCard("Proposal C", "codex", obj.gpt ?? obj.astra ?? obj.codex);

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      const tag = String(e.author ?? e.model ?? e.source ?? "").toLowerCase();
      if (tag.includes("gemini") || tag.includes("host") || tag.includes("antigravity")) {
        gemini = normalizeProposalCard("Proposal A", "host", e);
      } else if (tag.includes("astra") || tag.includes("gpt") || tag.includes("codex")) {
        gpt = normalizeProposalCard("Proposal C", "codex", e);
      } else {
        claude = normalizeProposalCard("Proposal B", "claude", e);
      }
    }
  }

  let stress_test: ProposalsSection["stress_test"] = null;
  if (obj.stress_test && typeof obj.stress_test === "object") {
    const st = obj.stress_test as Record<string, unknown>;
    const formatCritique = (item: unknown): string => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object") {
        const c = item as Record<string, unknown>;
        return [c.target ? `[${String(c.target)}]` : "", String(c.issue ?? c.summary ?? "")].filter(Boolean).join(" ");
      }
      return String(item);
    };
    stress_test = {
      reviewer: typeof st.reviewer === "string" ? st.reviewer : "read-only reviewer",
      critiques: Array.isArray(st.critiques)
        ? st.critiques.map(formatCritique)
        : Array.isArray(st.findings)
          ? st.findings.map(formatCritique)
          : typeof st.summary === "string"
            ? [st.summary]
            : [],
      pruned_complexity: Array.isArray(st.pruned_complexity)
        ? st.pruned_complexity.map(String)
        : undefined,
      recommended_base:
        typeof st.recommended_base === "string" ? st.recommended_base : undefined,
    };
  }

  let synthesis: ProposalsSection["synthesis"] = null;
  const synRaw = obj.synthesis ?? obj.master_plan;
  if (synRaw && typeof synRaw === "object") {
    const sy = synRaw as Record<string, unknown>;
    const baseWinner =
      typeof sy.base_winner === "string" ? sy.base_winner : "claude";
    synthesis = {
      synthesizer: typeof sy.synthesizer === "string" ? sy.synthesizer : "coordinator",
      base_winner: baseWinner,
      adopted_from_others: Array.isArray(sy.adopted_from_others)
        ? sy.adopted_from_others
            .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
            .map((x) => ({
              source: String(x.source ?? "peer"),
              idea: String(x.idea ?? x.feature ?? ""),
            }))
        : undefined,
      frozen_contracts: Array.isArray(sy.frozen_contracts)
        ? sy.frozen_contracts.map(String)
        : undefined,
      summary:
        typeof sy.summary === "string"
          ? sy.summary
          : `Selected ${baseWinner} as Base Winner and cross-pollinated peer proposals.`,
    };
    const bwLower = baseWinner.toLowerCase();
    if (gemini && (bwLower.includes("gemini") || bwLower.includes("carbon"))) {
      gemini.is_base_winner = true;
    } else if (gpt && (bwLower.includes("gpt") || bwLower.includes("astra") || bwLower.includes("codex"))) {
      gpt.is_base_winner = true;
    } else if (claude && (bwLower.includes("claude") || bwLower.includes("fable"))) {
      claude.is_base_winner = true;
    }
  }

  if (!gemini && !claude && !gpt && !stress_test && !synthesis) return null;
  return { gemini, claude, gpt, stress_test, synthesis };
}

function normalizeFinding(raw: unknown, idx: number, lockedDefault = false): ReviewFinding | null {
  if (!raw || typeof raw !== "object") {
    if (typeof raw === "string") {
      return {
        id: `F-${idx + 1}`,
        severity: lockedDefault ? "P1_BLOCKING" : "P2_ADVISORY",
        title: raw,
        locked_r1: lockedDefault,
      };
    }
    return null;
  }
  const f = raw as Record<string, unknown>;
  return {
    id: typeof f.id === "string" ? f.id : `F-${idx + 1}`,
    severity: typeof f.severity === "string" ? f.severity : "P2_ADVISORY",
    title:
      typeof f.title === "string"
        ? f.title
        : typeof f.description === "string"
          ? f.description
          : `Finding #${idx + 1}`,
    file: typeof f.file === "string" ? f.file : undefined,
    line: typeof f.line === "number" ? f.line : undefined,
    repro_scenario:
      typeof f.repro_scenario === "string"
        ? f.repro_scenario
        : typeof f.repro === "string"
          ? f.repro
          : undefined,
    suggestion: typeof f.suggestion === "string" ? f.suggestion : undefined,
    reviewer: typeof f.reviewer === "string" ? f.reviewer : undefined,
    status: typeof f.status === "string" ? f.status : "open",
    locked_r1: typeof f.locked_r1 === "boolean" ? f.locked_r1 : lockedDefault,
  };
}

function normalizeReviews(raw: unknown): ReviewsSection | null {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const verdicts: ReviewerVerdict[] = raw
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
      .map((v, i) => ({
        reviewer: typeof v.reviewer === "string" ? v.reviewer : `reviewer-${i + 1}`,
        model: typeof v.model === "string" ? v.model : "astra",
        role: typeof v.role === "string" ? v.role : "blind-reviewer",
        verdict: typeof v.verdict === "string" ? v.verdict : "APPROVED_WITH_NOTES",
        summary: typeof v.summary === "string" ? v.summary : undefined,
      }));
    return {
      round: 1,
      max_rounds: 2,
      status: verdicts[0]?.verdict ?? "IN_REVIEW",
      locked_r1_issues: [],
      findings: [],
      verdicts,
    };
  }

  if (typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const round = typeof obj.round === "number" ? obj.round : 1;
  const max_rounds = typeof obj.max_rounds === "number" ? obj.max_rounds : 2;
  const locked_r1_issues = Array.isArray(obj.locked_r1_issues)
    ? obj.locked_r1_issues
        .map((x, i) => normalizeFinding(x, i, true))
        .filter((x): x is ReviewFinding => x !== null)
    : [];
  const findings = Array.isArray(obj.findings)
    ? obj.findings
        .map((x, i) => normalizeFinding(x, i, false))
        .filter((x): x is ReviewFinding => x !== null)
    : Array.isArray(obj.issues)
      ? obj.issues
          .map((x, i) => normalizeFinding(x, i, false))
          .filter((x): x is ReviewFinding => x !== null)
      : [];
  const verdicts: ReviewerVerdict[] = Array.isArray(obj.verdicts)
    ? obj.verdicts
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
        .map((v, i) => ({
          reviewer: typeof v.reviewer === "string" ? v.reviewer : `reviewer-${i + 1}`,
          model: typeof v.model === "string" ? v.model : "astra",
          role: typeof v.role === "string" ? v.role : undefined,
          verdict: typeof v.verdict === "string" ? v.verdict : "IN_REVIEW",
          summary: typeof v.summary === "string" ? v.summary : undefined,
          p0_p1_count: typeof v.p0_p1_count === "number" ? v.p0_p1_count : undefined,
          p2_p3_count: typeof v.p2_p3_count === "number" ? v.p2_p3_count : undefined,
          ts: typeof v.ts === "string" ? v.ts : undefined,
        }))
    : [];

  return {
    round,
    max_rounds,
    status:
      typeof obj.status === "string"
        ? obj.status
        : typeof obj.verdict === "string"
          ? obj.verdict
          : "IN_REVIEW",
    delta_lock_active:
      typeof obj.delta_lock_active === "boolean" ? obj.delta_lock_active : round >= 2,
    overrule_reason:
      typeof obj.overrule_reason === "string" ? obj.overrule_reason : undefined,
    locked_r1_issues,
    findings,
    verdicts,
  };
}

function normalizeRatchet(raw: unknown): RatchetRule | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const rule =
    typeof r.rule === "string"
      ? r.rule
      : typeof r.content === "string"
        ? r.content
        : "";
  if (!rule.trim()) return null;
  return {
    id: typeof r.id === "string" ? r.id : undefined,
    title: typeof r.title === "string" ? r.title : "Harness Ratchet Safeguard",
    rule,
    rationale: typeof r.rationale === "string" ? r.rationale : undefined,
    target_file: typeof r.target_file === "string" ? r.target_file : "AGENTS.md",
    source_issue: typeof r.source_issue === "string" ? r.source_issue : undefined,
    adopted: Boolean(r.adopted),
    adopted_at: typeof r.adopted_at === "string" ? r.adopted_at : undefined,
  };
}

export function readNormalizedView(runDir: string): NormalizedView | null {
  const raw = safeReadJson<Record<string, unknown>>(resolve(runDir, "view.json"));
  if (!raw) return null;

  const attention: AttentionAlert[] = Array.isArray(raw.attention)
    ? raw.attention
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
        .map((a, idx) => ({
          id: typeof a.id === "string" ? a.id : `att-${idx + 1}`,
          kind: typeof a.kind === "string" ? a.kind : "warning",
          title:
            typeof a.title === "string"
              ? a.title
              : typeof a.message === "string"
                ? a.message
                : "System Alert",
          detail: typeof a.detail === "string" ? a.detail : undefined,
          agent: typeof a.agent === "string" ? a.agent : undefined,
          seq: typeof a.seq === "number" ? a.seq : undefined,
          resume_at: typeof a.resume_at === "string" ? a.resume_at : undefined,
          ts: typeof a.ts === "string" ? a.ts : undefined,
        }))
    : [];

  const workstreams: WorkstreamCard[] = Array.isArray(raw.workstreams)
    ? raw.workstreams
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
        .map((w, idx) => ({
          id: typeof w.id === "string" ? w.id : `slice-${idx + 1}`,
          title: typeof w.title === "string" ? w.title : `Slice ${idx + 1}`,
          squad: typeof w.squad === "string" ? w.squad : undefined,
          owner: typeof w.owner === "string" ? w.owner : undefined,
          owners: Array.isArray(w.owners) ? w.owners.map(String) : undefined,
          model: typeof w.model === "string" ? w.model : undefined,
          status:
            typeof w.status === "string"
              ? w.status
              : typeof w.state === "string"
                ? w.state
                : "queued",
          summary: typeof w.summary === "string" ? w.summary : undefined,
          files: Array.isArray(w.files)
            ? w.files.map(String)
            : Array.isArray(w.owned_paths)
              ? w.owned_paths.map(String)
              : [],
          worktree: typeof w.worktree === "string" ? w.worktree : undefined,
          refs: Array.isArray(w.refs)
            ? w.refs.filter((r): r is number => typeof r === "number")
            : [],
          progress: typeof w.progress === "number" ? w.progress : undefined,
        }))
    : [];

  const screenshots: ScreenshotEntry[] = Array.isArray(raw.screenshots)
    ? raw.screenshots
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
        .map((s, idx) => ({
          id: typeof s.id === "string" ? s.id : `shot-${idx + 1}`,
          path: typeof s.path === "string" ? s.path : undefined,
          url: typeof s.url === "string" ? s.url : undefined,
          data_url: typeof s.data_url === "string" ? s.data_url : undefined,
          caption: typeof s.caption === "string" ? s.caption : `Screenshot #${idx + 1}`,
          route: typeof s.route === "string" ? s.route : undefined,
          ts: typeof s.ts === "string" ? s.ts : undefined,
          agent: typeof s.agent === "string" ? s.agent : undefined,
          seq: typeof s.seq === "number" ? s.seq : undefined,
        }))
    : [];

  return {
    version: typeof raw.version === "number" ? raw.version : 1,
    as_of_seq: typeof raw.as_of_seq === "number" ? raw.as_of_seq : 0,
    headline: typeof raw.headline === "string" ? raw.headline : basename(runDir),
    summary: typeof raw.summary === "string" ? raw.summary : undefined,
    tier: typeof raw.tier === "string" ? raw.tier : "M",
    phase: normalizePhase(raw.phase),
    attention,
    workstreams,
    screenshots,
    proposals: normalizeProposals(raw.proposals),
    reviews: normalizeReviews(raw.reviews),
    ratchet: normalizeRatchet(raw.ratchet),
  };
}

export function readBeadMissionState(runDir: string): BeadMissionState | null {
  const raw = safeReadJson<Record<string, unknown>>(
    resolve(runDir, "beads", "mission_state.json")
  );
  if (!raw) return null;
  return {
    objective: typeof raw.objective === "string" ? raw.objective : undefined,
    frozen_contracts: Array.isArray(raw.frozen_contracts)
      ? raw.frozen_contracts.map(String)
      : [],
    completed_slices: Array.isArray(raw.completed_slices)
      ? raw.completed_slices.map(String)
      : [],
    active_failures: Array.isArray(raw.active_failures)
      ? raw.active_failures.map(String)
      : [],
    review_round: typeof raw.review_round === "number" ? raw.review_round : 0,
    locked_r1_issues: Array.isArray(raw.locked_r1_issues) ? raw.locked_r1_issues : [],
    next_decision_required:
      typeof raw.next_decision_required === "string"
        ? raw.next_decision_required
        : undefined,
  };
}

export function scanOutboxEvents(runDir: string): OutboxEventItem[] {
  const outboxDir = resolve(runDir, "events", "outbox");
  const inboxDir = resolve(runDir, "events", "inbox");
  if (!existsSync(outboxDir)) return [];

  let files: string[];
  try {
    files = readdirSync(outboxDir).filter((f) => f.endsWith(".req.json")).sort();
  } catch {
    return [];
  }

  const out: OutboxEventItem[] = [];
  for (const file of files) {
    const eventId = file.slice(0, -".req.json".length);
    const reqObj = safeReadJson<Record<string, unknown>>(resolve(outboxDir, file));
    if (!reqObj) continue;
    const answered =
      existsSync(resolve(inboxDir, `${eventId}.res.json`)) ||
      existsSync(resolve(inboxDir, `${eventId}.ack.json`));
    out.push({
      event_id: eventId,
      type: typeof reqObj.type === "string" ? reqObj.type : "UNKNOWN_EVENT",
      ts:
        typeof reqObj.ts === "string"
          ? reqObj.ts
          : typeof reqObj.created_at === "string"
            ? reqObj.created_at
            : new Date().toISOString(),
      payload:
        reqObj.payload && typeof reqObj.payload === "object"
          ? (reqObj.payload as Record<string, unknown>)
          : reqObj,
      answered,
    });
  }
  return out;
}

export function buildBoardPollSnapshot(
  paths: ServerPaths,
  options: {
    workspace?: string;
    mission_id?: string;
    run_dir?: string;
    etag?: string;
    since_seq?: number;
    tail?: number;
  }
): BoardPollSnapshot {
  const resolved = resolveRunContext(paths.dataDir, {
    workspace: options.workspace,
    mission_id: options.mission_id,
    run_dir: options.run_dir,
  });

  const engineInstalled = existsSync(paths.engineBinPath);
  const configuredModels = readConfiguredModels(paths.pluginRoot);
  const nowIso = new Date().toISOString();

  if (!resolved.runDir || !existsSync(resolved.runDir)) {
    return {
      not_modified: false,
      etag: "empty-0",
      has_run: false,
      mission_id: null,
      workspace: resolved.workspace,
      run_dir: null,
      lock_active: resolved.workspace ? Boolean(readActiveLock(resolved.workspace)) : false,
      mission_status: "idle",
      is_delta: false,
      total_messages: 0,
      messages_offset: 0,
      messages: [],
      channels: [],
      configured_models: configuredModels,
      members_state: null,
      view: null,
      beads: null,
      pending_events: [],
      available_runs: resolved.availableRuns,
      engine_installed: engineInstalled,
      server_time: nowIso,
    };
  }

  const currentEtag = computeRunEtag(resolved.workspace, resolved.runDir);
  const lockActive = resolved.workspace
    ? existsSync(resolve(resolved.workspace, ".triad", "active.lock"))
    : false;
  const missionStatus = resolved.workspace && resolved.missionId
    ? deriveMissionStatus(resolved.workspace, resolved.runDir, resolved.missionId)
    : "running";

  if (options.etag && options.etag === currentEtag) {
    return {
      not_modified: true,
      etag: currentEtag,
      has_run: true,
      mission_id: resolved.missionId,
      workspace: resolved.workspace,
      run_dir: resolved.runDir,
      lock_active: lockActive,
      mission_status: missionStatus,
      is_delta: true,
      total_messages: 0,
      messages_offset: 0,
      messages: [],
      channels: [],
      configured_models: configuredModels,
      members_state: null,
      view: null,
      beads: null,
      pending_events: [],
      available_runs: resolved.availableRuns,
      engine_installed: engineInstalled,
      server_time: nowIso,
    };
  }

  const allMessages = readBoardMessages(resolved.runDir);
  const channels = buildChannelRegistryFromMessages(allMessages);
  const totalMessages = allMessages.length;
  let slicedMessages: BoardMessage[];
  let isDelta = false;
  let messagesOffset = 0;

  if (typeof options.since_seq === "number" && options.since_seq > 0) {
    isDelta = true;
    slicedMessages = allMessages.filter((m) => m.seq > options.since_seq!);
    messagesOffset = totalMessages - slicedMessages.length;
  } else {
    const tailLimit = Math.min(Math.max(options.tail ?? 200, 20), 600);
    if (totalMessages > tailLimit) {
      messagesOffset = totalMessages - tailLimit;
      slicedMessages = allMessages.slice(messagesOffset);
    } else {
      slicedMessages = allMessages;
    }
  }

  const membersState = readNormalizedMembers(resolved.runDir, allMessages);
  const view = readNormalizedView(resolved.runDir);
  const beads = readBeadMissionState(resolved.runDir);
  const outboxAll = scanOutboxEvents(resolved.runDir);
  const pendingEvents = outboxAll.filter((e) => !e.answered);

  return {
    not_modified: false,
    etag: currentEtag,
    has_run: true,
    mission_id: resolved.missionId,
    workspace: resolved.workspace,
    run_dir: resolved.runDir,
    lock_active: lockActive,
    mission_status: missionStatus,
    is_delta: isDelta,
    total_messages: totalMessages,
    messages_offset: messagesOffset,
    messages: slicedMessages,
    channels,
    configured_models: configuredModels,
    members_state: membersState,
    view,
    beads,
    pending_events: pendingEvents,
    available_runs: resolved.availableRuns,
    engine_installed: engineInstalled,
    server_time: nowIso,
  };
}

export function bootstrapMissionRunFiles(params: {
  pluginRoot: string;
  workspace: string;
  missionId: string;
  runDir: string;
  title: string;
  objective: string;
  tier: string;
  hostModel?: string;
  contextPackPath?: string;
  acceptanceCriteria?: string[];
  conversationId?: string;
}): { briefPath: string } {
  const {
    pluginRoot,
    workspace,
    missionId,
    runDir,
    title,
    objective,
    tier,
    hostModel,
    contextPackPath,
    acceptanceCriteria,
    conversationId,
  } = params;

  const modelsCfg = safeReadJson<{
    models?: Record<string, { board_model?: string; provider?: string; slug?: string }>;
    routing?: { master?: string };
  }>(resolve(pluginRoot, "models.json"));
  const masterAlias = modelsCfg?.routing?.master || "master";
  const masterSpec = modelsCfg?.models?.[masterAlias];
  const masterBoardModel = masterSpec?.board_model || masterSpec?.slug || masterAlias;
  const masterProvider = masterSpec?.provider || "claude";
  const resolvedHostModel = hostModel?.trim() || process.env.ANTIGRAVITY_MODEL || "host";

  mkdirSync(resolve(runDir, "beads"), { recursive: true });
  mkdirSync(resolve(runDir, "events", "outbox"), { recursive: true });
  mkdirSync(resolve(runDir, "events", "inbox"), { recursive: true });

  const briefPath = resolve(runDir, "brief.json");
  const now = new Date().toISOString();
  atomicWriteJson(briefPath, {
    mission_id: missionId,
    workspace,
    title,
    objective,
    tier,
    host_model: resolvedHostModel,
    context_pack_path: contextPackPath ?? null,
    acceptance_criteria: acceptanceCriteria ?? [],
    conversation_id: conversationId ?? null,
    created_at: now,
  });

  if (!existsSync(resolve(runDir, "members.json"))) {
    const phaseLabel =
      tier === "L" || tier === "XL"
        ? "Tri-Model Parallel RFC Arena"
        : tier === "S"
          ? "Single-Slice Fast-Track"
          : "Wave 0 Contract Freeze";
    atomicWriteJson(resolve(runDir, "members.json"), {
      title,
      tier,
      phase: { index: 1, total: tier === "S" ? 2 : 4, label: phaseLabel },
      members: {
        "gemini-liaison": {
          role: "liaison",
          model: resolvedHostModel,
          provider: "antigravity",
          status: "waiting",
          activity: "Context pack delivered · watching event mailbox",
          steps: 1,
          last_read_seq: 1,
          updated_at: now,
        },
        "fable-master": {
          role: "coordinator",
          model: masterBoardModel,
          provider: masterProvider,
          status: "working",
          activity: "Booting stateless Ralph Loop supervisor",
          steps: 1,
          last_read_seq: 1,
          updated_at: now,
        },
      },
    });
  }

  if (!existsSync(resolve(runDir, "board.jsonl"))) {
    appendBoardMessage(runDir, {
      seq: 1,
      ts: now,
      agent: "gemini-liaison",
      role: "liaison",
      model: resolvedHostModel,
      text: `@fable-master Dispatched **${title}** (\`Tier ${tier}\`).\n\n${objective}${
        contextPackPath ? `\n\nContext Pack: \`${contextPackPath}\`` : ""
      }`,
      mentions: ["fable-master"],
      refs: [],
      channel: "main",
    });
  }

  if (!existsSync(resolve(runDir, "view.json"))) {
    atomicWriteJson(resolve(runDir, "view.json"), {
      version: 1,
      as_of_seq: 1,
      headline: title,
      summary: objective,
      tier,
      phase: {
        index: 1,
        total: tier === "S" ? 2 : 4,
        label:
          tier === "L" || tier === "XL"
            ? "Tri-Model Parallel RFC Arena"
            : tier === "S"
              ? "Single-Slice Fast-Track"
              : "Wave 0 Contract Freeze",
      },
      attention: [],
      workstreams: [],
      screenshots: [],
      proposals: null,
      reviews: null,
      ratchet: null,
    });
  }

  if (!existsSync(resolve(runDir, "beads", "mission_state.json"))) {
    atomicWriteJson(resolve(runDir, "beads", "mission_state.json"), {
      objective,
      frozen_contracts: [],
      completed_slices: [],
      active_failures: [],
      review_round: 0,
      locked_r1_issues: [],
      next_decision_required: "triage_and_dispatch",
    });
  }

  return { briefPath };
}

export function adoptRatchetIntoWorkspace(params: {
  workspace: string;
  runDir: string;
  targetFile?: string;
}): { adopted: boolean; targetPath: string; message: string } {
  const viewPath = resolve(params.runDir, "view.json");
  const rawView = safeReadJson<Record<string, unknown>>(viewPath);
  const view = readNormalizedView(params.runDir);
  if (!view?.ratchet) {
    return {
      adopted: false,
      targetPath: "",
      message: "No Harness Ratchet rule is available in view.json for this mission.",
    };
  }

  const relTarget = (params.targetFile || view.ratchet.target_file || "AGENTS.md").replace(/^\/+/, "");
  const targetPath = resolve(params.workspace, relTarget);
  const normWs = normalize(resolve(params.workspace));
  if (targetPath !== normWs && !targetPath.startsWith(normWs + sep)) {
    throw new Error(`Target ratchet file must remain inside workspace: ${relTarget}`);
  }

  const ruleText = view.ratchet.rule.trim();
  const existing = existsSync(targetPath) ? readFileSync(targetPath, "utf8") : "";
  if (existing.includes(ruleText)) {
    if (rawView && rawView.ratchet && typeof rawView.ratchet === "object") {
      (rawView.ratchet as Record<string, unknown>).adopted = true;
      atomicWriteJson(viewPath, rawView);
    }
    return {
      adopted: true,
      targetPath,
      message: `Ratchet rule already present in ${relTarget}.`,
    };
  }

  mkdirSync(dirname(targetPath), { recursive: true });
  const header = existing.includes("## Triad Swarm Harness Ratchets")
    ? ""
    : `${existing.endsWith("\n") || !existing ? "" : "\n"}\n## Triad Swarm Harness Ratchets\n`;
  const block = `${header}- **${view.ratchet.title}** (${new Date().toISOString().slice(0, 10)}): ${ruleText}\n`;
  appendFileSync(targetPath, block, "utf8");

  if (rawView && rawView.ratchet && typeof rawView.ratchet === "object") {
    (rawView.ratchet as Record<string, unknown>).adopted = true;
    (rawView.ratchet as Record<string, unknown>).adopted_at = new Date().toISOString();
    atomicWriteJson(viewPath, rawView);
  }

  appendBoardMessage(params.runDir, {
    agent: "user",
    role: "human",
    model: "human",
    text: `Adopted Harness Ratchet safeguard **${view.ratchet.title}** into \`${relTarget}\`.`,
    mentions: [],
    refs: [],
    channel: "main",
    kind: "system",
  });

  return {
    adopted: true,
    targetPath,
    message: `Appended Harness Ratchet rule to ${relTarget}.`,
  };
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

export function loadSafeMediaDataUrl(params: {
  workspace: string | null;
  runDir: string | null;
  mediaPath: string;
}): { data_url: string; mime_type: string; byte_length: number } {
  const raw = params.mediaPath.trim().replace(/^file:\/\//, "");
  if (raw.startsWith("data:image/")) {
    return { data_url: raw, mime_type: "image/unknown", byte_length: raw.length };
  }

  let candidate: string;
  if (isAbsolute(raw)) {
    candidate = raw;
  } else if (params.runDir && existsSync(resolve(params.runDir, raw))) {
    candidate = resolve(params.runDir, raw);
  } else if (params.workspace && existsSync(resolve(params.workspace, raw))) {
    candidate = resolve(params.workspace, raw);
  } else {
    throw new Error(`Media file not found: ${params.mediaPath}`);
  }

  if (!existsSync(candidate)) {
    throw new Error(`Media file does not exist: ${candidate}`);
  }

  const real = realpathSync(candidate);
  const ext = extname(real).toLowerCase();
  const mime = IMAGE_MIME_BY_EXT[ext];
  if (!mime) {
    throw new Error(`Unsupported image extension: ${ext}`);
  }

  const allowedRoots: string[] = [
    resolve(homedir(), ".gemini", "antigravity"),
    "/tmp",
    "/private/tmp",
  ];
  if (params.workspace && existsSync(params.workspace)) {
    allowedRoots.push(realpathSync(params.workspace));
  }
  if (params.runDir && existsSync(params.runDir)) {
    allowedRoots.push(realpathSync(params.runDir));
  }

  const permitted = allowedRoots.some((root) => {
    const normRoot = normalize(root);
    return real === normRoot || real.startsWith(normRoot + sep);
  });
  if (!permitted) {
    throw new Error("Access denied: media path lies outside workspace and artifact directories.");
  }

  const st = statSync(real);
  const maxBytes = 8 * 1024 * 1024;
  if (st.size > maxBytes) {
    throw new Error(`Image exceeds 8 MiB inline limit (${st.size} bytes).`);
  }

  const buf = readFileSync(real);
  return {
    data_url: `data:${mime};base64,${buf.toString("base64")}`,
    mime_type: mime,
    byte_length: buf.byteLength,
  };
}
