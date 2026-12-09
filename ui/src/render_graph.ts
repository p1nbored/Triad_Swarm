import { detectModelFamily, ICONS } from "./icons.js";
import type { BoardMessage, BoardPollSnapshot, MemberInfo } from "./types.js";
import { esc, fmtTime, renderSafeMarkdown } from "./utils.js";

export interface GraphUiState {
  live: boolean;
  cursor: number; // 1..messages.length
  playing: boolean;
  speed: number;
  hideInactive: boolean;
  expandAll: boolean;
}

interface NodePos {
  name: string;
  role: string;
  model: string;
  status: string;
  x: number;
  y: number;
}

function familyStrokeColor(fam: string): string {
  if (fam === "gemini") return "var(--sw-gemini)";
  if (fam === "codex") return "var(--sw-codex)";
  if (fam === "claude") return "var(--sw-claude)";
  return "var(--sw-fg-muted)";
}

export function renderGraphHtml(snap: BoardPollSnapshot, gs: GraphUiState): string {
  const msgs = snap.messages;
  const maxIdx = msgs.length;
  const activeLimit = gs.live || maxIdx === 0 ? maxIdx : Math.max(1, Math.min(gs.cursor, maxIdx));
  const slice = msgs.slice(0, activeLimit);
  const currentMsg: BoardMessage | undefined = slice[slice.length - 1];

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
  const height = Math.max(270, 180 + Math.ceil(Math.max(0, nodesList.length - 2) / 3) * 82);

  // Position command/liaison nodes at top tier, squad workers in rows or arc below
  const topTier = nodesList.filter(
    (n) => n.role === "liaison" || n.role === "coordinator" || n.name.includes("liaison") || n.name.includes("master")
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
        status: n.status,
        x,
        y: 52,
      });
    });
  }

  const cols = Math.min(4, Math.max(1, bottomTier.length));
  bottomTier.forEach((n, i) => {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const itemsInRow = Math.min(cols, bottomTier.length - row * cols);
    const x = ((col + 1) / (itemsInRow + 1)) * width;
    const y = (topTier.length > 0 ? 152 : 76) + row * 84;
    positioned.set(n.name, {
      name: n.name,
      role: n.role,
      model: n.model,
      status: n.status,
      x,
      y,
    });
  });

  // Aggregate directed @mention edges up to activeLimit
  const edgeCounts = new Map<string, { from: string; to: string; count: number; viaAll: boolean; isCurrent: boolean }>();
  for (const m of slice) {
    const isCur = currentMsg?.seq === m.seq;
    const targets = [...m.mentions];
    if (gs.expandAll && (m.text.includes("@all") || targets.includes("all"))) {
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
      const fam = detectModelFamily(e.from);
      pulsesSvg.push(
        `<circle r="4.2" fill="${familyStrokeColor(fam)}">
          <animateMotion dur="1.1s" repeatCount="indefinite" path="${pathD}" />
        </circle>`
      );
    }
  }

  const nodesSvg = Array.from(positioned.values())
    .map((n) => {
      const fam = detectModelFamily(n.model || n.name);
      const isHot = currentMsg && (currentMsg.agent === n.name || currentMsg.mentions.includes(n.name));
      const label = n.name.length > 16 ? `${n.name.slice(0, 15)}…` : n.name;
      const boxW = Math.max(108, label.length * 7.2 + 30);
      const halfW = boxW / 2;
      const dotColor =
        n.status === "working"
          ? "var(--sw-success)"
          : n.status === "paused"
            ? "var(--sw-warning)"
            : "var(--sw-fg-faint)";

      return `<g class="g-node" data-member-filter="${esc(n.name)}" transform="translate(${n.x.toFixed(1)}, ${n.y.toFixed(1)})" style="cursor:pointer">
        <rect x="${(-halfW).toFixed(1)}" y="-17" width="${boxW.toFixed(1)}" height="34" rx="17"
          fill="${isHot ? "var(--sw-fill)" : "var(--sw-bg)"}"
          stroke="${isHot ? familyStrokeColor(fam) : "var(--sw-card-border)"}"
          stroke-width="${isHot ? "1.8" : "1.1"}" />
        <circle cx="${(-halfW + 14).toFixed(1)}" cy="0" r="4" fill="${dotColor}" />
        <text x="4" y="4" text-anchor="middle" font-size="11.5" font-weight="500" fill="var(--sw-fg)">@${esc(label)}</text>
      </g>`;
    })
    .join("");

  return `<div>
    <div class="player-card">
      <div class="player-row">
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
        <label class="switch">
          <input type="checkbox" id="graph-hide-inactive" ${gs.hideInactive ? "checked" : ""} />
          <span class="switch-track"></span>
          <span>Hide inactive</span>
        </label>
        <label class="switch">
          <input type="checkbox" id="graph-expand-all" ${gs.expandAll ? "checked" : ""} />
          <span class="switch-track"></span>
          <span>Expand @all</span>
        </label>
        <select id="graph-speed" class="select-pill" aria-label="Replay speed">
          ${[0.5, 1, 2, 4, 8]
            .map((sp) => `<option value="${sp}" ${gs.speed === sp ? "selected" : ""}>${sp}×</option>`)
            .join("")}
        </select>
        <button type="button" class="ghost-btn" id="graph-export-svg" title="Download topology SVG snapshot">
          ${ICONS.download}<span>Export SVG</span>
        </button>
      </div>
    </div>

    <div class="graph-stage">
      <svg id="triad-graph-svg" class="graph-svg" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <marker id="ts-arrow" viewBox="0 0 10 10" refX="22" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="var(--sw-fg-muted)" />
          </marker>
        </defs>
        ${edgesSvg.join("\n")}
        ${pulsesSvg.join("\n")}
        ${nodesSvg}
      </svg>
    </div>

    ${
      currentMsg
        ? `<div class="replay-caption">
            <div style="display:flex;justify-content:space-between;margin-bottom:4px">
              <strong>@${esc(currentMsg.agent)} ${
                currentMsg.mentions.length ? `→ ${currentMsg.mentions.map((m) => `@${esc(m)}`).join(" ")}` : ""
              }</strong>
              <span class="ts">#${currentMsg.seq} · ${esc(fmtTime(currentMsg.ts))}</span>
            </div>
            <div>${renderSafeMarkdown(currentMsg.text)}</div>
          </div>`
        : ""
    }
  </div>`;
}
