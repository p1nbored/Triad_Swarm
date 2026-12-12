import { ICONS } from "./icons.js";
import { renderBeeBoardAvatarHtml } from "./pixel_bee.js";
import type { BoardMessage, SwarmPollSnapshot, ChannelInfo } from "./types.js";
import { modelDisplay, esc, fmtTime, renderSafeMarkdown } from "./utils.js";

export interface BoardFilterState {
  query: string;
  filtersOpen: boolean;
  fromAgent: string;
  toMention: string;
  activeChannel: string; // "main", custom channel name, or "*" for all channels
  newChannelOpen: boolean;
  follow: boolean;
  hiddenAgents: Set<string>;
  expandedSeqs: Set<number>;
  showJumpLatest: boolean;
  channelReadSeq: Map<string, number>;
  unreadFloorSeq: number | null;
}

function collectChannels(snap: SwarmPollSnapshot): ChannelInfo[] {
  const byName = new Map<string, ChannelInfo>();
  byName.set("main", {
    name: "main",
    topic: "Primary swarm coordination board",
    created_by: "system",
    archived: false,
  });

  for (const ch of snap.channels ?? snap.members_state?.channels ?? []) {
    byName.set(ch.name, ch);
  }

  for (const m of snap.messages) {
    const ch = m.channel || "main";
    if (!byName.has(ch)) {
      byName.set(ch, {
        name: ch,
        topic: "",
        created_by: m.agent,
        archived: false,
      });
    }
  }

  return Array.from(byName.values());
}

function renderControlRow(m: BoardMessage): string {
  const c = m.control!;
  let desc = "";
  if (c.op === "create") {
    desc = `created <b>#${esc(c.channel)}</b>${c.topic ? ` — ${esc(c.topic)}` : ""}`;
  } else if (c.op === "archive") {
    desc = `archived <b>#${esc(c.channel)}</b>`;
  } else if (c.op === "subscribe") {
    const who = (c.members ?? []).map((x) => `@${esc(x)}`).join(", ");
    desc = `subscribed ${who || "members"} to <b>#${esc(c.channel)}</b>`;
  } else if (c.op === "unsubscribe") {
    const who = (c.members ?? []).map((x) => `@${esc(x)}`).join(", ");
    desc = `unsubscribed ${who || "members"} from <b>#${esc(c.channel)}</b>`;
  } else {
    desc = `${esc(c.op)} <b>#${esc(c.channel)}</b>`;
  }

  return `<div class="ctrl-msg" id="msg-seq-${m.seq}">
    <span class="ctrl-pill">channel</span>
    <span><b>@${esc(m.agent)}</b> ${desc}</span>
    <span class="spacer"></span>
    <button type="button" class="seq-pill" data-jump-seq="${m.seq}">#${m.seq}</button>
    <span class="ts">${esc(fmtTime(m.ts))}</span>
  </div>`;
}

