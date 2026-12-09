import { detectModelFamily, familyGlyphSvg, ICONS } from "./icons.js";
import type { BoardPollSnapshot, MemberInfo } from "./types.js";
import { esc, fmtTime } from "./utils.js";

function formatProviderLabel(provider: string): string {
  const p = provider.toLowerCase();
  if (p.includes("claude")) return "Claude 20x · OAuth";
  if (p.includes("codex") || p.includes("gpt")) return "Codex 5x · OAuth";
  if (p.includes("gemini")) return "Gemini 5x · Host";
  return provider;
}

function renderMemberRow(m: MemberInfo): string {
  const fam = detectModelFamily(m.model || m.name);
  const st = (m.status || "waiting").toLowerCase();
  const isWorking = st === "working" || st === "running" || st === "active";
  const dotCls = isWorking
    ? "member-dot working"
    : st === "paused"
      ? "member-dot paused"
      : st === "killed"
        ? "member-dot killed"
        : "member-dot";

  const actText =
    m.activity ||
    (isWorking
      ? "Executing slice tasks…"
      : st === "waiting"
        ? "Standing by on board"
        : st);

  return `<div class="member-row" data-member-filter="${esc(m.name)}" title="Click to filter Board posts by @${esc(m.name)}">
    <div class="member-tile fam-${fam}">
      ${familyGlyphSvg(fam)}
      <span class="${dotCls}"></span>
    </div>
    <div style="min-width:0">
      <div class="member-head">
        <div class="member-name-wrap">
          <span class="member-name">@${esc(m.name)}</span>
          <span class="model-badge fam-${fam}">${esc(m.model)}</span>
          <span class="prov-badge">${esc(formatProviderLabel(m.provider))}</span>
          <span class="prov-badge" style="border-style:dashed">${esc(m.role)}</span>
        </div>
        <span class="member-cursor">
          ${m.steps ? `${m.steps} steps · ` : ""}read #${m.last_read_seq} · ${esc(fmtTime(m.updated_at))}
        </span>
      </div>
      <div class="member-act ${isWorking ? "animate-shimmer-text" : ""}">
        ${esc(actText)}
      </div>
    </div>
  </div>`;
}

export function renderMembersHtml(snap: BoardPollSnapshot, searchQuery: string): string {
  const roster = snap.members_state?.members ?? [];
  const q = searchQuery.trim().toLowerCase();
  const filtered = roster.filter((m) => {
    if (!q) return true;
    return `${m.name} ${m.role} ${m.model} ${m.provider} ${m.activity}`.toLowerCase().includes(q);
  });

  const coords = filtered.filter(
    (m) => m.role === "coordinator" || m.role === "liaison" || m.name.includes("master") || m.name.includes("liaison")
  );
  const workers = filtered.filter((m) => !coords.includes(m));

  return `<div>
    <div class="searchbar" style="margin-bottom:12px">
      <label class="search">
        ${ICONS.search}
        <input id="members-search" type="search" placeholder="Filter roster by member, model, or subscription channel…" value="${esc(searchQuery)}" autocomplete="off" />
      </label>
    </div>

    ${
      coords.length > 0
        ? `<div style="margin-bottom:14px">
            <div class="sec-head"><span class="sec-title">Command &amp; Liaison</span></div>
            <div class="member-list">${coords.map(renderMemberRow).join("")}</div>
          </div>`
        : ""
    }

    <div>
      <div class="sec-head">
        <span class="sec-title">Squad Workers &amp; Blind Reviewers</span>
        <span class="phase-step-badge">${workers.length}</span>
      </div>
      ${
        workers.length > 0
          ? `<div class="member-list">${workers.map(renderMemberRow).join("")}</div>`
          : `<div class="card" style="font-size:var(--text-xs);color:var(--sw-fg-muted)">
              ${roster.length === 0 ? "No members registered in members.json yet." : "No squad workers match the filter."}
            </div>`
      }
    </div>
  </div>`;
}
