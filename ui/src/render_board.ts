import { detectModelFamily, familyGlyphSvg, ICONS } from "./icons.js";
import type { BoardMessage, BoardPollSnapshot } from "./types.js";
import { esc, fmtTime, renderSafeMarkdown } from "./utils.js";

export interface BoardFilterState {
  query: string;
  filtersOpen: boolean;
  fromAgent: string;
  toMention: string;
  channel: string;
  follow: boolean;
  hiddenAgents: Set<string>;
  expandedSeqs: Set<number>;
  showJumpLatest: boolean;
}

export function renderBoardHtml(snap: BoardPollSnapshot, filter: BoardFilterState): string {
  const allMsgs = snap.messages;
  const agents = Array.from(
    new Set([
      ...(snap.members_state?.members.map((m) => m.name) ?? []),
      ...allMsgs.map((m) => m.agent),
    ])
  ).sort();
  const channels = Array.from(new Set(allMsgs.map((m) => m.channel || "main")));

  const qLower = filter.query.trim().toLowerCase();
  const filtered: BoardMessage[] = allMsgs.filter((m) => {
    if (filter.hiddenAgents.has(m.agent)) return false;
    if (filter.fromAgent && m.agent !== filter.fromAgent) return false;
    if (filter.toMention && !m.mentions.includes(filter.toMention)) return false;
    if (filter.channel && (m.channel || "main") !== filter.channel) return false;
    if (qLower) {
      const hay = `${m.agent} ${m.text} ${m.mentions.join(" ")} #${m.seq}`.toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });

  const rowsHtml =
    filtered.length > 0
      ? filtered
          .map((m) => {
            const fam = detectModelFamily(m.model || m.agent);
            const isLong = m.text.length > 360 || m.text.split("\n").length > 6;
            const isExpanded = filter.expandedSeqs.has(m.seq);
            const clampCls = isLong && !isExpanded ? "msg-body clamped" : "msg-body";

            const toHtml =
              m.mentions.length > 0
                ? `<span class="msg-to">${ICONS.arrowRight}${m.mentions
                    .map((t) => `<span>@${esc(t)}</span>`)
                    .join(" ")}</span>`
                : "";
            const chanPill =
              m.channel && m.channel !== "main"
                ? `<span class="prov-badge">#${esc(m.channel)}</span>`
                : "";

            return `<article class="msg" id="msg-seq-${m.seq}" data-seq="${m.seq}">
              <div class="msg-av fam-${fam}" title="${esc(m.model || m.role || m.agent)}">
                ${familyGlyphSvg(fam)}
              </div>
              <div class="msg-head">
                <div class="msg-who">
                  <span class="msg-author">${esc(m.agent)}</span>
                  ${toHtml}
                  ${chanPill}
                </div>
                <div class="msg-meta">
                  <button type="button" class="seq-pill" data-jump-seq="${m.seq}" title="Post #${m.seq}">#${m.seq}</button>
                  <span class="ts" title="${esc(m.ts)}">${esc(fmtTime(m.ts))}</span>
                </div>
              </div>
              <div class="${clampCls}">${renderSafeMarkdown(m.text)}</div>
              ${
                isLong
                  ? `<button type="button" class="msg-more" data-toggle-expand="${m.seq}">${
                      isExpanded ? "Show less" : "Show more"
                    }</button>`
                  : ""
              }
            </article>`;
          })
          .join("")
      : `<div style="padding:36px 16px;text-align:center;color:var(--sw-fg-muted);font-size:var(--text-sm)">
          No board posts match the active filters.
        </div>`;

  return `<div>
    <div class="toolbar">
      <div class="searchbar">
        <label class="search">
          ${ICONS.search}
          <input id="board-search" type="search" placeholder="Search @mentions, #seq, or message text…" value="${esc(filter.query)}" autocomplete="off" />
        </label>
        <button type="button" class="icon-btn" id="board-filter-toggle" aria-expanded="${filter.filtersOpen}" title="Toggle filters">
          ${ICONS.filter}
        </button>
      </div>
      <div class="${filter.filtersOpen ? "" : "hidden"}" id="board-filters">
        <div class="filter-row">
          <select id="filter-from" class="select-pill" aria-label="Filter by author">
            <option value="">From anyone</option>
            ${agents
              .map(
                (a) =>
                  `<option value="${esc(a)}" ${filter.fromAgent === a ? "selected" : ""}>From @${esc(a)}</option>`
              )
              .join("")}
          </select>
          <select id="filter-to" class="select-pill" aria-label="Filter by mention">
            <option value="">To anyone</option>
            ${agents
              .map(
                (a) =>
                  `<option value="${esc(a)}" ${filter.toMention === a ? "selected" : ""}>To @${esc(a)}</option>`
              )
              .join("")}
          </select>
          ${
            channels.length > 1
              ? `<select id="filter-channel" class="select-pill" aria-label="Filter by channel">
                  <option value="">All channels</option>
                  ${channels
                    .map(
                      (c) =>
                        `<option value="${esc(c)}" ${filter.channel === c ? "selected" : ""}>#${esc(c)}</option>`
                    )
                    .join("")}
                </select>`
              : ""
          }
          <span class="spacer"></span>
          <label class="switch" title="Auto-scroll to newest posts">
            <input type="checkbox" id="board-follow" ${filter.follow ? "checked" : ""} />
            <span class="switch-track"></span>
            <span>Follow</span>
          </label>
        </div>
        <div class="chip-strip" style="margin-top:6px">
          ${agents
            .map(
              (a) =>
                `<button type="button" class="chip ${filter.hiddenAgents.has(a) ? "dim" : ""}" data-toggle-agent="${esc(a)}">@${esc(a)}</button>`
            )
            .join("")}
        </div>
      </div>
    </div>

    <div class="feed" id="board-feed">${rowsHtml}</div>

    <form class="steer-bar" id="board-steer-form">
      <input id="board-steer-input" type="text" placeholder="Post a steering note or @mention to the board…" autocomplete="off" />
      <button type="submit" class="pri-btn">Inject</button>
    </form>

    <button type="button" id="board-jump-latest" class="jump-latest ${filter.showJumpLatest ? "" : "hidden"}">
      ↓ Latest
    </button>
  </div>`;
}
