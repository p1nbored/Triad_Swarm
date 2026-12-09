import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { ICONS } from "./icons.js";
import { renderArenaHtml } from "./render_arena.js";
import { type BoardFilterState, renderBoardHtml } from "./render_board.js";
import { type GraphUiState, renderGraphHtml } from "./render_graph.js";
import { renderMembersHtml } from "./render_members.js";
import { renderOverviewHtml } from "./render_overview.js";
import type { BoardMessage, BoardPollSnapshot, TabId } from "./types.js";
import { esc, toFileUri } from "./utils.js";

const POLL_ACTIVE_MS = 1500;
const POLL_IDLE_MS = 3200;

interface AppState {
  connected: boolean;
  loading: boolean;
  snap: BoardPollSnapshot | null;
  selectedRunDir: string;
  tab: TabId;
  tabChosenByUser: boolean;
  membersSearch: string;
  showAdvisoryNotes: boolean;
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
  selectedRunDir: "",
  tab: "overview",
  tabChosenByUser: false,
  membersSearch: "",
  showAdvisoryNotes: false,
  reelIndex: 0,
  lightboxIdx: null,
  mediaCache: new Map(),
  mediaInFlight: new Set(),
  boardFilter: {
    query: "",
    filtersOpen: false,
    fromAgent: "",
    toMention: "",
    channel: "",
    follow: true,
    hiddenAgents: new Set(),
    expandedSeqs: new Set(),
    showJumpLatest: false,
  },
  graph: {
    live: true,
    cursor: 0,
    playing: false,
    speed: 1,
    hideInactive: false,
    expandAll: false,
  },
  toastText: "",
  toastTimer: null,
};

const app = new App({ name: "Triad Swarm", version: "2.0.0" }, {});
let pollTimer: number | null = null;
let replayTimer: number | null = null;
let pollInFlight = false;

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
  }, 3200);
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