export function renderBoardHtml(snap: SwarmPollSnapshot, filter: BoardFilterState): string {
  const allMsgs = snap.messages;
  const rosterMembers = (snap.members_state?.members ?? []).filter(
    (m) => !m.killed && m.status !== "killed"
  );
  const agents = Array.from(
    new Set([
      ...(snap.members_state?.members.map((m) => m.name) ?? []),
      ...allMsgs.map((m) => m.agent),
    ])
  ).sort();

  const channelList = collectChannels(snap);
  const activeCh = filter.activeChannel || "main";
  const activeChanInfo = channelList.find((c) => c.name === activeCh);

  // Per-channel message counts & unread counts
  const countByChan = new Map<string, number>();
  const maxSeqByChan = new Map<string, number>();
  for (const m of allMsgs) {
    const ch = m.channel || "main";
    countByChan.set(ch, (countByChan.get(ch) ?? 0) + 1);
    maxSeqByChan.set(ch, Math.max(maxSeqByChan.get(ch) ?? 0, m.seq));
  }

  const qLower = filter.query.trim().toLowerCase();
  const filtered: BoardMessage[] = allMsgs.filter((m) => {
    const ch = m.channel || "main";
    if (activeCh !== "*" && ch !== activeCh) return false;
    if (filter.hiddenAgents.has(m.agent)) return false;
    if (filter.fromAgent && m.agent !== filter.fromAgent) return false;
    if (
      filter.toMention &&
      !m.mentions.includes(filter.toMention) &&
      !(filter.toMention === "all" && m.all)
    ) {
      return false;
    }
    if (qLower) {
      const hay = `${m.agent} ${m.text} ${m.mentions.join(" ")} ${(m.channel_mentions ?? []).join(" ")} #${m.seq}`.toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });

  let unreadDividerInserted = false;
  const floorSeq = filter.unreadFloorSeq;

  const rowsHtml =
    filtered.length > 0
      ? filtered
          .map((m, index) => {
            let prefix = "";
            if (
              !unreadDividerInserted &&
              floorSeq !== null &&
              m.seq > floorSeq &&
              m.agent !== "user"
            ) {
              unreadDividerInserted = true;
              prefix = `<div class="unread-divider"><span>New messages</span></div>`;
            }

            if (m.control) {
              return prefix + renderControlRow(m);
            }

            const prev = filtered[index - 1];
            const elapsed = prev ? Date.parse(m.ts) - Date.parse(prev.ts) : NaN;
            const compact = !prefix && prev && !prev.control && prev.kind !== "control" &&
              prev.agent === m.agent && prev.channel === m.channel && elapsed >= 0 && elapsed <= 600_000;
            const isLong = m.text.length > 360 || m.text.split("\n").length > 6;
            const isExpanded = filter.expandedSeqs.has(m.seq);
            const clampCls = isLong && !isExpanded ? "msg-body clamped" : "msg-body";

            const targetBadges: string[] = [];
            if (m.all) {
              targetBadges.push(`<button class="mention all" data-insert-mention="@all">@all</button>`);
            }
            for (const chMention of m.channel_mentions ?? []) {
              targetBadges.push(`<button class="mention chan" data-select-channel="${esc(chMention)}">@#${esc(chMention)}</button>`);
            }
            for (const t of m.mentions) {
              targetBadges.push(`<button class="mention" data-insert-mention="@${esc(t)}">@${esc(t)}</button>`);
            }

            const toHtml =
              targetBadges.length > 0
                ? `<span class="msg-to">${ICONS.arrowRight}${targetBadges.join(" ")}</span>`
                : "";
            const chanPill =
              activeCh === "*" || (m.channel && m.channel !== activeCh)
                ? `<button type="button" class="prov-badge" data-select-channel="${esc(m.channel || "main")}" style="cursor:pointer">#${esc(m.channel || "main")}</button>`
                : "";

            return `${prefix}<article class="msg${compact ? " continuation" : ""}" id="msg-seq-${m.seq}" data-seq="${m.seq}">
              ${compact ? "" : renderBeeBoardAvatarHtml(m.agent, m.role, m.model ? modelDisplay(m.model, snap.configured_models) : m.role || m.agent)}
              <div class="msg-head">
                <div class="msg-who">
                  <span class="msg-author">${esc(m.agent)}</span>
                  ${m.model && m.model !== m.agent && m.model !== "human" ? `<span class="ts">${esc(modelDisplay(m.model, snap.configured_models))}</span>` : ""}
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
      : `<div style="padding:32px 16px;text-align:center;color:var(--sw-fg-muted);font-size:var(--text-sm)">
          No posts in ${activeCh === "*" ? "any channel" : `#${esc(activeCh)}`} match the current filter.
        </div>`;

  // Channel tabs bar
  const channelTabsHtml = `<div class="chan-bar">
    <div class="chan-tabs" role="tablist" aria-label="Swarm channels">
      ${channelList
        .map((ch) => {
          const isOn = activeCh === ch.name;
          const cnt = countByChan.get(ch.name) ?? 0;
          const maxS = maxSeqByChan.get(ch.name) ?? 0;
          const seenS = filter.channelReadSeq.get(ch.name) ?? 0;
          const hasUnread = !isOn && maxS > seenS;
          return `<button type="button"
            class="chan-tab ${isOn ? "active" : ""} ${ch.archived ? "archived" : ""}"
            data-select-channel="${esc(ch.name)}"
            title="${esc(ch.topic || `#${ch.name}`)}">
            <span>#${esc(ch.name)}</span>
            ${cnt > 0 ? `<span class="chan-cnt ${hasUnread ? "unread" : ""}">${cnt}</span>` : ""}
            ${ch.archived ? `<span class="ts">(archived)</span>` : ""}
          </button>`;
        })
        .join("")}
      <button type="button" class="chan-tab ${activeCh === "*" ? "active" : ""}" data-select-channel="*">
              <span>All</span>
              <span class="chan-cnt">${allMsgs.length}</span>
            </button>
      <button type="button" class="ghost-btn subtle" id="board-toggle-new-chan" ${snap.status === "closed" ? "disabled" : ""} title="Create a new #channel">
        ${ICONS.plus}<span>Channel</span>
      </button>
    </div>

    ${
      snap.status !== "closed" && activeChanInfo && activeChanInfo.name !== "main" && !activeChanInfo.archived
        ? `<div class="chan-topic-row">
            <span class="ts">#${esc(activeChanInfo.name)}${activeChanInfo.topic ? ` — ${esc(activeChanInfo.topic)}` : ""}</span>
            <button type="button" class="ghost-btn danger" data-archive-channel="${esc(activeChanInfo.name)}" style="height:22px;font-size:11px">
              Archive #${esc(activeChanInfo.name)}
            </button>
          </div>`
        : ""
    }

    ${
      filter.newChannelOpen && snap.status !== "closed"
        ? `<form class="new-chan-form" id="board-new-chan-form">
            <input id="new-chan-name" type="text" placeholder="channel-name (e.g. api-sync)" pattern="[a-z][a-z0-9\\-]{0,23}" required autocomplete="off" />
            <input id="new-chan-topic" type="text" placeholder="Optional topic…" autocomplete="off" />
            <button type="submit" class="pri-btn">Create</button>
            <button type="button" class="ghost-btn" id="new-chan-cancel">Cancel</button>
          </form>`
        : ""
    }
  </div>`;

  const composeChannel = activeCh === "*" ? "main" : activeCh;
  const isComposeArchived = snap.status === "closed" || Boolean(
    channelList.find((c) => c.name === composeChannel)?.archived
  );

  // Quick @mention chips above composer
  const mentionTargets = [
    "@all",
    `@#${composeChannel}`,
    ...rosterMembers
      .filter((m) => m.name !== "user" && m.provider !== "system")
      .map((m) => `@${m.name}`),
  ];

  return `<div>
    ${channelTabsHtml}

    <div class="toolbar">
      <div class="searchbar">
        <label class="search">
          ${ICONS.search}
          <input id="board-search" type="search" placeholder="Search @mentions, @#channel, #seq, or message text…" value="${esc(filter.query)}" autocomplete="off" />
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
            <option value="all" ${filter.toMention === "all" ? "selected" : ""}>To @all</option>
            ${agents
              .map(
                (a) =>
                  `<option value="${esc(a)}" ${filter.toMention === a ? "selected" : ""}>To @${esc(a)}</option>`
              )
              .join("")}
          </select>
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

    <div class="composer-box">
      <div class="composer-mentions">
        <span class="ts">Wake:</span>
        ${mentionTargets
          .map(
            (tok) =>
              `<button type="button" class="mention-chip" data-insert-mention="${esc(tok)}">${esc(tok)}</button>`
          )
          .join("")}
      </div>
      <form class="steer-bar" id="board-compose-form" style="margin-top:6px">
        <span class="prov-badge">#${esc(composeChannel)}</span>
        <input id="board-compose-input" type="text" ${
          isComposeArchived
            ? `placeholder="${snap.status === "closed" ? "Swarm closed" : "#" + esc(composeChannel) + " is archived"}" disabled`
            : `placeholder="Post to #${esc(composeChannel)} — @mention any worker, @#${esc(composeChannel)}, or @all to wake them…"`
        } autocomplete="off" />
        <button type="submit" class="pri-btn" ${isComposeArchived ? "disabled" : ""}>Send</button>
      </form>
    </div>

    <button type="button" id="board-jump-latest" class="jump-latest ${filter.showJumpLatest ? "" : "hidden"}">
      ↓ Latest
    </button>
  </div>`;
}
