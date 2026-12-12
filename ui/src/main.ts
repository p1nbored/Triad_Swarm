import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { ICONS } from "./icons.js";
import { type BoardFilterState, renderBoardHtml } from "./render_board.js";
import { type GraphUiState, renderGraphHtml } from "./render_graph.js";
import { type MembersUiState, renderMembersHtml } from "./render_members.js";
import { renderOverviewHtml } from "./render_overview.js";
import type { BoardMessage, SwarmPollSnapshot, TabId, TranscriptEvent } from "./types.js";
import { esc, toFileUri } from "./utils.js";

const POLL_ACTIVE_MS = 1500;
const POLL_IDLE_MS = 3200;

interface AppState {
  connected: boolean;
  loading: boolean;
  snap: SwarmPollSnapshot | null;
  selectedSwarmDir: string;
  tab: TabId;
  tabChosenByUser: boolean;
  composeDraft: string;
  members: MembersUiState;
  scopedWorkspace: string;
  reelIndex: number;
  lightboxIdx: number | null;
  mediaCache: Map<string, string>;
  mediaInFlight: Set<string>;
  boardFilter: BoardFilterState;
  graph: GraphUiState;
  toastText: string;
  toastTimer: number | null;
}

const state: AppState = {
  connected: false,
  loading: true,
  snap: null,
  selectedSwarmDir: "",
  tab: "overview",
  tabChosenByUser: false,
  composeDraft: "",
  members: {
    transcriptMember: null, events: [], transcriptError: "",
    search: "",
    addOpen: false,
    retiredOpen: false,
    armedKill: null,
  },
  scopedWorkspace: "",
  reelIndex: 0,
  lightboxIdx: null,
  mediaCache: new Map(),
  mediaInFlight: new Set(),
  boardFilter: {
    query: "",
    filtersOpen: false,
    fromAgent: "",
    toMention: "",
    activeChannel: "main",
    newChannelOpen: false,
    follow: true,
    hiddenAgents: new Set(),
    expandedSeqs: new Set(),
    showJumpLatest: false,
    channelReadSeq: new Map(),
    unreadFloorSeq: null,
  },
  graph: {
    mode: "hive",
    live: true,
    cursor: 0,
    playing: false,
    speed: 1,
    hideInactive: false,
    expandAll: false,
    hive: {
      zoom: 1,
      selectedCellId: null,
    },
  },
  toastText: "",
  toastTimer: null,
};

const app = new App({ name: "Triad Swarm", version: "1.0.0" }, {});
let pollTimer: number | null = null;
let replayTimer: number | null = null;
let pollInFlight = false;
let refreshPending = false;
let hiveDragged = false;

function syncFallbackColorScheme(explicitTheme?: string): void {
  if (explicitTheme === "dark" || explicitTheme === "light") {
    document.documentElement.dataset.theme = explicitTheme;
    return;
  }
  const probe = document.createElement("span");
  probe.style.cssText =
    "position:absolute;visibility:hidden;color:var(--color-background-primary, var(--background, #f7f7f8))";
  document.documentElement.appendChild(probe);
  const c = getComputedStyle(probe).color;
  probe.remove();
  const nums = (c.match(/[\d.]+/g) || []).map(Number);
  if (nums.length >= 3) {
    const scale = c.startsWith("color(") ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    document.documentElement.dataset.theme = lum < 0.5 ? "dark" : "light";
  }
}

function showToast(msg: string): void {
  state.toastText = msg;
  if (state.toastTimer) window.clearTimeout(state.toastTimer);
  renderToastOnly();
  state.toastTimer = window.setTimeout(() => {
    state.toastText = "";
    renderToastOnly();
  }, 3400);
}

