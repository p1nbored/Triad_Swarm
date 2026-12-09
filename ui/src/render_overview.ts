import { detectModelFamily, ICONS } from "./icons.js";
import {
  beeTileStyle,
  memberStatusToBeeState,
  renderBeeSpriteHtml,
  renderBeeWorkerChipHtml,
} from "./pixel_bee.js";
import type { BoardPollSnapshot } from "./types.js";
import { esc, fmtTime } from "./utils.js";

export interface OverviewUiState {
  reelIndex: number;
  mediaCache: Map<string, string>;
  canSendMessage: boolean;
}

export function renderOverviewHtml(snap: BoardPollSnapshot, uiState: OverviewUiState): string {
  const view = snap.view;
  const membersState = snap.members_state;
  const phase = view?.phase ?? membersState?.phase ?? { index: 1, total: 4, label: "Initializing" };
  const totalSegs = Math.max(1, Math.min(phase.total || 4, 8));
  const curIdx = Math.max(1, Math.min(phase.index || 1, totalSegs));

  const segsHtml = Array.from({ length: totalSegs }, (_, i) => {
    const stepNum = i + 1;
    const cls =
      snap.mission_status === "completed" || stepNum < curIdx
        ? "phase-seg done"
        : stepNum === curIdx
          ? "phase-seg current"
          : "phase-seg";
    return `<div class="${cls}"></div>`;
  }).join("");

  // System alerts: 429, stuck, user escalation, pending outbox events
  const alerts: Array<{ cls: string; title: string; detail: string; seq?: number; isEscalation?: boolean }> = [];

  for (const att of view?.attention ?? []) {
    const kind = att.kind.toLowerCase();
    const cls =
      kind.includes("escalation") || kind.includes("error")
        ? "escalation"
        : kind.includes("429") || kind.includes("quota") || kind.includes("stuck")
          ? ""
          : "info";
    const prefix = kind.includes("429") ? "429 Rate-Limit Watchdog · " : "";
    alerts.push({
      cls,
      title: `${prefix}${att.title}`,
      detail: [
        att.detail,
        att.agent ? `Agent: @${att.agent}` : "",
        att.resume_at ? `Auto-resume at ${fmtTime(att.resume_at)}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
      seq: att.seq,
      isEscalation: kind.includes("escalation"),
    });
  }

  for (const ev of snap.pending_events) {
    const isEsc = ev.type === "USER_ESCALATION";
    alerts.push({
      cls: isEsc ? "escalation" : "info",
      title: isEsc
        ? "Human Escalation Required (2-Round Blind Review Cap Hit)"
        : `Awaiting Antigravity Native Callback · ${ev.type}`,
      detail:
        typeof ev.payload?.reason === "string"
          ? ev.payload.reason
          : typeof ev.payload?.summary === "string"
            ? ev.payload.summary
            : `Event ID: ${ev.event_id} (${fmtTime(ev.ts)})`,
      isEscalation: isEsc,
    });
  }

  const alertsHtml =
    alerts.length > 0
      ? `<div class="alert-list">
          ${alerts
            .map(
              (a) => `<div class="alert-banner ${a.cls}">
              <span class="alert-dot"></span>
              <div class="alert-body">
                <div class="alert-title">
                  <span>${esc(a.title)}</span>
                  ${a.seq ? `<button type="button" class="seq-pill" data-jump-seq="${a.seq}">#${a.seq}</button>` : ""}
                </div>
                ${a.detail ? `<div class="alert-detail">${esc(a.detail)}</div>` : ""}
                ${
                  a.isEscalation && uiState.canSendMessage
                    ? `<div style="margin-top:6px;display:flex;gap:6px">
                        <button type="button" class="pri-btn" data-escalate-reply="Approve pragmatic override and finalize mission">Approve Override in Chat</button>
                        <button type="button" class="ghost-btn" data-switch-tab="arena">Inspect Review Findings</button>
                      </div>`
                    : ""
                }
              </div>
            </div>`
            )
            .join("")}
        </div>`
      : "";

  // Live Crew Pixel-Bee Strip (Native Swarm "The team" strip)
  const crewMembers = (membersState?.members ?? []).filter(
    (m) => !m.killed && m.status !== "killed" && m.name !== "user" && m.name !== "monitor"
  );
  const crewHtml =
    crewMembers.length > 0
      ? `<div class="card">
          <div class="sec-head">
            <span class="card-lbl">The Team</span>
            <button type="button" class="ghost-btn subtle" data-switch-tab="graph" style="height:20px;font-size:11px">Open Hive Map →</button>
          </div>
          <div class="ov-crew-strip">
            ${crewMembers
              .map((m) => {
                const art = memberStatusToBeeState(m.status, m.killed);
                const isWorking = art === "working";
                return `<button type="button" class="ov-crew-bee" data-member-filter="${esc(m.name)}" title="@${esc(m.name)} (${esc(m.model)}) — ${esc(m.activity || m.status)}">
                  <span class="ov-crew-tile" style="${esc(beeTileStyle(m.name, m.role))}">
                    ${renderBeeSpriteHtml(m.name, m.role, art, "sz-2x")}
                    ${isWorking ? `<i class="ov-crew-dot working"></i>` : (m.unread_count ?? 0) > 0 ? `<i class="ov-crew-dot warn"></i>` : ""}
                  </span>
                  <span class="ov-crew-name">${esc(m.name)}</span>
                </button>`;
              })
              .join("")}
          </div>
        </div>`
      : "";

  // Frozen Wave 0 Contracts
  const frozen = snap.beads?.frozen_contracts ?? view?.proposals?.synthesis?.frozen_contracts ?? [];
  const frozenHtml =
    frozen.length > 0
      ? `<div class="card">
          <div class="sec-head">
            <span class="card-lbl">Wave 0 Frozen Interface Contracts</span>
            <span class="phase-step-badge">${frozen.length} locked</span>
          </div>
          <div class="file-pills">
            ${frozen
              .map(
                (fp) =>
                  `<button type="button" class="file-pill" data-open-file="${esc(fp)}" title="Open ${esc(fp)} in side pane">${ICONS.file}<span>${esc(fp)}</span></button>`
              )
              .join("")}
          </div>
        </div>`
      : "";

  // Workstreams / Slices
  const workstreams = view?.workstreams ?? [];
  const doneCount = workstreams.filter((w) => w.status === "done" || w.status === "completed").length;
  const memberByName = new Map((membersState?.members ?? []).map((m) => [m.name, m]));

  const workstreamsHtml =
    workstreams.length > 0
      ? `<div>
          <div class="sec-head">
            <span class="sec-title">Parallel Worktree Slices</span>
            <span class="phase-step-badge">${doneCount} / ${workstreams.length} done</span>
          </div>
          <div class="ws-grid">
            ${workstreams
              .map((w) => {
                const st = (w.status || "queued").toLowerCase();
                const iconCls =
                  st === "done" || st === "completed"
                    ? "done"
                    : st === "running" || st === "working" || st === "active"
                      ? "running"
                      : st === "review"
                        ? "review"
                        : st === "blocked" || st === "failed"
                          ? "blocked"
                          : "queued";
                const iconChar = iconCls === "done" ? "✓" : iconCls === "blocked" ? "!" : "";
                const owners = Array.from(
                  new Set([
                    ...(w.owner ? [w.owner] : []),
                    ...(w.owners ?? []),
                  ])
                );
                const ownerLabel = owners.join(", ") || w.squad || "";
                const fam = detectModelFamily(w.model || ownerLabel);

                return `<div class="ws-card">
                  <span class="ws-state-icon ${iconCls}">${iconChar}</span>
                  <div class="ws-main">
                    <div class="ws-top">
                      <span class="ws-title">${esc(w.title)}</span>
                      ${w.squad ? `<span class="prov-badge">${esc(w.squad)}</span>` : ""}
                      ${
                        w.model
                          ? `<span class="model-badge fam-${fam}">${esc(w.model)}</span>`
                          : ""
                      }
                      ${owners
                        .slice(0, 3)
                        .map((o) => {
                          const m = memberByName.get(o);
                          return renderBeeWorkerChipHtml(
                            o,
                            m?.role,
                            m?.status === "working" || iconCls === "running"
                          );
                        })
                        .join("")}
                      ${w.refs.map((r) => `<button type="button" class="seq-pill" data-jump-seq="${r}">#${r}</button>`).join("")}
                    </div>
                    ${w.summary ? `<p class="ws-summary">${esc(w.summary)}</p>` : ""}
                    ${
                      w.files.length > 0
                        ? `<div class="file-pills">
                            ${w.files
                              .map(
                                (fp) =>
                                  `<button type="button" class="file-pill" data-open-file="${esc(fp)}" title="Open ${esc(fp)} in side pane">${ICONS.file}<span>${esc(fp)}</span></button>`
                              )
                              .join("")}
                          </div>`
                        : ""
                    }
                  </div>
                </div>`;
              })
              .join("")}
          </div>
        </div>`
      : `<div class="card" style="color:var(--sw-fg-muted);font-size:var(--text-xs)">
          No worktree slices published to <code>view.json</code> yet. Follow peer communication in <b>Board</b> or inspect live bees in <b>Graph → Hive</b>.
        </div>`;

  // Live Browser Screenshot Timeline
  const shots = view?.screenshots ?? [];
  let reelHtml = "";
  if (shots.length > 0) {
    const idx = Math.max(0, Math.min(uiState.reelIndex, shots.length - 1));
    const cur = shots[idx];
    const cacheKey = cur.path || cur.url || cur.id;
    const imgSrc =
      cur.data_url ||
      (cacheKey ? uiState.mediaCache.get(cacheKey) : undefined) ||
      (cur.url && cur.url.startsWith("data:") ? cur.url : "");

    reelHtml = `<div class="card">
      <div class="sec-head">
        <span class="card-lbl">Live Browser QA Timeline</span>
        <span class="phase-step-badge">${idx + 1} / ${shots.length}</span>
      </div>
      <div class="reel-stage">
        ${cur.route ? `<span class="reel-tag">${esc(cur.route)}</span>` : ""}
        ${
          imgSrc
            ? `<img src="${esc(imgSrc)}" alt="${esc(cur.caption)}" data-lightbox-idx="${idx}" />`
            : `<div style="color:#9da5ab;font-size:12px;padding:16px;text-align:center" data-need-media="${esc(cur.path || "")}">
                Loading screenshot ${esc(cur.path || cur.caption)}…
              </div>`
        }
      </div>
      <div class="reel-caption">${esc(cur.caption)}</div>
      <div class="reel-meta">
        ${[cur.agent ? `@${cur.agent}` : "", fmtTime(cur.ts)].filter(Boolean).join(" · ")}
        ${cur.seq ? ` <button type="button" class="seq-pill" data-jump-seq="${cur.seq}">#${cur.seq}</button>` : ""}
      </div>
      ${
        shots.length > 1
          ? `<div class="reel-scrubber">
              <button type="button" class="icon-btn" data-reel-step="-1" title="Previous screenshot">${ICONS.prev}</button>
              <input type="range" min="0" max="${shots.length - 1}" value="${idx}" data-reel-slider="1" aria-label="Screenshot timeline" />
              <button type="button" class="icon-btn" data-reel-step="1" title="Next screenshot">${ICONS.next}</button>
            </div>`
          : ""
      }
    </div>`;
  }

  return `<div class="ov-stack">
    ${alertsHtml}
    <div class="card">
      <div class="phase-head">
        <div>
          <div class="card-lbl">Phase ${curIdx} of ${totalSegs}</div>
          <div class="phase-title">${esc(phase.label)}</div>
        </div>
        <span class="phase-step-badge">${esc(snap.mission_status.toUpperCase())}</span>
      </div>
      <div class="phase-segments" style="--seg-total:${totalSegs}">${segsHtml}</div>
      ${
        view?.summary || snap.beads?.objective
          ? `<p class="ov-summary">${esc(view?.summary || snap.beads?.objective)}</p>`
          : ""
      }
    </div>
    ${crewHtml}
    ${frozenHtml}
    ${workstreamsHtml}
    ${reelHtml}
  </div>`;
}
