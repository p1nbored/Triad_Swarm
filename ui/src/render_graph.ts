import { detectModelFamily, ICONS } from "./icons.js";
import { beeDataUrl, memberStatusToBeeState } from "./pixel_bee.js";
import { type HiveUiState, renderHiveMapHtml } from "./render_hive.js";
import type { BoardMessage, BoardPollSnapshot, MemberInfo } from "./types.js";
import { esc, fmtTime, renderSafeMarkdown } from "./utils.js";

export interface GifPreviewState {
  blobUrl: string;
  fileName: string;
  frameCount: number;
  byteSize: number;
  pacing: "even" | "realtime";
}

export interface GraphUiState {
  mode: "hive" | "mentions";
  live: boolean;
  cursor: number;
  playing: boolean;
  speed: number;
  pacing: "even" | "realtime";
  hideInactive: boolean;
  expandAll: boolean;
  hive: HiveUiState;
  gifPreview: GifPreviewState | null;
}

interface NodePos {
  name: string;
  role: string;
  model: string;
  provider: string;
  status: string;
  killed?: boolean;
  x: number;
  y: number;
}

function familyStrokeColor(fam: string): string {
  if (fam === "gemini") return "var(--sw-gemini)";
  if (fam === "codex") return "var(--sw-codex)";
  if (fam === "claude") return "var(--sw-claude)";
  return "var(--sw-fg-muted)";
}