function renderToastOnly(): void {
  let el = document.getElementById("triad-toast");
  if (!state.toastText) {
    if (el) el.classList.add("hidden");
    return;
  }
  if (!el) {
    el = document.createElement("div");
    el.id = "triad-toast";
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = state.toastText;
  el.classList.remove("hidden");
}

function maxSeqForChannel(messages: BoardMessage[], channel: string): number {
  let max = 0;
  for (const m of messages) {
    const ch = m.channel || "main";
    if (channel === "*" || ch === channel) {
      if (m.seq > max) max = m.seq;
    }
  }
  return max;
}

function syncChannelCursorsOnSnapshot(prevSwarmDir: string | null, snap: SwarmPollSnapshot): void {
  const cursors = state.boardFilter.channelReadSeq;
  if (prevSwarmDir !== snap.swarm_dir || !cursors.has("*")) {
    cursors.clear();
    cursors.set("*", snap.head_seq);
    state.boardFilter.unreadFloorSeq = null;
    for (const m of snap.messages) cursors.set(m.channel || "main", m.seq);
    return;
  }
  if (state.tab === "board") {
    const channel = state.boardFilter.activeChannel;
    const seen = cursors.get(channel) ?? 0;
    const head = maxSeqForChannel(snap.messages, channel);
    if (head > seen && state.boardFilter.unreadFloorSeq === null) state.boardFilter.unreadFloorSeq = seen;
    cursors.set(channel, head);
    if (channel === "*") for (const m of snap.messages) cursors.set(m.channel || "main", m.seq);
  }
}

function mergeIncomingSnapshot(incoming: SwarmPollSnapshot): void {
  const prevSwarmDir = state.snap?.swarm_dir ?? null;
  if (prevSwarmDir !== incoming.swarm_dir) {
    state.mediaInFlight.clear();
    state.boardFilter.showJumpLatest = false;
    state.boardFilter.follow = true;
    state.members.transcriptMember = null;
    state.members.events = [];
    state.members.search = "";
    state.members.armedKill = null;
    state.composeDraft = "";
    state.lightboxIdx = null;
    state.reelIndex = 0;
    state.mediaCache.clear();
    state.boardFilter.activeChannel = "main";
    state.boardFilter.channelReadSeq.clear();
    state.boardFilter.fromAgent = "";
    state.boardFilter.toMention = "";
    state.boardFilter.query = "";
    state.boardFilter.hiddenAgents.clear();
    state.boardFilter.expandedSeqs.clear();
    state.members.addOpen = false;
    state.boardFilter.newChannelOpen = false;
    state.graph.playing = false;
    toggleReplayTimer();
    state.graph.live = true;
    state.graph.hive.selectedCellId = null;
  }

  if (incoming.not_modified && state.snap) {
    state.snap.status = incoming.status;
    state.snap.daemon_alive = incoming.daemon_alive;
    state.snap.available_swarms = incoming.available_swarms;
    return;
  }

  if (incoming.is_delta && state.snap && state.snap.swarm_dir === incoming.swarm_dir) {
    const bySeq = new Map<number, BoardMessage>();
    for (const m of state.snap.messages) bySeq.set(m.seq, m);
    for (const m of incoming.messages) bySeq.set(m.seq, m);
    const merged = Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
    state.snap = {
      ...incoming,
      is_delta: false,
      messages: merged,
    };
  } else {
    state.snap = incoming;
  }

  if (state.snap) {
    syncChannelCursorsOnSnapshot(prevSwarmDir, state.snap);
  }

  if (incoming.swarm_dir) {
    state.selectedSwarmDir = incoming.swarm_dir;
  }
  if (incoming.initial_tab && !state.tabChosenByUser) {
    state.tab = incoming.initial_tab;
  }
  if (state.graph.live && state.snap) {
    state.graph.cursor = state.snap.messages.length;
  }
}

function drawerIsWorking() {
  return state.snap?.members_state?.members.some(m => m.name === state.members.transcriptMember && m.status === "working");
}
async function refreshTranscript() {
  const ui = state.members;
  const member = ui.transcriptMember;
  const dir = state.snap?.swarm_dir;
  if (!dir || !member) return;
  const start = ui.events.length;
  try {
    const res = await app.callServerTool({ name: "app_get_transcript", arguments: { swarm_dir: dir, member, since_index: start } });
    if (member !== ui.transcriptMember || dir !== state.snap?.swarm_dir || start !== ui.events.length) return;
    if (res.isError) throw Error(String(res.content?.find(c => c.type === "text")?.text || "Transcript unavailable"));
    const page = res.structuredContent as { events: TranscriptEvent[] };
    const changed = !!ui.transcriptError || page.events.length > 0;
    ui.transcriptError = "";
    ui.events = ui.events.concat(page.events);
    if (changed && state.tab === "members") renderApp();
  } catch (err) {
    if (member !== ui.transcriptMember || dir !== state.snap?.swarm_dir) return;
    ui.transcriptError = String(err);
    if (state.tab === "members") renderApp();
  }
}
async function pollServer(forceFull = false): Promise<void> {
  if (!state.connected) return;
  if (pollInFlight) {
    refreshPending ||= forceFull;
    return;
  }
  pollInFlight = true;
  const selected = state.selectedSwarmDir;
  const scope = state.scopedWorkspace;
  try {
    const cur = state.snap;
    const sameRun = Boolean(cur && (!state.selectedSwarmDir || cur.swarm_dir === state.selectedSwarmDir));
    const lastSeq =
      !forceFull && sameRun && cur && cur.messages.length > 0
        ? cur.messages[cur.messages.length - 1].seq
        : undefined;
    const etag = !forceFull && sameRun && cur ? cur.etag : undefined;

    const res = await app.callServerTool({
      name: "app_poll_swarm",
      arguments: {
        ...(selected ? { swarm_dir: selected } : {}),
        ...(scope ? { workspace_dir: scope } : {}),
        ...(etag ? { etag } : {}),
        ...(typeof lastSeq === "number" ? { since_seq: lastSeq } : {}),
      },
    });

    const structured = res.structuredContent as unknown as SwarmPollSnapshot | undefined;
    if (structured && selected === state.selectedSwarmDir && scope === state.scopedWorkspace) {
      const wasWorking = drawerIsWorking();
      const changed = !structured.not_modified || structured.daemon_alive !== state.snap?.daemon_alive ||
        JSON.stringify(structured.available_swarms) !== JSON.stringify(state.snap?.available_swarms);
      mergeIncomingSnapshot(structured);
      state.loading = false;
      if (changed) {
        renderApp();
        if (state.tab === "board" && state.boardFilter.follow) {
          window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
        }
      }
      if (state.tab === "members" && (changed || drawerIsWorking() || wasWorking || state.members.transcriptError)) await refreshTranscript();
    } else if (res.isError) {
      showToast(String(res.content?.find(c => c.type === "text")?.text ?? "Could not refresh swarm"));
    }
  } catch {
    // Frame may be closing or server restarting; keep existing view intact
  } finally {
    pollInFlight = false;
    if (refreshPending) {
      refreshPending = false;
      void pollServer(true);
    } else scheduleNextPoll();
  }
}

function scheduleNextPoll(): void {
  if (pollTimer) window.clearTimeout(pollTimer);
  const ms = state.snap?.status === "active" && state.snap.daemon_alive ? POLL_ACTIVE_MS : POLL_IDLE_MS;
  pollTimer = window.setTimeout(() => {
    void pollServer(false);
  }, ms);
}

async function ensureActiveScreenshotLoaded(): Promise<void> {
  const shots = state.snap?.overview?.screenshots ?? [];
  if (shots.length === 0) return;
  const idx = Math.max(0, Math.min(state.reelIndex, shots.length - 1));
  const cur = shots[idx];
  if (!cur || !cur.path) return;
  if (state.mediaCache.has(cur.path) || state.mediaInFlight.has(cur.path)) return;

  const dir = state.snap?.swarm_dir;
  state.mediaInFlight.add(cur.path);
  try {
    const res = await app.callServerTool({
      name: "app_load_media",
      arguments: {
        ...(state.snap?.swarm_dir ? { swarm_dir: state.snap.swarm_dir } : {}),
        ...(state.snap?.workspace ? { workspace_dir: state.snap.workspace } : {}),
        path: cur.path,
      },
    });
    const sc = res.structuredContent as { data_url?: string } | undefined;
    if (sc?.data_url && dir === state.snap?.swarm_dir) {
      state.mediaCache.set(cur.path, sc.data_url);
      renderApp();
    }
  } catch {
    // ignore unreachable image
  } finally {
    state.mediaInFlight.delete(cur.path);
  }
}

async function openWorkspaceFileInAuxPane(relOrAbsPath: string): Promise<void> {
  const uri = toFileUri(state.snap?.workspace ?? null, relOrAbsPath);
  try {
    const rawRequest = app.request.bind(app) as (
      req: { method: string; params: Record<string, unknown> },
      schema: unknown
    ) => Promise<{ isError?: boolean }>;
    const res = await rawRequest(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
    if (res?.isError) {
      showToast(`Could not open file view on this surface: ${relOrAbsPath}`);
    }
  } catch {
    showToast(`File preview is only available inside a workspace conversation pane (${relOrAbsPath}).`);
  }
}

async function postBoardMessage(channel: string, text: string): Promise<void> {
  const dir = state.snap?.swarm_dir;
  try {
    const res = await app.callServerTool({
      name: "app_board_post",
      arguments: {
        ...(state.snap?.swarm_dir ? { swarm_dir: state.snap.swarm_dir } : {}),
        ...(state.snap?.workspace ? { workspace_dir: state.snap.workspace } : {}),
        channel,
        text,
      },
    });
    if (dir !== state.snap?.swarm_dir) return;
    if (res.isError) throw Error(String(res.content?.find(c => c.type === "text")?.text || "Board post failed"));
    const sc = res.structuredContent as { woke_members?: string[] } | undefined;
    const woke = Array.isArray(sc?.woke_members) && sc.woke_members.length > 0
      ? ` · Woke ${sc.woke_members.map((m) => `@${m}`).join(", ")}`
      : "";
    state.boardFilter.unreadFloorSeq = null;
    showToast(`Posted to #${channel}${woke}`);
    await pollServer(true);
  } catch (err) {
    if (dir !== state.snap?.swarm_dir) return;
    if (!state.composeDraft) state.composeDraft = text;
    renderApp();
    showToast(`Post failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function callManageSwarm(
  params: Record<string, unknown>,
  successToast: string
): Promise<boolean> {
  try {
    const res = await app.callServerTool({
      name: "app_manage_swarm",
      arguments: {
        ...(state.snap?.swarm_dir ? { swarm_dir: state.snap.swarm_dir } : {}),
        ...(state.snap?.workspace ? { workspace_dir: state.snap.workspace } : {}),
        ...params,
      },
    });
    if (res.isError) {
      const txt = res.content?.find((c) => c.type === "text") as { text?: string } | undefined;
      throw new Error(txt?.text || "Swarm management action failed");
    }
    showToast(successToast);
    await pollServer(true);
    return true;
  } catch (err) {
    showToast(`Swarm action failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

function jumpToBoardSeq(seq: number): void {
  state.boardFilter.query = "";
  state.boardFilter.fromAgent = "";
  state.boardFilter.toMention = "";
  state.boardFilter.hiddenAgents.clear();
  const targetMsg = state.snap?.messages.find((m) => m.seq === seq);
  if (targetMsg) {
    const msgCh = targetMsg.channel || "main";
    if (state.boardFilter.activeChannel !== "*" && state.boardFilter.activeChannel !== msgCh) {
      state.boardFilter.activeChannel = msgCh;
    }
  }
  state.tab = "board";
  state.tabChosenByUser = true;
  state.boardFilter.expandedSeqs.add(seq);
  renderApp();
  requestAnimationFrame(() => {
    const el = document.getElementById(`msg-seq-${seq}`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.remove("target");
      void el.offsetWidth;
      el.classList.add("target");
    } else {
      showToast(`Post #${seq} is outside the current loaded window.`);
    }
  });
}

function toggleReplayTimer(): void {
  if (replayTimer) {
    window.clearInterval(replayTimer);
    replayTimer = null;
  }
  if (!state.graph.playing) return;

  const intervalMs = Math.max(140, Math.round(900 / state.graph.speed));
  replayTimer = window.setInterval(() => {
    const total = state.snap?.messages.length ?? 0;
    if (total === 0) return;
    if (state.graph.cursor >= total) {
      state.graph.playing = false;
      state.graph.live = true;
      toggleReplayTimer();
      renderApp();
      return;
    }
    state.graph.cursor += 1;
    renderApp();
  }, intervalMs);
}

function exportGraphSvg(): void {
  const svgEl = document.getElementById("triad-graph-svg");
  if (!svgEl) return;
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  const originals = Array.from(svgEl.querySelectorAll("*"));
  const copies = clone.querySelectorAll<SVGElement>("*");
  for (const [i, element] of originals.entries()) {
    const style = getComputedStyle(element);
    for (const key of ["fill", "stroke", "stroke-width", "stroke-dasharray", "font-family", "font-size", "text-anchor", "opacity"]) {
      copies[i].style.setProperty(key, style.getPropertyValue(key));
    }
  }
  // Hive sprites live in an HTML layer above the SVG. Include the visible frame in the export.
  const bounds = svgEl.getBoundingClientRect();
  const box = clone.viewBox.baseVal;
  for (const bee of document.querySelectorAll<HTMLElement>(".hv-bee")) {
    const img = Array.from(bee.querySelectorAll("img")).find(el => Number(getComputedStyle(el).opacity) > 0);
    if (!img || !bounds.width || !bounds.height) continue;
    const pos = img.getBoundingClientRect();
    const sprite = document.createElementNS("http://www.w3.org/2000/svg", "image");
    sprite.setAttribute("href", img.src);
    sprite.setAttribute("x", String((pos.left - bounds.left) * box.width / bounds.width));
    sprite.setAttribute("y", String((pos.top - bounds.top) * box.height / bounds.height));
    sprite.setAttribute("width", String(pos.width * box.width / bounds.width));
    sprite.setAttribute("height", String(pos.height * box.height / bounds.height));
    sprite.style.imageRendering = "pixelated";
    clone.appendChild(sprite);
  }
  const serializer = new XMLSerializer();
  const xml = serializer.serializeToString(clone);
  const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `triad-swarm-${state.snap?.swarm_id || state.graph.mode}.svg`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  showToast(`Exported ${state.graph.mode} SVG snapshot.`);
}

function renderEmptyState(): string {
  const caps = state.connected ? app.getHostCapabilities() : undefined;
  const canMsg = Boolean(caps && "message" in caps && caps.message);

  return `<div class="empty-wrap">
    <div class="empty-card">
      ${ICONS.triadHero}
      <h2 class="empty-title">No swarm in this workspace</h2>
      <p class="empty-body">
        Use <code>/triad</code> in chat to start a swarm with Claude Code and Codex workers.
      </p>
      ${
        canMsg
          ? `<div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap;justify-content:center">
              <button type="button" class="pri-btn" id="empty-run-doctor">Check CLI Readiness</button>
            </div>`
          : ""
      }
    </div>
  </div>`;
}

function renderApp(): void {
  const root = document.getElementById("app");
  if (!root) return;

  const oldLog = document.getElementById("transcript-log");
  const logScroll = oldLog && oldLog.scrollHeight - oldLog.scrollTop - oldLog.clientHeight > 8 ? oldLog.scrollTop : null;
  const openEvents = Array.from(root.querySelectorAll("details[open][data-event-index]")).map(el => el.getAttribute("data-event-index"));
  // Snapshot all active form values + focus before re-rendering
  const savedValues = new Map<string, string>();
  root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input[id], textarea[id], #members-add-form select[id]").forEach((el) => {
    if (el.type !== "checkbox" && el.type !== "range") {
      savedValues.set(el.id, el.value);
    }
  });
  const activeEl = document.activeElement as (HTMLInputElement | HTMLTextAreaElement) | null;
  const activeId = activeEl?.id || "";
  const selStart =
    activeEl && "selectionStart" in activeEl ? activeEl.selectionStart : null;

  const hiveVpPrev = document.getElementById("hive-viewport");
  const prevHiveScroll = hiveVpPrev
    ? { left: hiveVpPrev.scrollLeft, top: hiveVpPrev.scrollTop }
    : null;

  if (state.tab !== "graph" && state.graph.playing) {
    state.graph.playing = false;
    toggleReplayTimer();
  }

  if (state.loading && !state.snap) {
    return;
  }

  const snap = state.snap;
  if (!snap || !snap.has_swarm) {
    root.innerHTML = renderEmptyState();
    bindEvents();
    return;
  }

  if (state.tab === "overview") {
    void ensureActiveScreenshotLoaded();
  }

  const title = snap.members_state?.title || snap.overview?.goal || "Swarm";
  const liveLabel = snap.status === "closed" ? "Closed" : snap.daemon_alive ? "Live" : "Idle";
  const status = liveLabel.toLowerCase();
  const alertCount = snap.overview?.attention.length ?? 0;
  const activeMemberCount =
    snap.members_state?.members.filter((m) => !m.killed && m.status !== "killed" && m.name !== "user")
      .length ?? 0;
  let bodyHtml = "";
  if (state.tab === "overview") {
    bodyHtml = renderOverviewHtml(snap, {
      reelIndex: state.reelIndex,
      mediaCache: state.mediaCache,
    });
  } else if (state.tab === "board") {
    bodyHtml = renderBoardHtml(snap, state.boardFilter);
  } else if (state.tab === "members") {
    bodyHtml = renderMembersHtml(snap, state.members);
  } else if (state.tab === "graph") {
    bodyHtml = renderGraphHtml(snap, state.graph);
  }

  // Lightbox overlay
  let lightboxHtml = "";
  if (state.lightboxIdx !== null && snap.overview?.screenshots[state.lightboxIdx]) {
    const shot = snap.overview.screenshots[state.lightboxIdx];
    const src = state.mediaCache.get(shot.path);
    if (src) {
      const mediaBody = `<img src="${esc(src)}" alt="${esc(shot.caption)}" />`;
      lightboxHtml = `<div class="lightbox" id="triad-lightbox">
        <div class="lightbox-head">
          <div>
            <strong>${esc(shot.caption)}</strong>
            ${shot.route ? `<span class="ts" style="margin-left:8px">${esc(shot.route)}</span>` : ""}
          </div>
          <button type="button" class="icon-btn" id="lightbox-close" style="color:#fff">${ICONS.close}</button>
        </div>
        <div class="lightbox-body">
          ${mediaBody}
        </div>
      </div>`;
    }
  }

  const runSwitcherHtml =
    snap.available_swarms.length > 1
      ? `<select id="header-run-select" class="select-pill" title="Switch swarm">
          ${snap.available_swarms
            .map(
              (r) =>
                `<option value="${esc(r.swarm_dir)}" ${r.swarm_dir === snap.swarm_dir ? "selected" : ""}>${esc(r.title || r.swarm_id)}</option>`
            )
            .join("")}
        </select>`
      : "";

  root.innerHTML = `
    <header class="header">
      <div class="header-row">
        <h1 class="swarm-title" title="${esc(title)}">${esc(title)}</h1>
        ${runSwitcherHtml}
        <span class="live ${esc(status)}">
          <span class="live-dot"></span>
          <span>${esc(liveLabel)}</span>
        </span>
      </div>

      <nav class="tabs" role="tablist" aria-label="Triad Swarm views">
        <button type="button" role="tab" class="tab ${state.tab === "overview" ? "active" : ""}" data-tab="overview">
          <span>Overview</span>
          ${alertCount > 0 ? `<span class="tab-count warn">${alertCount}</span>` : ""}
        </button>
        <button type="button" role="tab" class="tab ${state.tab === "board" ? "active" : ""}" data-tab="board">
          <span>Board</span>
          ${snap.total_messages > 0 ? `<span class="tab-count">${snap.total_messages}</span>` : ""}
        </button>
        <button type="button" role="tab" class="tab ${state.tab === "members" ? "active" : ""}" data-tab="members">
          <span>Members</span>
          ${activeMemberCount > 0 ? `<span class="tab-count">${activeMemberCount}</span>` : ""}
        </button>
        <button type="button" role="tab" class="tab ${state.tab === "graph" ? "active" : ""}" data-tab="graph">
          <span>Graph</span>
        </button>
      </nav>
    </header>

    <main class="main">${bodyHtml}</main>
    ${lightboxHtml}
  `;

  // Restore composeDraft & unsaved form inputs
  const composeInp = document.getElementById("board-compose-input") as HTMLInputElement | null;
  if (composeInp && state.composeDraft && !composeInp.disabled) {
    composeInp.value = state.composeDraft;
  }
  for (const [id, val] of savedValues.entries()) {
    if (id === "board-compose-input" || id === "board-search" || id === "members-search") continue;
    const el = document.getElementById(id) as (HTMLInputElement | HTMLTextAreaElement) | null;
    if (el) el.value = val;
  }

  const log = document.getElementById("transcript-log");
  if (log) {
    for (const index of openEvents) log.querySelector(`details[data-event-index="${index}"]`)?.setAttribute("open", "");
    log.scrollTop = logScroll ?? log.scrollHeight;
  }
  if (prevHiveScroll) {
    const hiveVpNext = document.getElementById("hive-viewport");
    if (hiveVpNext) {
      hiveVpNext.scrollLeft = prevHiveScroll.left;
      hiveVpNext.scrollTop = prevHiveScroll.top;
    }
  }

  root.querySelectorAll<HTMLElement>("[role=tab]").forEach(tab =>
    tab.setAttribute("aria-selected", String(tab.dataset.tab === state.tab)));
  bindEvents();
  renderToastOnly();

  if (activeId) {
    const restored = document.getElementById(activeId) as
      | HTMLInputElement
      | HTMLTextAreaElement
      | null;
    if (restored) {
      restored.focus();
      if (selStart !== null && "setSelectionRange" in restored) {
        try {
          restored.setSelectionRange(selStart, selStart);
        } catch {
          // ignore
        }
      }
    }
  }
}

function bindEvents(): void {
  document.querySelectorAll<HTMLElement>("[data-transcript]").forEach(el => {
    el.onclick = ev => {
      ev.stopPropagation();
      if (hiveDragged) return;
      const name = el.dataset.transcript!;
      const close = state.tab === "members" && state.members.transcriptMember === name;
      state.members.transcriptMember = close ? null : name;
      state.members.transcriptError = "";
      state.members.events = [];
      if (state.tab !== "members") {
        state.members.search = "";
        state.members.retiredOpen = true;
      }
      state.tab = "members";
      state.tabChosenByUser = true;
      renderApp();
      if (!close) void refreshTranscript();
    };
  });
  // Tab switching
  document.querySelectorAll<HTMLButtonElement>(".tab[data-tab], [data-switch-tab]").forEach((btn) => {
    btn.onclick = () => {
      const next = (btn.dataset.tab || btn.dataset.switchTab) as TabId;
      if (!next) return;
      if (btn.hasAttribute("data-open-hive")) state.graph.mode = "hive";
      state.tab = next;
      if (next === "members" && state.members.transcriptMember) void refreshTranscript();
      state.tabChosenByUser = true;
      state.members.armedKill = null;
      if (next === "board" && state.snap) {
        const ch = state.boardFilter.activeChannel || "main";
        const prevSeen = state.boardFilter.channelReadSeq.get(ch) ?? 0;
        const maxS = maxSeqForChannel(state.snap.messages, ch);
        state.boardFilter.unreadFloorSeq = maxS > prevSeen ? prevSeen : null;
        state.boardFilter.channelReadSeq.set(ch, maxS);
      }
      renderApp();
    };
  });

  // Run selector
  const runSel = document.getElementById("header-run-select") as HTMLSelectElement | null;
  if (runSel) {
    runSel.onchange = () => {
      state.selectedSwarmDir = runSel.value;
      state.reelIndex = 0;
      state.boardFilter.activeChannel = "main";
      state.boardFilter.channelReadSeq.clear();
      void pollServer(true);
    };
  }

  // Empty state doctor launch
  const docBtn = document.getElementById("empty-run-doctor");
  if (docBtn) {
    docBtn.onclick = async () => {
      try {
        await app.sendMessage({
          role: "user",
          content: [{ type: "text", text: "/triad Run readiness doctor check across configured CLI subscriptions" }],
        });
        showToast("Sent /triad readiness check to conversation.");
      } catch {
        showToast("Unable to message conversation from this surface.");
      }
    };
  }

  // Open file in Antigravity fileView side pane
  document.querySelectorAll<HTMLButtonElement>("[data-open-file]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const fp = btn.dataset.openFile;
      if (fp) void openWorkspaceFileInAuxPane(fp);
    };
  });

  // Jump to #seq on Board
  document.querySelectorAll<HTMLButtonElement>("[data-jump-seq]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const seq = Number(btn.dataset.jumpSeq);
      if (Number.isFinite(seq) && seq > 0) jumpToBoardSeq(seq);
    };
  });

  // Screenshot timeline controls & lightbox
  const reelSlider = document.querySelector<HTMLInputElement>("[data-reel-slider]");
  if (reelSlider) {
    reelSlider.oninput = () => {
      state.reelIndex = Number(reelSlider.value);
      renderApp();
    };
  }
  document.querySelectorAll<HTMLButtonElement>("[data-reel-step]").forEach((btn) => {
    btn.onclick = () => {
      const total = state.snap?.overview?.screenshots.length ?? 0;
      if (!total) return;
      const delta = Number(btn.dataset.reelStep || 0);
      state.reelIndex = Math.max(0, Math.min(total - 1, state.reelIndex + delta));
      renderApp();
    };
  });
  document.querySelectorAll<HTMLImageElement>("[data-lightbox-idx]").forEach((img) => {
    img.onclick = () => {
      state.lightboxIdx = Number(img.dataset.lightboxIdx);
      renderApp();
    };
  });
  const lbClose = document.getElementById("lightbox-close");
  if (lbClose) {
    lbClose.onclick = () => {
      state.lightboxIdx = null;
      renderApp();
    };
  }

  // Board channel tabs & creator
  document.querySelectorAll<HTMLElement>("[data-select-channel]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const ch = btn.dataset.selectChannel || "main";
      if (state.snap) {
        const prevSeen = state.boardFilter.channelReadSeq.get(ch) ?? 0;
        const maxS = maxSeqForChannel(state.snap.messages, ch);
        state.boardFilter.unreadFloorSeq = maxS > prevSeen ? prevSeen : null;
        state.boardFilter.channelReadSeq.set(ch, maxS);
      } else {
        state.boardFilter.unreadFloorSeq = null;
      }
      state.tab = "board";
      state.boardFilter.activeChannel = ch;
      renderApp();
    };
  });

  const toggleNewChan = document.getElementById("board-toggle-new-chan");
  if (toggleNewChan) {
    toggleNewChan.onclick = () => {
      state.boardFilter.newChannelOpen = !state.boardFilter.newChannelOpen;
      renderApp();
      if (state.boardFilter.newChannelOpen) {
        document.getElementById("new-chan-name")?.focus();
      }
    };
  }
  const cancelNewChan = document.getElementById("new-chan-cancel");
  if (cancelNewChan) {
    cancelNewChan.onclick = () => {
      state.boardFilter.newChannelOpen = false;
      renderApp();
    };
  }
  const newChanForm = document.getElementById("board-new-chan-form") as HTMLFormElement | null;
  if (newChanForm) {
    newChanForm.onsubmit = async (ev) => {
      ev.preventDefault();
      const nameInp = document.getElementById("new-chan-name") as HTMLInputElement | null;
      const topicInp = document.getElementById("new-chan-topic") as HTMLInputElement | null;
      const chName = (nameInp?.value || "").trim().replace(/^#/, "").toLowerCase();
      const topic = (topicInp?.value || "").trim();
      if (!chName) return;
      const ok = await callManageSwarm(
        {
          action: "channel",
          channel_op: "create",
          channel: chName,
          ...(topic ? { topic } : {}),
        },
        `Created channel #${chName}`
      );
      if (ok) {
        state.boardFilter.newChannelOpen = false;
        state.boardFilter.activeChannel = chName;
        renderApp();
      }
    };
  }

  document.querySelectorAll<HTMLButtonElement>("[data-archive-channel]").forEach((btn) => {
    btn.onclick = () => {
      const ch = btn.dataset.archiveChannel;
      if (!ch || ch === "main") return;
      void callManageSwarm(
        {
          action: "channel",
          channel_op: "archive",
          channel: ch,
        },
        `Archived channel #${ch}`
      );
    };
  });

  // Board filters & direct P2P composer
  const bSearch = document.getElementById("board-search") as HTMLInputElement | null;
  if (bSearch) {
    bSearch.oninput = () => {
      state.boardFilter.query = bSearch.value;
      renderApp();
    };
  }
  const bToggle = document.getElementById("board-filter-toggle");
  if (bToggle) {
    bToggle.onclick = () => {
      state.boardFilter.filtersOpen = !state.boardFilter.filtersOpen;
      renderApp();
    };
  }
  const fFrom = document.getElementById("filter-from") as HTMLSelectElement | null;
  if (fFrom) {
    fFrom.onchange = () => {
      state.boardFilter.fromAgent = fFrom.value;
      renderApp();
    };
  }
  const fTo = document.getElementById("filter-to") as HTMLSelectElement | null;
  if (fTo) {
    fTo.onchange = () => {
      state.boardFilter.toMention = fTo.value;
      renderApp();
    };
  }
  const fFollow = document.getElementById("board-follow") as HTMLInputElement | null;
  if (fFollow) {
    fFollow.onchange = () => {
      state.boardFilter.follow = fFollow.checked;
    };
  }
  document.querySelectorAll<HTMLButtonElement>("[data-toggle-agent]").forEach((chip) => {
    chip.onclick = () => {
      const ag = chip.dataset.toggleAgent!;
      if (state.boardFilter.hiddenAgents.has(ag)) {
        state.boardFilter.hiddenAgents.delete(ag);
      } else {
        state.boardFilter.hiddenAgents.add(ag);
      }
      renderApp();
    };
  });
  document.querySelectorAll<HTMLButtonElement>("[data-toggle-expand]").forEach((btn) => {
    btn.onclick = () => {
      const seq = Number(btn.dataset.toggleExpand);
      if (state.boardFilter.expandedSeqs.has(seq)) {
        state.boardFilter.expandedSeqs.delete(seq);
      } else {
        state.boardFilter.expandedSeqs.add(seq);
      }
      renderApp();
    };
  });

  const composeInp = document.getElementById("board-compose-input") as HTMLInputElement | null;
  if (composeInp) {
    composeInp.oninput = () => {
      state.composeDraft = composeInp.value;
    };
  }

  document.querySelectorAll<HTMLButtonElement>("[data-insert-mention]").forEach((btn) => {
    btn.onclick = () => {
      const tok = btn.dataset.insertMention;
      if (!tok) return;
      if (state.tab !== "board") { state.tab = "board"; renderApp(); }
      const inp = document.getElementById("board-compose-input") as HTMLInputElement | null;
      if (!inp || inp.disabled) return;
      const cur = inp.value;
      const sep = cur.length > 0 && !cur.endsWith(" ") ? " " : "";
      const nextVal = `${cur}${sep}${tok} `;
      inp.value = nextVal;
      state.composeDraft = nextVal;
      inp.focus();
      inp.setSelectionRange(nextVal.length, nextVal.length);
    };
  });

  const composeForm = document.getElementById("board-compose-form") as HTMLFormElement | null;
  if (composeForm) {
    composeForm.onsubmit = (ev) => {
      ev.preventDefault();
      const inp = document.getElementById("board-compose-input") as HTMLInputElement | null;
      const val = (inp?.value || state.composeDraft).trim();
      if (!val) return;
      if (inp) inp.value = "";
      state.composeDraft = "";
      const targetChan =
        state.boardFilter.activeChannel === "*"
          ? "main"
          : state.boardFilter.activeChannel || "main";
      void postBoardMessage(targetChan, val);
    };
  }

  const jumpLatest = document.getElementById("board-jump-latest");
  if (jumpLatest) {
    jumpLatest.onclick = () => {
      state.boardFilter.follow = true;
      state.boardFilter.showJumpLatest = false;
      window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
      renderApp();
    };
  }

  // Members search, add worker drawer, model switch, message shortcut, and kill
  const mSearch = document.getElementById("members-search") as HTMLInputElement | null;
  if (mSearch) {
    mSearch.oninput = () => {
      state.members.search = mSearch.value;
      renderApp();
    };
  }
  const mToggleAdd = document.getElementById("members-toggle-add");
  if (mToggleAdd) {
    mToggleAdd.onclick = () => {
      state.members.addOpen = !state.members.addOpen;
      renderApp();
      if (state.members.addOpen) {
        document.getElementById("add-worker-name")?.focus();
      }
    };
  }
  const mCloseAdd = document.getElementById("members-close-add");
  if (mCloseAdd) {
    mCloseAdd.onclick = () => {
      state.members.addOpen = false;
      renderApp();
    };
  }
  const mCancelAdd = document.getElementById("members-cancel-add");
  if (mCancelAdd) {
    mCancelAdd.onclick = () => {
      state.members.addOpen = false;
      renderApp();
    };
  }
  const mToggleRetired = document.getElementById("members-toggle-retired");
  if (mToggleRetired) {
    mToggleRetired.onclick = () => {
      state.members.retiredOpen = !state.members.retiredOpen;
      renderApp();
    };
  }

  const addWorkerForm = document.getElementById("members-add-form") as HTMLFormElement | null;
  if (addWorkerForm) {
    addWorkerForm.onsubmit = async (ev) => {
      ev.preventDefault();
      const name = (
        (document.getElementById("add-worker-name") as HTMLInputElement | null)?.value || ""
      )
        .trim()
        .toLowerCase();
      const model = (
        (document.getElementById("add-worker-model") as HTMLSelectElement | null)?.value || ""
      ).trim();
      const effort = (
        (document.getElementById("add-worker-effort") as HTMLSelectElement | null)?.value || ""
      ).trim();
      const wsMode =
        (document.getElementById("add-worker-ws") as HTMLSelectElement | null)?.value || "inherit";
      const n = Number(
        (document.getElementById("add-worker-n") as HTMLSelectElement | null)?.value || "1"
      );
      const fork = (
        (document.getElementById("add-worker-fork") as HTMLSelectElement | null)?.value || ""
      ).trim();
      const brief = (
        (document.getElementById("add-worker-brief") as HTMLTextAreaElement | null)?.value || ""
      ).trim();
      if (!name || !brief) return;

      const ok = await callManageSwarm(
        {
          action: "add",
          name,
          brief,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          workspace_mode: wsMode,
          ...(n > 1 ? { n } : {}),
          ...(fork ? { fork } : {}),
        },
        n > 1 ? `Spawned @${name}-1..${n}` : `Spawned worker @${name}`
      );
      if (ok) {
        state.members.addOpen = false;
        renderApp();
      }
    };
  }

  document.querySelectorAll<HTMLButtonElement>("[data-msg-member]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const member = btn.dataset.msgMember;
      if (!member) return;
      state.tab = "board";
      state.tabChosenByUser = true;
      const selectedChannel = state.snap?.channels.find(ch => ch.name === state.boardFilter.activeChannel);
      if (selectedChannel?.archived) state.boardFilter.activeChannel = "main";
      const prefix = `@${member} `;
      state.composeDraft = state.composeDraft.startsWith(prefix)
        ? state.composeDraft
        : `${prefix}${state.composeDraft}`;
      renderApp();
      requestAnimationFrame(() => {
        const inp = document.getElementById("board-compose-input") as HTMLInputElement | null;
        if (inp && !inp.disabled) {
          inp.focus();
          inp.setSelectionRange(inp.value.length, inp.value.length);
        }
      });
    };
  });

  document.querySelectorAll<HTMLSelectElement>("[data-switch-model], [data-switch-effort]").forEach(sel => {
    sel.onclick = ev => ev.stopPropagation();
    sel.onchange = async ev => {
      ev.stopPropagation();
      const name = sel.dataset.switchModel ?? sel.dataset.switchEffort;
      if (!name || !sel.value) return;
      sel.disabled = true;
      const change = sel.dataset.switchModel ? { model: sel.value } : { effort: sel.value };
      const ok = await callManageSwarm({ action: "model", name, ...change }, `Updated @${name}`);
      if (!ok) renderApp();
    };
  });

  document.querySelectorAll<HTMLButtonElement>("[data-kill-member]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const member = btn.dataset.killMember;
      if (!member) return;
      if (state.members.armedKill !== member) {
        state.members.armedKill = member;
        renderApp();
        return;
      }
      state.members.armedKill = null;
      void callManageSwarm(
        {
          action: "kill",
          name: member,
        },
        `Retired worker @${member}`
      );
    };
  });

  document.querySelectorAll<HTMLElement>("[data-member-filter]").forEach((el) => {
    el.onclick = () => {
      if (hiveDragged) return;
      const member = el.dataset.memberFilter;
      if (!member) return;
      state.tab = "board";
      state.tabChosenByUser = true;
      state.boardFilter.filtersOpen = true;
      state.boardFilter.activeChannel = "*";
      state.boardFilter.query = "";
      state.boardFilter.toMention = "";
      state.boardFilter.hiddenAgents.delete(member);
      state.boardFilter.fromAgent = member;
      renderApp();
    };
  });

  // Graph mode, Hive zoom/pan/cell selection, and replay controls
  document.querySelectorAll<HTMLButtonElement>("[data-graph-mode]").forEach((btn) => {
    btn.onclick = () => {
      const m = btn.dataset.graphMode as "hive" | "mentions";
      if (!m) return;
      state.graph.mode = m;
      renderApp();
    };
  });

  document.querySelectorAll<HTMLButtonElement>("[data-hive-zoom]").forEach((btn) => {
    btn.onclick = () => {
      const dir = btn.dataset.hiveZoom;
      if (dir === "fit") {
        state.graph.hive.zoom = 1;
      } else if (dir === "in") {
        state.graph.hive.zoom = Math.min(2.8, state.graph.hive.zoom * 1.35);
      } else if (dir === "out") {
        state.graph.hive.zoom = Math.max(1, state.graph.hive.zoom / 1.35);
      }
      renderApp();
    };
  });

  document.querySelectorAll<SVGPathElement>("[data-hive-cell]").forEach((cellEl) => {
    cellEl.onclick = () => {
      if (hiveDragged) return;
      const cellId = cellEl.dataset.hiveCell;
      if (!cellId || cellId === "__hub__") {
        state.graph.hive.selectedCellId = null;
      } else {
        state.graph.hive.selectedCellId =
          state.graph.hive.selectedCellId === cellId ? null : cellId;
      }
      renderApp();
    };
  });

  const hiveCloseCell = document.getElementById("hive-close-cell");
  if (hiveCloseCell) {
    hiveCloseCell.onclick = () => {
      state.graph.hive.selectedCellId = null;
      renderApp();
    };
  }

  const hiveVp = document.getElementById("hive-viewport");
  if (hiveVp) {
    hiveVp.onpointerdown = (ev) => {
      if (ev.button !== 0 || state.graph.hive.zoom <= 1.01) return;
      const x0 = ev.clientX;
      const y0 = ev.clientY;
      const sl = hiveVp.scrollLeft;
      const st = hiveVp.scrollTop;
      let moved = false;

      const onMove = (me: PointerEvent) => {
        const dx = me.clientX - x0;
        const dy = me.clientY - y0;
        if (!moved && Math.hypot(dx, dy) < 5) return;
        moved = true;
        hiveVp.classList.add("panning");
        hiveVp.scrollLeft = sl - dx;
        hiveVp.scrollTop = st - dy;
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        hiveVp.classList.remove("panning");
        if (moved) {
          hiveDragged = true;
          window.setTimeout(() => {
            hiveDragged = false;
          }, 30);
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    };
  }

  const gStart = document.getElementById("graph-start");
  if (gStart) {
    gStart.onclick = () => {
      state.graph.live = false;
      state.graph.playing = false;
      state.graph.cursor = 1;
      toggleReplayTimer();
      renderApp();
    };
  }
  const gPrev = document.getElementById("graph-prev");
  if (gPrev) {
    gPrev.onclick = () => {
      state.graph.live = false;
      state.graph.playing = false;
      state.graph.cursor = Math.max(1, state.graph.cursor - 1);
      toggleReplayTimer();
      renderApp();
    };
  }
  const gNext = document.getElementById("graph-next");
  if (gNext) {
    gNext.onclick = () => {
      const total = state.snap?.messages.length ?? 0;
      state.graph.live = false;
      state.graph.playing = false;
      state.graph.cursor = Math.min(total, state.graph.cursor + 1);
      toggleReplayTimer();
      renderApp();
    };
  }
  const gPlay = document.getElementById("graph-play");
  if (gPlay) {
    gPlay.onclick = () => {
      const total = state.snap?.messages.length ?? 0;
      if (!total) return;
      state.graph.playing = !state.graph.playing;
      if (state.graph.playing) {
        state.graph.live = false;
        if (state.graph.cursor >= total || state.graph.cursor <= 0) {
          state.graph.cursor = 1;
        }
      }
      toggleReplayTimer();
      renderApp();
    };
  }
  const gSlider = document.getElementById("graph-slider") as HTMLInputElement | null;
  if (gSlider) {
    gSlider.oninput = () => {
      const total = state.snap?.messages.length ?? 0;
      state.graph.cursor = Number(gSlider.value);
      state.graph.live = state.graph.cursor >= total;
      state.graph.playing = false;
      toggleReplayTimer();
      renderApp();
    };
  }
  const gLive = document.getElementById("graph-live");
  if (gLive) {
    gLive.onclick = () => {
      state.graph.live = true;
      state.graph.playing = false;
      state.graph.cursor = state.snap?.messages.length ?? 0;
      toggleReplayTimer();
      renderApp();
    };
  }
  const gHide = document.getElementById("graph-hide-inactive") as HTMLInputElement | null;
  if (gHide) {
    gHide.onchange = () => {
      state.graph.hideInactive = gHide.checked;
      renderApp();
    };
  }
  const gAll = document.getElementById("graph-expand-all") as HTMLInputElement | null;
  if (gAll) {
    gAll.onchange = () => {
      state.graph.expandAll = gAll.checked;
      renderApp();
    };
  }
  const gSpeed = document.getElementById("graph-speed") as HTMLSelectElement | null;
  if (gSpeed) {
    gSpeed.onchange = () => {
      state.graph.speed = Number(gSpeed.value) || 1;
      if (state.graph.playing) toggleReplayTimer();
    };
  }
  const gExportSvg = document.getElementById("graph-export-svg");
  if (gExportSvg) gExportSvg.onclick = exportGraphSvg;


}

window.addEventListener("resize", () => {
  if (state.tab === "graph" && state.graph.mode === "hive") renderApp();
});
window.addEventListener("keydown", ev => {
  if (ev.key === "Escape" && state.lightboxIdx !== null) {
    state.lightboxIdx = null;
    renderApp();
  }
});

window.addEventListener("scroll", () => {
  if (state.tab !== "board") return;
  const nearBottom =
    window.innerHeight + window.scrollY >= document.body.scrollHeight - 60;
  if (!nearBottom && state.boardFilter.follow) {
    state.boardFilter.follow = false;
    state.boardFilter.showJumpLatest = true;
    const btn = document.getElementById("board-jump-latest");
    if (btn) btn.classList.remove("hidden");
  } else if (nearBottom && state.boardFilter.showJumpLatest) {
    state.boardFilter.showJumpLatest = false;
    state.boardFilter.follow = true;
    const btn = document.getElementById("board-jump-latest");
    if (btn) btn.classList.add("hidden");
  }
});

// Register MCP App handlers BEFORE app.connect() per mcp-app-development guidelines
app.ontoolinput = ({ arguments: toolArgs }) => {
  const target = toolArgs as {workspace_dir?: string};
  state.scopedWorkspace = target?.workspace_dir ?? "";
  const tab = (toolArgs as { tab?: TabId } | undefined)?.tab;
  if (tab) {
    state.tab = tab;
  }
};

app.ontoolresult = (result) => {
  const sc = result.structuredContent as unknown as SwarmPollSnapshot | undefined;
  if (sc) {
    state.selectedSwarmDir = sc.swarm_dir || "";
    mergeIncomingSnapshot(sc);
    state.loading = false;
    renderApp();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  syncFallbackColorScheme(ctx.theme ?? app.getHostContext()?.theme);
};

async function boot(): Promise<void> {
  syncFallbackColorScheme();
  try {
    await app.connect();
    state.connected = true;
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    syncFallbackColorScheme(ctx?.theme);
    await pollServer(true);
  } catch {
    // Standalone browser preview fallback
    state.loading = false;
    renderApp();
  }
}

void boot();