function mergeIncomingSnapshot(incoming: BoardPollSnapshot): void {
  if (incoming.not_modified && state.snap) {
    state.snap.mission_status = incoming.mission_status;
    state.snap.lock_active = incoming.lock_active;
    state.snap.available_runs = incoming.available_runs;
    return;
  }

  if (incoming.is_delta && state.snap && state.snap.run_dir === incoming.run_dir) {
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

  if (incoming.run_dir) {
    state.selectedRunDir = incoming.run_dir;
  }
  if (incoming.initial_tab && !state.tabChosenByUser) {
    state.tab = incoming.initial_tab;
  }
  if (state.graph.live && state.snap) {
    state.graph.cursor = state.snap.messages.length;
  }
}

async function pollServer(forceFull = false): Promise<void> {
  if (!state.connected || pollInFlight) return;
  pollInFlight = true;
  try {
    const cur = state.snap;
    const sameRun = Boolean(cur && (!state.selectedRunDir || cur.run_dir === state.selectedRunDir));
    const lastSeq =
      !forceFull && sameRun && cur && cur.messages.length > 0
        ? cur.messages[cur.messages.length - 1].seq
        : undefined;
    const etag = !forceFull && sameRun && cur ? cur.etag : undefined;

    const res = await app.callServerTool({
      name: "app_poll_board",
      arguments: {
        ...(state.selectedRunDir ? { run_dir: state.selectedRunDir } : {}),
        ...(etag ? { etag } : {}),
        ...(typeof lastSeq === "number" ? { since_seq: lastSeq } : { tail: 220 }),
      },
    });

    const structured = res.structuredContent as unknown as BoardPollSnapshot | undefined;
    if (structured) {
      const changed = !structured.not_modified;
      mergeIncomingSnapshot(structured);
      state.loading = false;
      if (changed) {
        renderApp();
        if (state.tab === "board" && state.boardFilter.follow) {
          window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
        }
      }
    }
  } catch {
    // Frame may be closing or server restarting; keep existing view intact
  } finally {
    pollInFlight = false;
    scheduleNextPoll();
  }
}

function scheduleNextPoll(): void {
  if (pollTimer) window.clearTimeout(pollTimer);
  const ms = state.snap?.has_run ? POLL_ACTIVE_MS : POLL_IDLE_MS;
  pollTimer = window.setTimeout(() => {
    void pollServer(false);
  }, ms);
}

async function ensureActiveScreenshotLoaded(): Promise<void> {
  const shots = state.snap?.view?.screenshots ?? [];
  if (shots.length === 0) return;
  const idx = Math.max(0, Math.min(state.reelIndex, shots.length - 1));
  const cur = shots[idx];
  if (!cur || cur.data_url || !cur.path) return;
  if (state.mediaCache.has(cur.path) || state.mediaInFlight.has(cur.path)) return;

  state.mediaInFlight.add(cur.path);
  try {
    const res = await app.callServerTool({
      name: "app_load_media",
      arguments: {
        ...(state.snap?.run_dir ? { run_dir: state.snap.run_dir } : {}),
        ...(state.snap?.workspace ? { workspace: state.snap.workspace } : {}),
        path: cur.path,
      },
    });
    const sc = res.structuredContent as { data_url?: string } | undefined;
    if (sc?.data_url) {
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

async function sendControlAction(
  action: "pause" | "resume" | "abort" | "inject" | "adopt_ratchet",
  extra: { note?: string; ratchet_target?: string } = {}
): Promise<void> {
  try {
    const res = await app.callServerTool({
      name: "app_control_mission",
      arguments: {
        ...(state.snap?.run_dir ? { run_dir: state.snap.run_dir } : {}),
        ...(state.snap?.workspace ? { workspace: state.snap.workspace } : {}),
        action,
        ...extra,
      },
    });
    const sc = res.structuredContent as { message?: string; status?: string } | undefined;
    showToast(sc?.message || `Mission action "${action}" applied.`);
    await pollServer(true);
  } catch (err) {
    showToast(`Action failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function jumpToBoardSeq(seq: number): void {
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
  const serializer = new XMLSerializer();
  const xml = serializer.serializeToString(clone);
  const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `triad-swarm-${state.snap?.mission_id || "graph"}.svg`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  showToast("Exported @mention topology SVG.");
}

function renderEmptyState(snap: BoardPollSnapshot | null): string {
  const caps = state.connected ? app.getHostCapabilities() : undefined;
  const canMsg = Boolean(caps && "message" in caps && caps.message);

  return `<div class="empty-wrap">
    <div class="empty-card">
      ${ICONS.triadHero}
      <h2 class="empty-title">No active Triad Swarm in this workspace</h2>
      <p class="empty-body">
        Start a heterogeneous swarm with <code>/triad</code> in chat. Gemini 4 Carbon maps the repository into a ≤2KB Context Pack, Claude Fable orchestrates Wave 0 &amp; parallel Git worktrees, and Codex Astra runs blind convergence review.
      </p>
      <div class="empty-triad-pills">
        <span class="model-badge fam-gemini">Gemini 4 Carbon · 1M</span>
        <span class="model-badge fam-claude">Claude Fable / Opus · 20x</span>
        <span class="model-badge fam-codex">GPT-6.2 Astra · 5x</span>
      </div>
      ${
        canMsg
          ? `<div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap;justify-content:center">
              <button type="button" class="pri-btn" id="empty-run-doctor">Run /triad Readiness Doctor</button>
            </div>`
          : ""
      }
      <div class="empty-hint">
        <span class="live-dot" style="background:var(--sw-fg-faint)"></span>
        <span>${snap?.engine_installed ? "triad-engine binary detected · watching .triad/runs/" : "Standing by for mission bus (.triad/runs/)"}</span>
      </div>
    </div>
  </div>`;
}

function renderApp(): void {
  const root = document.getElementById("app");
  if (!root) return;

  // Preserve active input focus & cursor when live polling re-renders
  const activeEl = document.activeElement as HTMLInputElement | null;
  const activeId = activeEl?.id || "";
  const activeVal = activeEl && "value" in activeEl ? activeEl.value : "";
  const selStart = activeEl?.selectionStart ?? null;

  if (state.loading && !state.snap) {
    return;
  }

  const snap = state.snap;
  if (!snap || !snap.has_run) {
    root.innerHTML = renderEmptyState(snap);
    bindEvents();
    return;
  }

  if (state.tab === "overview") {
    void ensureActiveScreenshotLoaded();
  }

  const caps = state.connected ? app.getHostCapabilities() : undefined;
  const canSendMessage = Boolean(caps && "message" in caps && caps.message);
  const canAttachContext = Boolean(
    caps && "updateModelContext" in caps && caps.updateModelContext
  );

  const title = snap.members_state?.title || snap.view?.headline || snap.mission_id || "Triad Swarm";
  const tier = (snap.view?.tier || snap.members_state?.tier || "M").toUpperCase();
  const status = snap.mission_status || "running";
  const liveLabel =
    status === "running"
      ? "Live"
      : status === "paused"
        ? "Paused"
        : status === "escalated"
          ? "Escalated"
          : status === "completed"
            ? "Completed"
            : status;

  const alertCount = (snap.view?.attention.length ?? 0) + snap.pending_events.length;
  const memberCount = snap.members_state?.members.length ?? 0;
  const blockingCount =
    (snap.view?.reviews?.locked_r1_issues.length ?? 0) +
    (snap.view?.reviews?.findings.filter(
      (f) => f.severity.startsWith("P0") || f.severity.startsWith("P1")
    ).length ?? 0);

  let bodyHtml = "";
  if (state.tab === "overview") {
    bodyHtml = renderOverviewHtml(snap, {
      reelIndex: state.reelIndex,
      mediaCache: state.mediaCache,
      canSendMessage,
    });
  } else if (state.tab === "board") {
    bodyHtml = renderBoardHtml(snap, state.boardFilter);
  } else if (state.tab === "members") {
    bodyHtml = renderMembersHtml(snap, state.membersSearch);
  } else if (state.tab === "graph") {
    bodyHtml = renderGraphHtml(snap, state.graph);
  } else if (state.tab === "arena") {
    bodyHtml = renderArenaHtml(snap, {
      showAdvisoryNotes: state.showAdvisoryNotes,
      canAttachContext,
    });
  }

  // Lightbox overlay
  let lightboxHtml = "";
  if (state.lightboxIdx !== null && snap.view?.screenshots[state.lightboxIdx]) {
    const shot = snap.view.screenshots[state.lightboxIdx];
    const src = shot.data_url || (shot.path ? state.mediaCache.get(shot.path) : "") || "";
    if (src) {
      lightboxHtml = `<div class="lightbox" id="triad-lightbox">
        <div class="lightbox-head">
          <div>
            <strong>${esc(shot.caption)}</strong>
            ${shot.route ? `<span class="ts" style="margin-left:8px">${esc(shot.route)}</span>` : ""}
          </div>
          <button type="button" class="icon-btn" id="lightbox-close" style="color:#fff">${ICONS.close}</button>
        </div>
        <div class="lightbox-body">
          <img src="${esc(src)}" alt="${esc(shot.caption)}" />
        </div>
      </div>`;
    }
  }

  const runSwitcherHtml =
    snap.available_runs.length > 1
      ? `<select id="header-run-select" class="select-pill" title="Switch mission run">
          ${snap.available_runs
            .map(
              (r) =>
                `<option value="${esc(r.run_dir)}" ${r.run_dir === snap.run_dir ? "selected" : ""}>[${esc(r.tier)}] ${esc(r.title)}</option>`
            )
            .join("")}
        </select>`
      : "";

  root.innerHTML = `
    <header class="header">
      <div class="header-row">
        <h1 class="swarm-title" title="${esc(title)}">${esc(title)}</h1>
        ${runSwitcherHtml}
        <span class="tier-pill tier-${esc(tier)}">Tier ${esc(tier)}</span>
        <span class="live ${esc(status)}">
          <span class="live-dot"></span>
          <span>${esc(liveLabel)}</span>
        </span>
        <div class="header-controls">
          ${
            status === "running"
              ? `<button type="button" class="icon-btn" id="hdr-pause" title="Pause mission">${ICONS.pause}</button>`
              : status === "paused"
                ? `<button type="button" class="icon-btn" id="hdr-resume" title="Resume mission">${ICONS.play}</button>`
                : ""
          }
          ${
            status === "running" || status === "paused" || status === "escalated"
              ? `<button type="button" class="icon-btn danger" id="hdr-abort" title="Abort mission & release active.lock">${ICONS.stop}</button>`
              : ""
          }
        </div>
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
          ${memberCount > 0 ? `<span class="tab-count">${memberCount}</span>` : ""}
        </button>
        <button type="button" role="tab" class="tab ${state.tab === "graph" ? "active" : ""}" data-tab="graph">
          <span>Graph</span>
        </button>
        <button type="button" role="tab" class="tab ${state.tab === "arena" ? "active" : ""}" data-tab="arena">
          <span>Arena &amp; Reviews</span>
          ${blockingCount > 0 ? `<span class="tab-count bad">${blockingCount}</span>` : ""}
        </button>
      </nav>
    </header>

    <main class="main">${bodyHtml}</main>
    ${lightboxHtml}
  `;

  bindEvents();
  renderToastOnly();

  if (activeId) {
    const restored = document.getElementById(activeId) as HTMLInputElement | null;
    if (restored) {
      restored.focus();
      if (activeId === "board-steer-input") {
        restored.value = activeVal;
      }
      if (selStart !== null && (restored.type === "search" || restored.type === "text")) {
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
  // Tab switching
  document.querySelectorAll<HTMLButtonElement>(".tab[data-tab], [data-switch-tab]").forEach((btn) => {
    btn.onclick = () => {
      const next = (btn.dataset.tab || btn.dataset.switchTab) as TabId;
      if (!next) return;
      state.tab = next;
      state.tabChosenByUser = true;
      renderApp();
    };
  });

  // Run selector
  const runSel = document.getElementById("header-run-select") as HTMLSelectElement | null;
  if (runSel) {
    runSel.onchange = () => {
      state.selectedRunDir = runSel.value;
      state.reelIndex = 0;
      void pollServer(true);
    };
  }

  // Header controls
  const pauseBtn = document.getElementById("hdr-pause");
  if (pauseBtn) pauseBtn.onclick = () => void sendControlAction("pause");
  const resumeBtn = document.getElementById("hdr-resume");
  if (resumeBtn) resumeBtn.onclick = () => void sendControlAction("resume");
  const abortBtn = document.getElementById("hdr-abort");
  if (abortBtn) abortBtn.onclick = () => void sendControlAction("abort", { note: "Aborted from Aux Pane" });

  // Empty state doctor launch
  const docBtn = document.getElementById("empty-run-doctor");
  if (docBtn) {
    docBtn.onclick = async () => {
      try {
        await app.sendMessage({
          role: "user",
          content: [{ type: "text", text: "/triad Run readiness doctor check across Claude and Codex subscriptions" }],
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

  // Escalation quick reply
  document.querySelectorAll<HTMLButtonElement>("[data-escalate-reply]").forEach((btn) => {
    btn.onclick = async () => {
      const txt = btn.dataset.escalateReply;
      if (!txt) return;
      try {
        await app.sendMessage({ role: "user", content: [{ type: "text", text: txt }] });
        showToast("Sent escalation decision to Gemini liaison.");
      } catch {
        showToast("Could not send message on this surface.");
      }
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
      const total = state.snap?.view?.screenshots.length ?? 0;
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

  // Board filters & composer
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
  const fChan = document.getElementById("filter-channel") as HTMLSelectElement | null;
  if (fChan) {
    fChan.onchange = () => {
      state.boardFilter.channel = fChan.value;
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
  const steerForm = document.getElementById("board-steer-form") as HTMLFormElement | null;
  if (steerForm) {
    steerForm.onsubmit = (ev) => {
      ev.preventDefault();
      const inp = document.getElementById("board-steer-input") as HTMLInputElement | null;
      const val = inp?.value.trim() || "";
      if (!val) return;
      if (inp) inp.value = "";
      void sendControlAction("inject", { note: val });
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

  // Members search & click-to-filter
  const mSearch = document.getElementById("members-search") as HTMLInputElement | null;
  if (mSearch) {
    mSearch.oninput = () => {
      state.membersSearch = mSearch.value;
      renderApp();
    };
  }
  document.querySelectorAll<HTMLElement>("[data-member-filter]").forEach((el) => {
    el.onclick = () => {
      const member = el.dataset.memberFilter;
      if (!member) return;
      state.tab = "board";
      state.tabChosenByUser = true;
      state.boardFilter.filtersOpen = true;
      state.boardFilter.fromAgent = member;
      renderApp();
    };
  });

  // Graph replay controls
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
  const gExport = document.getElementById("graph-export-svg");
  if (gExport) gExport.onclick = exportGraphSvg;

  // Arena & Reviews controls
  const advBtn = document.getElementById("toggle-advisory-notes");
  if (advBtn) {
    advBtn.onclick = () => {
      state.showAdvisoryNotes = !state.showAdvisoryNotes;
      renderApp();
    };
  }
  const ratchetBtn = document.getElementById("adopt-ratchet-btn");
  if (ratchetBtn) {
    ratchetBtn.onclick = () => {
      const target = state.snap?.view?.ratchet?.target_file;
      void sendControlAction("adopt_ratchet", { ratchet_target: target });
    };
  }
  const attachBtn = document.getElementById("attach-ratchet-ctx");
  if (attachBtn) {
    attachBtn.onclick = async () => {
      const r = state.snap?.view?.ratchet;
      if (!r) return;
      try {
        await app.updateModelContext({
          content: [
            {
              type: "text",
              text: `Harness Ratchet Rule (${r.title} -> ${r.target_file}):\n${r.rule}`,
              _meta: {
                "com.google.antigravity/ui": {
                  label: `Ratchet: ${r.title}`,
                },
              },
            } as never,
          ],
        });
        showToast("Attached Harness Ratchet rule as context pill to next message.");
      } catch {
        showToast("Context attachment is unavailable on this surface.");
      }
    };
  }
}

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
  const tab = (toolArgs as { tab?: TabId } | undefined)?.tab;
  if (tab) {
    state.tab = tab;
  }
};

app.ontoolresult = (result) => {
  const sc = result.structuredContent as unknown as BoardPollSnapshot | undefined;
  if (sc) {
    mergeIncomingSnapshot(sc);
    state.loading = false;
    renderApp();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  syncFallbackColorScheme(ctx.theme);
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
