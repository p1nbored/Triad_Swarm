import { detectModelFamily, ICONS } from "./icons.js";
import {
  beeTileStyle,
  isQueenMember,
  memberStatusToBeeState,
  renderBeeSpriteHtml,
} from "./pixel_bee.js";
import type { SwarmPollSnapshot, ConfiguredModelOption, MemberInfo, TranscriptEvent } from "./types.js";
import { effortLabel, modelDisplay, esc, fmtTime, renderSafeMarkdown } from "./utils.js";

export interface MembersUiState {
  transcriptMember: string | null;
  events: TranscriptEvent[];
  transcriptError: string;
  search: string;
  addOpen: boolean;
  retiredOpen: boolean;
  armedKill: string | null;
}

function modelLabel(model: ConfiguredModelOption) {
  const effort = model.reasoning_effort;
  const label = effort && !model.display_name.toLowerCase().includes(effort)
    ? `${model.display_name} (${effort})` : model.display_name;
  return esc(`${label} · ${model.runtime}`);
}

const efforts = ["low", "medium", "high", "xhigh", "max"];
function effortOptions(current?: string | null) {
  return efforts.map(value =>
    `<option value="${value}" ${current === value ? "selected" : ""}>${effortLabel(value)}</option>`).join("");
}

function drawer(m: MemberInfo, ui: MembersUiState) {
  const rows = ui.events.map((e, i) => {
    const label = `<span class="event-kind">${esc(e.kind)}</span> ${esc(e.title ?? "")} <time class="ts">${esc(fmtTime(e.ts))}</time>`;
    if (e.kind === "thinking" || e.kind === "prompt" || (e.kind === "tool_use" && e.text.length > 180))
      return `<details data-event-index="${i}"><summary>${label}</summary><pre>${esc(e.text)}</pre></details>`;
    const body = e.kind === "text" ? renderSafeMarkdown(e.text) : `<pre>${esc(e.text)}</pre>`;
    return `<article class="event-${esc(e.kind)}">${label}${body}</article>`;
  }).join("");
  return `<section class="card transcript" aria-label="Live transcript">
    <div class="sec-head"><strong>Live Transcript · @${esc(m.name)}</strong>
      <button class="ghost-btn" data-member-filter="${esc(m.name)}">Filter on Board</button>
      <button class="icon-btn" aria-label="Close transcript" data-transcript="${esc(m.name)}">×</button></div>
    <div class="transcript-log" id="transcript-log">${rows || esc(ui.transcriptError || "No transcript events yet.")}</div></section>`;
}