function renderMentionsSvgHtml(
  snap: BoardPollSnapshot,
  gs: GraphUiState,
  slice: BoardMessage[],
  currentMsg: BoardMessage | undefined
): string {
  const msgs = snap.messages;
  const rosterMap = new Map<string, MemberInfo>();
  for (const m of snap.members_state?.members ?? []) {
    rosterMap.set(m.name, m);
  }
  for (const msg of msgs) {
    if (!rosterMap.has(msg.agent)) {
      rosterMap.set(msg.agent, {
        name: msg.agent,
        role: msg.role || "worker",
        model: msg.model || msg.agent,
        provider: "",
        status: "waiting",
        activity: "",
        steps: 0,
        last_read_seq: msg.seq,
        updated_at: msg.ts,
      });
    }
    for (const target of msg.mentions) {
      if (target !== "all" && !rosterMap.has(target)) {
        rosterMap.set(target, {
          name: target,
          role: "worker",
          model: target,
          provider: "",
          status: "waiting",
          activity: "",
          steps: 0,
          last_read_seq: 0,
          updated_at: msg.ts,
        });
      }
    }
  }

  let nodesList = Array.from(rosterMap.values());
  if (gs.hideInactive) {
    const activeNames = new Set<string>();
    for (const m of slice) {
      activeNames.add(m.agent);
      for (const t of m.mentions) activeNames.add(t);
    }
    nodesList = nodesList.filter((n) => n.status === "working" || activeNames.has(n.name));
  }

  const width = 680;
  const height = Math.max(270, 180 + Math.ceil(Math.max(0, nodesList.length - 2) / 3) * 84);

  const topTier = nodesList.filter(
    (n) =>
      n.role === "liaison" ||
      n.role === "coordinator" ||
      n.name.includes("liaison") ||
      n.name.includes("master")
  );
  const bottomTier = nodesList.filter((n) => !topTier.includes(n));

  const positioned = new Map<string, NodePos>();
  if (topTier.length > 0) {
    topTier.forEach((n, i) => {
      const x = ((i + 1) / (topTier.length + 1)) * width;
      positioned.set(n.name, {
        name: n.name,
        role: n.role,
        model: n.model,
        provider: n.provider,
        status: n.status,
        killed: n.killed,
        x,
        y: 54,
      });
    });
  }

  const cols = Math.min(4, Math.max(1, bottomTier.length));
  bottomTier.forEach((n, i) => {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const itemsInRow = Math.min(cols, bottomTier.length - row * cols);
    const x = ((col + 1) / (itemsInRow + 1)) * width;
    const y = (topTier.length > 0 ? 154 : 78) + row * 84;
    positioned.set(n.name, {
      name: n.name,
      role: n.role,
      model: n.model,
      provider: n.provider,
      status: n.status,
      killed: n.killed,
      x,
      y,
    });
  });

  const edgeCounts = new Map<
    string,
    { from: string; to: string; count: number; viaAll: boolean; isCurrent: boolean }
  >();
  for (const m of slice) {
    const isCur = currentMsg?.seq === m.seq;
    const targets = [...m.mentions];
    if (gs.expandAll && (m.all || m.text.includes("@all") || targets.includes("all"))) {
      for (const peer of positioned.keys()) {
        if (peer !== m.agent && !targets.includes(peer)) {
          const key = `${m.agent}->${peer}:all`;
          const prev = edgeCounts.get(key);
          edgeCounts.set(key, {
            from: m.agent,
            to: peer,
            count: (prev?.count ?? 0) + 1,
            viaAll: true,
            isCurrent: Boolean(prev?.isCurrent || isCur),
          });
        }
      }
    }
    for (const t of targets) {
      if (t === "all" || t === m.agent) continue;
      if (!positioned.has(m.agent) || !positioned.has(t)) continue;
      const key = `${m.agent}->${t}`;
      const prev = edgeCounts.get(key);
      edgeCounts.set(key, {
        from: m.agent,
        to: t,
        count: (prev?.count ?? 0) + 1,
        viaAll: false,
        isCurrent: Boolean(prev?.isCurrent || isCur),
      });
    }
  }

  const edgesSvg: string[] = [];
  const pulsesSvg: string[] = [];

  for (const [key, e] of edgeCounts.entries()) {
    const a = positioned.get(e.from);
    const b = positioned.get(e.to);
    if (!a || !b) continue;

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const mx = (a.x + b.x) / 2 - dy * 0.14;
    const my = (a.y + b.y) / 2 + dx * 0.08;
    const pathD = `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
    const strokeW = Math.min(4.5, 1.3 + Math.log2(e.count + 1) * 0.9);
    const opacity = e.isCurrent ? 0.88 : e.viaAll ? 0.22 : 0.34;
    const dash = e.viaAll ? `stroke-dasharray="4 4"` : "";
    const pathId = `edge-${key.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

    edgesSvg.push(
      `<path id="${pathId}" d="${pathD}" fill="none" stroke="var(--sw-fg)" stroke-opacity="${opacity}" stroke-width="${strokeW.toFixed(2)}" ${dash} marker-end="url(#ts-arrow)" />`
    );

    if (e.count > 1) {
      const lx = 0.25 * a.x + 0.5 * mx + 0.25 * b.x;
      const ly = 0.25 * a.y + 0.5 * my + 0.25 * b.y;
      edgesSvg.push(
        `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" font-size="10" fill="var(--sw-fg-muted)" style="paint-order:stroke;stroke:var(--sw-card);stroke-width:4px">${e.count}</text>`
      );
    }

    if (e.isCurrent) {
      const fam = detectModelFamily(a.model || e.from, a.provider);
      pulsesSvg.push(
        `<circle r="4.2" fill="${familyStrokeColor(fam)}">
          <animateMotion dur="1.1s" repeatCount="indefinite" path="${pathD}" />
        </circle>`
      );
    }
  }

  const nodesSvg = Array.from(positioned.values())
    .map((n) => {
      const fam = detectModelFamily(n.model || n.name, n.provider);
      const isHot = Boolean(
        currentMsg && (currentMsg.agent === n.name || currentMsg.mentions.includes(n.name))
      );
      const label = n.name.length > 15 ? `${n.name.slice(0, 14)}…` : n.name;
      const boxW = Math.max(122, label.length * 7.2 + 44);
      const halfW = boxW / 2;
      const beeUrl = beeDataUrl(
        n.name,
        n.role,
        isHot ? "working" : memberStatusToBeeState(n.status, n.killed),
        0
      );

      return `<g class="g-node" data-member-filter="${esc(n.name)}" transform="translate(${n.x.toFixed(1)}, ${n.y.toFixed(1)})" style="cursor:pointer">
        <rect x="${(-halfW).toFixed(1)}" y="-18" width="${boxW.toFixed(1)}" height="36" rx="18"
          fill="${isHot ? "var(--sw-fill)" : "var(--sw-bg)"}"
          stroke="${isHot ? familyStrokeColor(fam) : "var(--sw-card-border)"}"
          stroke-width="${isHot ? "1.8" : "1.1"}" />
        <image href="${beeUrl}" x="${(-halfW + 10).toFixed(1)}" y="-9" width="22" height="18" style="image-rendering:pixelated" />
        <text x="11" y="4" text-anchor="middle" font-size="11.5" font-weight="500" fill="var(--sw-fg)">@${esc(label)}</text>
      </g>`;
    })
    .join("");

  return `<div class="graph-stage">
    <svg id="triad-graph-svg" class="graph-svg" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <marker id="ts-arrow" viewBox="0 0 10 10" refX="26" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="var(--sw-fg-muted)" />
        </marker>
      </defs>
      ${edgesSvg.join("\n")}
      ${pulsesSvg.join("\n")}
      ${nodesSvg}
    </svg>
  </div>`;
}

export function renderGraphHtml(snap: BoardPollSnapshot, gs: GraphUiState): string {
  const msgs = snap.messages;
  const maxIdx = msgs.length;
  const activeLimit = gs.live || maxIdx === 0 ? maxIdx : Math.max(1, Math.min(gs.cursor, maxIdx));
  const slice = msgs.slice(0, activeLimit);
  const currentMsg: BoardMessage | undefined = slice[slice.length - 1];

  const stageHtml =
    gs.mode === "hive"
      ? renderHiveMapHtml(snap, gs.hive, slice, gs.live)
      : renderMentionsSvgHtml(snap, gs, slice, currentMsg);

  const gifModalHtml = gs.gifPreview
    ? `<div class="gif-modal" id="gif-preview-modal">
        <div class="gif-modal-card">
          <div class="sec-head" style="margin-bottom:8px">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <strong>Animated GIF89a Replay</strong>
              <span class="phase-step-badge">${gs.gifPreview.frameCount} frames · ${Math.max(1, Math.round(gs.gifPreview.byteSize / 1024))} KB</span>
            </div>
            <button type="button" class="icon-btn" id="gif-modal-close" title="Close GIF preview">${ICONS.close}</button>
          </div>
          <div class="gif-preview-stage">
            <img src="${esc(gs.gifPreview.blobUrl)}" alt="Animated swarm communication replay" />
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:10px;flex-wrap:wrap">
            <div class="seg-toggle" role="group" aria-label="GIF frame pacing">
              <button type="button" class="seg-btn ${gs.gifPreview.pacing === "even" ? "active" : ""}" data-gif-pacing="even">Even pacing</button>
              <button type="button" class="seg-btn ${gs.gifPreview.pacing === "realtime" ? "active" : ""}" data-gif-pacing="realtime">Real-time gaps</button>
            </div>
            <a class="pri-btn" href="${esc(gs.gifPreview.blobUrl)}" download="${esc(gs.gifPreview.fileName)}" style="text-decoration:none">
              ${ICONS.download}<span>Download .gif</span>
            </a>
          </div>
        </div>
      </div>`
    : "";

  return `<div>
    <div class="player-card">
      <div class="player-row">
        <div class="seg-toggle" role="tablist" aria-label="Graph visualization mode">
          <button type="button" class="seg-btn ${gs.mode === "hive" ? "active" : ""}" data-graph-mode="hive">Hive</button>
          <button type="button" class="seg-btn ${gs.mode === "mentions" ? "active" : ""}" data-graph-mode="mentions">Mentions</button>
        </div>
        <button type="button" class="icon-btn" id="graph-start" title="Jump to first post">${ICONS.start}</button>
        <button type="button" class="icon-btn" id="graph-prev" title="Previous post">${ICONS.prev}</button>
        <button type="button" class="icon-btn" id="graph-play" title="${gs.playing ? "Pause replay" : "Play replay"}">
          ${gs.playing ? ICONS.pause : ICONS.play}
        </button>
        <button type="button" class="icon-btn" id="graph-next" title="Next post">${ICONS.next}</button>
        <input id="graph-slider" class="player-slider" type="range" min="${maxIdx ? 1 : 0}" max="${maxIdx}" value="${activeLimit}" />
        <button type="button" id="graph-live" class="pill-btn ${gs.live ? "on" : ""}">
          <span class="live-dot" style="width:5px;height:5px"></span>
          <span>Live</span>
        </button>
      </div>

      <div class="player-row" style="font-size:var(--text-xs);color:var(--sw-fg-muted)">
        <span>Post <b>#${currentMsg?.seq ?? 0}</b> (${activeLimit} / ${maxIdx})</span>
        <span class="spacer"></span>
        ${
          gs.mode === "hive"
            ? `<div style="display:inline-flex;align-items:center;gap:2px">
                <button type="button" class="icon-btn" data-hive-zoom="out" title="Zoom out" ${gs.hive.zoom <= 1.01 ? "disabled" : ""}>${ICONS.minus}</button>
                <button type="button" class="icon-btn" data-hive-zoom="in" title="Zoom in" ${gs.hive.zoom >= 2.75 ? "disabled" : ""}>${ICONS.plus}</button>
                <button type="button" class="icon-btn" data-hive-zoom="fit" title="Fit hive" ${gs.hive.zoom <= 1.01 ? "disabled" : ""}>${ICONS.fit}</button>
              </div>`
            : `<label class="switch">
                <input type="checkbox" id="graph-hide-inactive" ${gs.hideInactive ? "checked" : ""} />
                <span class="switch-track"></span>
                <span>Hide inactive</span>
              </label>
              <label class="switch">
                <input type="checkbox" id="graph-expand-all" ${gs.expandAll ? "checked" : ""} />
                <span class="switch-track"></span>
                <span>Expand @all</span>
              </label>`
        }
        <select id="graph-speed" class="select-pill" aria-label="Replay speed">
          ${[0.5, 1, 2, 4, 8]
            .map((sp) => `<option value="${sp}" ${gs.speed === sp ? "selected" : ""}>${sp}×</option>`)
            .join("")}
        </select>
        <button type="button" class="ghost-btn" id="graph-export-gif" title="Encode animated GIF89a replay">
          ${ICONS.film}<span>Export GIF</span>
        </button>
        <button type="button" class="ghost-btn" id="graph-export-svg" title="Download current SVG snapshot">
          ${ICONS.download}<span>SVG</span>
        </button>
      </div>
    </div>

    ${stageHtml}

    ${
      currentMsg
        ? `<div class="replay-caption">
            <div style="display:flex;justify-content:space-between;margin-bottom:4px">
              <strong>@${esc(currentMsg.agent)} ${
                currentMsg.all
                  ? "→ @all"
                  : currentMsg.mentions.length
                    ? `→ ${currentMsg.mentions.map((m) => `@${esc(m)}`).join(" ")}`
                    : ""
              }</strong>
              <span class="ts">#${currentMsg.seq} · #${esc(currentMsg.channel || "main")} · ${esc(fmtTime(currentMsg.ts))}</span>
            </div>
            <div>${renderSafeMarkdown(currentMsg.text)}</div>
          </div>`
        : ""
    }

    ${gifModalHtml}
  </div>`;
}
