import { ICONS } from "./icons";
import { beeTileStyle, memberStatusToBeeState, renderBeeSpriteHtml, renderBeeWorkerChipHtml } from "./pixel_bee";
import type { SwarmPollSnapshot } from "./types";
import { esc, fmtTime } from "./utils";

function ref(seq: number) {
  return `<button class="seq-pill" data-jump-seq="${seq}">#${seq}</button>`;
}
export function renderOverviewHtml(
  snap: SwarmPollSnapshot,
  ui: { reelIndex: number; mediaCache: Map<string, string> },
) {
  const overview = snap.overview;
  if (!overview) return "";
  const { groups, screenshots, attention } = overview;
  const roster = snap.members_state?.members ?? [];
  const done = groups.filter((g) => g.status === "done").length;
  const index = Math.max(0, Math.min(ui.reelIndex, screenshots.length - 1));
  const shot = screenshots[index];
  const image = shot && ui.mediaCache.get(shot.path);
  return `<div class="ov-stack">
    ${
      attention.length
        ? `<div class="alert-list">${attention
            .map(
              (a) => `<div class="alert-banner ${a.kind === "error" ? "error" : ""}">
      <span class="alert-dot"></span><div><strong>${a.kind === "429" ? "429 · " : a.kind === "stuck" ? "@monitor · " : ""}${esc(a.title)}</strong> ${a.seq ? ref(a.seq) : ""}
      <div class="alert-detail">${esc(a.detail)} ${a.agent ? "@" + esc(a.agent) : ""}
      ${a.kind === "429" ? " · Waiting for a new post or model change" : ""}</div></div></div>`,
            )
            .join("")}</div>`
        : ""
    }
    <section class="card"><span class="card-lbl">Goal</span><h2 class="goal-title">${esc(overview.goal || snap.members_state?.title || "Swarm")}</h2>
      ${overview.summary ? `<p class="ov-summary">${esc(overview.summary)}</p>` : ""}
      ${groups.length ? `<div class="goal-progress"><progress max="${groups.length}" value="${done}"></progress><span>${done} of ${groups.length} done</span></div>` : ""}
    </section>
    <section class="card"><div class="sec-head"><span class="card-lbl">The Team</span>
      <button class="ghost-btn subtle" data-switch-tab="graph" data-open-hive>Open Hive →</button></div>
      <div class="ov-crew-strip">${roster
        .filter((m) => !m.killed && m.status !== "killed" && m.provider !== "system")
        .map(
          (m) =>
            `<button class="ov-crew-bee" data-transcript="${esc(m.name)}" title="@${esc(m.name)} · ${esc(m.activity)}">
        <span class="ov-crew-tile" style="${esc(beeTileStyle(m.name, m.role))}">${renderBeeSpriteHtml(m.name, m.role, memberStatusToBeeState(m.status), "sz-2x")}
        <i class="ov-crew-dot ${m.status === "working" ? "working" : "warn"}"></i></span><span class="ov-crew-name">@${esc(m.name)}</span></button>`,
        )
        .join("")}</div></section>
    <section><div class="sec-head"><span class="sec-title">Work Groups</span></div>
      ${
        groups.length
          ? `<div class="ws-grid">${groups
              .map(
                (g) => `<article class="ws-card">
        <span class="ws-state-icon ${esc(g.status)}" title="${esc(g.status)}">${g.status === "done" ? "✓" : g.status === "blocked" ? "!" : ""}</span>
        <div class="ws-main"><div class="ws-top"><strong class="ws-title">${esc(g.title)}</strong>
        ${g.owners
          .map((name) => {
            const m = roster.find((r) => r.name === name);
            return renderBeeWorkerChipHtml(name, m?.role, m?.status === "working");
          })
          .join("")}</div>
        ${g.summary ? `<p class="ws-summary">${esc(g.summary)}</p>` : ""}
        <div class="file-pills">${(g.files ?? []).map((f) => `<button class="file-pill" data-open-file="${esc(f)}">${ICONS.file}${esc(f)}</button>`).join("")}
        ${(g.refs ?? []).map(ref).join("")}</div></div></article>`,
              )
              .join("")}</div>`
          : '<p class="ov-summary">Coordinator can publish work groups via <code>swarm_overview</code>, or view live activity in <b>Board</b> and <b>Graph → Hive</b>.</p>'
      }</section>
    ${
      shot
        ? `<section class="card"><div class="sec-head"><span class="card-lbl">Screenshot Timeline</span><span class="count-badge">${index + 1} / ${screenshots.length}</span></div>
      <div class="reel-stage">${image ? `<img data-lightbox-idx="${index}" src="${esc(image)}" alt="${esc(shot.caption)}">` : "Preview unavailable"}</div>
      <div class="reel-caption">${esc(shot.caption)}</div><div class="reel-meta">${esc([shot.route, shot.agent, fmtTime(shot.ts)].filter(Boolean).join(" · "))} ${shot.seq ? ref(shot.seq) : ""}</div>
      ${
        screenshots.length > 1
          ? `<div class="reel-scrubber"><button class="icon-btn" data-reel-step="-1" aria-label="Previous screenshot">${ICONS.prev}</button>
      <input type="range" data-reel-slider aria-label="Screenshot timeline" min="0" max="${screenshots.length - 1}" value="${index}">
      <button class="icon-btn" data-reel-step="1" aria-label="Next screenshot">${ICONS.next}</button></div>`
          : ""
      }</section>`
        : ""
    }
  </div>`;
}