function renderMemberRow(
  m: MemberInfo,
  modelOptions: ConfiguredModelOption[],
  ui: MembersUiState, closed: boolean
): string {
  const fam = detectModelFamily(m.model || m.name, m.provider);
  const st = (m.status || "waiting").toLowerCase();
  const isRetired = Boolean(m.killed || st === "killed");
  const isWorking = !isRetired && st === "working";
  const isQueen = isQueenMember(m.name, m.role);

  const dotCls = isRetired
    ? "member-dot killed"
    : isWorking
      ? "member-dot working"
      : m.error || (m.unread_count ?? 0) > 0
        ? "member-dot paused"
        : "member-dot";

  const beeArt = memberStatusToBeeState(m.status, isRetired);
  const tileStyle = beeTileStyle(m.name, m.role);

  const actText = isRetired
    ? "Retired from swarm"
    : m.activity ||
      (isWorking
        ? "Executing tasks…"
        : st === "waiting"
          ? "Parked on board (0 tokens until @mentioned)"
          : st);

  const unread = m.unread_count ?? 0;
  const canKill = !closed && !isRetired && !isQueen && !!m.model_alias;
  const canSwitchModel = canKill && !m.active_pid && (st === "waiting" || st === "stopped") && modelOptions.length > 0;

  const custom = !modelOptions.some(opt => opt.board_model === m.model) && m.reasoning_effort;
  const extraTags: string[] = [];
  if (unread > 0 && !isRetired) {
    extraTags.push(`<span class="unread-pill">${unread} unread</span>`);
  }
  if (m.wake_mode && !isRetired) {
    extraTags.push(`<span class="prov-badge">wake: ${esc(m.wake_mode)}</span>`);
  }
  if (m.workspace_mode && m.workspace_mode !== "inherit") {
    extraTags.push(`<span class="prov-badge">ws: ${esc(m.workspace_mode)} ${esc(m.branch_name)}</span>`);
  }
  if (m.added_by) {
    extraTags.push(`<span class="prov-badge">by @${esc(m.added_by)}</span>`);
  }
  for (const ch of m.channels ?? []) {
    if (ch !== "main") {
      extraTags.push(`<span class="prov-badge">#${esc(ch)}</span>`);
    }
  }

  return `<div class="member-row ${isRetired ? "retired" : ""}" data-transcript="${esc(m.name)}" title="Open transcript for @${esc(m.name)}">
    <div class="member-tile bee" style="${esc(tileStyle)}">
      ${renderBeeSpriteHtml(m.name, m.role, beeArt, "sz-2x")}
      <span class="${dotCls}"></span>
    </div>
    <div style="min-width:0">
      <div class="member-head">
        <div class="member-name-wrap">
          <span class="member-name">@${esc(m.name)}</span>
          <span class="model-badge fam-${fam}">${esc(modelDisplay(m.model, modelOptions))}</span>
          ${m.provider ? `<span class="prov-badge">${esc(m.provider)}</span>` : ""}
          <span class="prov-badge" style="border-style:dashed">${esc(m.role)}</span>
          ${extraTags.join("")}
        </div>
        <span class="member-cursor">
          ${m.steps} steps · read #${m.last_read_seq} · ${esc(fmtTime(m.updated_at))}
        </span>
      </div>

      <div class="member-act ${isWorking ? "animate-shimmer-text" : ""}">
        ${esc(actText)}
      </div>

      ${
        !closed && !isRetired && (isQueen || m.model_alias)
          ? `<div class="member-actions">
              <button type="button" class="ghost-btn" data-transcript="${esc(m.name)}">Transcript</button>
              <button type="button" class="ghost-btn" data-msg-member="${esc(m.name)}" title="Compose @${esc(m.name)} message on Board">
                ${ICONS.chat}<span>@Message</span>
              </button>
              ${
                canSwitchModel
                  ? `<select class="select-pill" data-switch-model="${esc(m.name)}" aria-label="Switch model for @${esc(m.name)}" title="Switch worker model (keeps conversation)">
                      ${custom ? `<option value="" selected disabled>Model: ${esc(modelDisplay(m.model, modelOptions))}</option>` : ""}
                      ${modelOptions
                        .map((opt) => {
                          const selected = !custom && (opt.board_model === m.model || opt.alias === m.model_alias);
                          return `<option value="${esc(opt.alias)}" ${selected ? "selected" : ""}>Model: ${modelLabel(opt)}</option>`;
                        })
                        .join("")}
                    </select>
                    <select class="select-pill" data-switch-effort="${esc(m.name)}" aria-label="Thinking Effort for @${esc(m.name)}" title="Thinking Effort">
                      ${effortOptions(m.reasoning_effort)}
                    </select>`
                  : ""
              }
              ${
                canKill
                  ? `<button type="button" class="ghost-btn danger ${ui.armedKill === m.name ? "armed" : ""}" data-kill-member="${esc(m.name)}">
                      ${ui.armedKill === m.name ? "Confirm Kill?" : "Kill"}
                    </button>`
                  : ""
              }
            </div>`
          : ""
      }
    </div>
  </div>${ui.transcriptMember === m.name ? drawer(m, ui) : ""}`;
}

export function renderMembersHtml(snap: SwarmPollSnapshot, ui: MembersUiState): string {
  const roster = (snap.members_state?.members ?? []).filter((m) => m.name !== "user");
  const modelOptions = snap.configured_models;

  const q = ui.search.trim().replace(/^@/, "").toLowerCase();
  const filtered = roster.filter((m) => {
    if (!q) return true;
    return `${m.name} ${m.role} ${m.model} ${modelDisplay(m.model, modelOptions)} ${m.provider} ${m.activity} ${m.added_by || ""}`
      .toLowerCase()
      .includes(q);
  });

  const active = filtered.filter((m) => !m.killed && m.status !== "killed");
  const retired = filtered.filter((m) => m.killed || m.status === "killed");

  const coords = active.filter((m) => isQueenMember(m.name, m.role));
  const workers = active.filter((m) => !coords.includes(m));

  const forkableMembers = roster.filter(m => !m.killed && m.status !== "killed" && m.provider !== "system");
  const addDrawerHtml = ui.addOpen && snap.status !== "closed"
    ? `<form class="card add-worker-form" id="members-add-form" style="margin-bottom:14px">
        <div class="sec-head">
          <span class="card-lbl">Spawn Swarm Worker</span>
          <button type="button" class="icon-btn" id="members-close-add" title="Close">${ICONS.close}</button>
        </div>
        <div class="add-worker-grid">
          <label class="field-lbl">
            <span>Roster Name</span>
            <input id="add-worker-name" type="text" placeholder="e.g. api-worker" pattern="[a-z0-9][a-z0-9_\\-]{0,23}" required autocomplete="off" />
          </label>
          <label class="field-lbl">
            <span>Model (from models.json)</span>
            <select id="add-worker-model" class="select-pill" style="max-width:none;height:30px">
              ${
                modelOptions.length > 0
                  ? modelOptions
                      .map(
                        (opt) =>
                          `<option value="${esc(opt.alias)}" ${opt.alias === snap.default_model ? "selected" : ""}>${modelLabel(opt)}</option>`
                      )
                      .join("")
                  : `<option value="">Default configured worker model</option>`
              }
            </select>
          </label>
          <label class="field-lbl">
            <span>Thinking Effort</span>
            <select id="add-worker-effort" class="select-pill" style="max-width:none;height:30px">
              <option value="">Preset default</option>
              ${effortOptions()}
            </select>
          </label>
          <label class="field-lbl">
            <span>Workspace Mode</span>
            <select id="add-worker-ws" class="select-pill" style="max-width:none;height:30px">
              <option value="inherit">inherit (shared workspace)</option>
              <option value="share">share (isolated git worktree)</option>
              <option value="branch">branch (isolated git clone)</option>
            </select>
          </label>
          <label class="field-lbl">
            <span>Copies (n)</span>
            <select id="add-worker-n" class="select-pill" style="max-width:none;height:30px">
              ${[1, 2, 3, 4]
                .map((n) => `<option value="${n}">${n === 1 ? "1 (single worker)" : `${n} homogeneous copies`}</option>`)
                .join("")}
            </select>
          </label>
          <label class="field-lbl" style="grid-column:1 / -1">
            <span>Fork from (optional)</span>
            <select id="add-worker-fork" class="select-pill" style="max-width:none;height:30px">
              <option value="">Fresh worker context</option>
              ${forkableMembers
                .map((m) => `<option value="${esc(m.name)}">Fork ${m.name === "coordinator" ? "board context" : "memory"} from @${esc(m.name)} (${esc(modelDisplay(m.model, modelOptions))})</option>`)
                .join("")}
            </select>
          </label>
          <label class="field-lbl" style="grid-column:1 / -1">
            <span>Public Assignment Brief (posted to #main with @mention)</span>
            <textarea id="add-worker-brief" rows="3" placeholder="Describe what this worker owns, who to @mention when done, and what done looks like…" required></textarea>
          </label>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px">
          <button type="button" class="ghost-btn" id="members-cancel-add">Cancel</button>
          <button type="submit" class="pri-btn">Spawn &amp; @Mention</button>
        </div>
      </form>`
    : "";

  return `<div>
    <div class="searchbar" style="margin-bottom:12px">
      <label class="search">
        ${ICONS.search}
        <input id="members-search" type="search" placeholder="Filter roster by @member, model, role, or subscription runtime…" value="${esc(ui.search)}" autocomplete="off" />
      </label>
      <button type="button" class="pri-btn" id="members-toggle-add" ${snap.status === "closed" ? "disabled" : ""}>
        ${ICONS.plus}<span>Add Worker</span>
      </button>
    </div>

    ${addDrawerHtml}

    ${
      coords.length > 0
        ? `<div style="margin-bottom:14px">
            <div class="sec-head"><span class="sec-title">Coordinator</span></div>
            <div class="member-list">${coords
              .map((m) => renderMemberRow(m, modelOptions, ui, snap.status === "closed"))
              .join("")}</div>
          </div>`
        : ""
    }

    <div>
      <div class="sec-head">
        <span class="sec-title">Workers &amp; Helpers</span>
        <span class="count-badge">${workers.length}</span>
      </div>
      ${
        workers.length > 0
          ? `<div class="member-list">${workers
              .map((m) => renderMemberRow(m, modelOptions, ui, snap.status === "closed"))
              .join("")}</div>`
          : `<div class="card" style="font-size:var(--text-xs);color:var(--sw-fg-muted)">
              ${
                roster.length === 0
                  ? "No members registered yet."
                  : "No active workers match the filter. Use + Add Worker to spawn a new peer."
              }
            </div>`
      }
    </div>

    ${
      retired.length > 0
        ? `<div style="margin-top:14px;padding-top:10px;border-top:1px solid var(--sw-line)">
            <button type="button" class="ghost-btn subtle" id="members-toggle-retired">
              <span>Retired / Killed (${retired.length})</span>
            </button>
            ${
              ui.retiredOpen
                ? `<div class="member-list" style="margin-top:6px">${retired
                    .map((m) => renderMemberRow(m, modelOptions, ui, snap.status === "closed"))
                    .join("")}</div>`
                : ""
            }
          </div>`
        : ""
    }
  </div>`;
}
