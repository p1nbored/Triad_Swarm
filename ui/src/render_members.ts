import { detectModelFamily, ICONS } from "./icons.js";
import {
  beeTileStyle,
  isQueenMember,
  memberStatusToBeeState,
  renderBeeSpriteHtml,
} from "./pixel_bee.js";
import type { BoardPollSnapshot, ConfiguredModelOption, MemberInfo } from "./types.js";
import { esc, fmtTime } from "./utils.js";

export interface MembersUiState {
  search: string;
  addOpen: boolean;
  retiredOpen: boolean;
  armedKill: string | null;
}

function collectModelOptions(snap: BoardPollSnapshot): ConfiguredModelOption[] {
  if (snap.configured_models && snap.configured_models.length > 0) {
    return snap.configured_models;
  }
  const fallback = new Map<string, ConfiguredModelOption>();
  for (const m of snap.members_state?.members ?? []) {
    if (!m.model || m.model === "human" || m.provider === "antigravity-host") continue;
    if (!fallback.has(m.model)) {
      fallback.set(m.model, {
        alias: m.model,
        slug: m.model,
        runtime: m.provider || "cli",
        provider: m.provider || "subscription",
        display_name: m.model,
        board_model: m.model,
      });
    }
  }
  return Array.from(fallback.values());
}

function renderMemberRow(
  m: MemberInfo,
  modelOptions: ConfiguredModelOption[],
  armedKill: string | null
): string {
  const fam = detectModelFamily(m.model || m.name, m.provider);
  const st = (m.status || "waiting").toLowerCase();
  const isRetired = Boolean(m.killed || st === "killed");
  const isWorking = !isRetired && (st === "working" || st === "running" || st === "active");
  const isQueen = isQueenMember(m.name, m.role);

  const dotCls = isRetired
    ? "member-dot killed"
    : isWorking
      ? "member-dot working"
      : st === "paused" || (m.unread_count ?? 0) > 0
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
  const canSwitchModel =
    !isRetired &&
    !isWorking &&
    m.provider !== "antigravity-host" &&
    m.name !== "gemini-liaison" &&
    modelOptions.length > 0;
  const canKill = !isRetired && !isQueen && m.name !== "user" && m.name !== "monitor";

  const extraTags: string[] = [];
  if (unread > 0 && !isRetired) {
    extraTags.push(`<span class="unread-pill">${unread} unread</span>`);
  }
  if (m.wake_mode === "anything" && !isRetired) {
    extraTags.push(`<span class="prov-badge">wakes: any post</span>`);
  }
  if (m.workspace_mode && m.workspace_mode !== "inherit") {
    extraTags.push(`<span class="prov-badge">ws: ${esc(m.workspace_mode)}</span>`);
  }
  if (m.added_by) {
    extraTags.push(`<span class="prov-badge">by @${esc(m.added_by)}</span>`);
  }
  for (const ch of m.channels ?? []) {
    if (ch !== "main") {
      extraTags.push(`<span class="prov-badge">#${esc(ch)}</span>`);
    }
  }

  return `<div class="member-row ${isRetired ? "retired" : ""}" data-member-filter="${esc(m.name)}" title="Click to filter Board posts by @${esc(m.name)}">
    <div class="member-tile bee" style="${esc(tileStyle)}">
      ${renderBeeSpriteHtml(m.name, m.role, beeArt, "sz-2x")}
      <span class="${dotCls}"></span>
    </div>
    <div style="min-width:0">
      <div class="member-head">
        <div class="member-name-wrap">
          <span class="member-name">@${esc(m.name)}</span>
          <span class="model-badge fam-${fam}">${esc(m.model)}</span>
          ${m.provider ? `<span class="prov-badge">${esc(m.provider)}</span>` : ""}
          <span class="prov-badge" style="border-style:dashed">${esc(m.role)}</span>
          ${extraTags.join("")}
        </div>
        <span class="member-cursor">
          ${m.steps ? `${m.steps} steps · ` : ""}read #${m.last_read_seq} · ${esc(fmtTime(m.updated_at))}
        </span>
      </div>

      <div class="member-act ${isWorking ? "animate-shimmer-text" : ""}">
        ${esc(actText)}
      </div>

      ${
        !isRetired && m.name !== "monitor" && m.name !== "user"
          ? `<div class="member-actions">
              <button type="button" class="ghost-btn" data-msg-member="${esc(m.name)}" title="Compose @${esc(m.name)} message on Board">
                ${ICONS.chat}<span>@Message</span>
              </button>
              ${
                canSwitchModel
                  ? `<select class="select-pill" data-switch-model="${esc(m.name)}" aria-label="Switch model for @${esc(m.name)}" title="Switch worker model (keeps conversation)">
                      ${modelOptions
                        .map((opt) => {
                          const selected =
                            opt.slug === m.model ||
                            opt.board_model === m.model ||
                            opt.alias === m.model;
                          return `<option value="${esc(opt.alias)}" ${selected ? "selected" : ""}>Model: ${esc(opt.display_name || opt.slug)}</option>`;
                        })
                        .join("")}
                    </select>`
                  : ""
              }
              ${
                canKill
                  ? `<button type="button" class="ghost-btn danger ${armedKill === m.name ? "armed" : ""}" data-kill-member="${esc(m.name)}">
                      ${armedKill === m.name ? "Confirm Kill?" : "Kill"}
                    </button>`
                  : ""
              }
            </div>`
          : ""
      }
    </div>
  </div>`;
}

export function renderMembersHtml(snap: BoardPollSnapshot, ui: MembersUiState): string {
  const roster = (snap.members_state?.members ?? []).filter((m) => m.name !== "user");
  const modelOptions = collectModelOptions(snap);

  const q = ui.search.trim().toLowerCase();
  const filtered = roster.filter((m) => {
    if (!q) return true;
    return `${m.name} ${m.role} ${m.model} ${m.provider} ${m.activity} ${m.added_by || ""}`
      .toLowerCase()
      .includes(q);
  });

  const active = filtered.filter((m) => !m.killed && m.status !== "killed");
  const retired = filtered.filter((m) => m.killed || m.status === "killed");

  const coords = active.filter((m) => isQueenMember(m.name, m.role));
  const workers = active.filter((m) => !coords.includes(m));

  const forkableMembers = roster.filter(
    (m) => !m.killed && m.status !== "killed" && m.provider !== "antigravity-host"
  );

  const addDrawerHtml = ui.addOpen
    ? `<form class="card add-worker-form" id="members-add-form" style="margin-bottom:14px">
        <div class="sec-head">
          <span class="card-lbl">Spawn Swarm Worker</span>
          <button type="button" class="icon-btn" id="members-close-add" title="Close">${ICONS.close}</button>
        </div>
        <div class="add-worker-grid">
          <label class="field-lbl">
            <span>Roster Name</span>
            <input id="add-worker-name" type="text" placeholder="e.g. api-worker" pattern="[a-z0-9][a-z0-9_-]{0,20}" required autocomplete="off" />
          </label>
          <label class="field-lbl">
            <span>Model (from models.json)</span>
            <select id="add-worker-model" class="select-pill" style="max-width:none;height:30px">
              ${
                modelOptions.length > 0
                  ? modelOptions
                      .map(
                        (opt) =>
                          `<option value="${esc(opt.alias)}">${esc(opt.display_name || opt.slug)} (${esc(opt.runtime)})</option>`
                      )
                      .join("")
                  : `<option value="">Default configured worker model</option>`
              }
            </select>
          </label>
          <label class="field-lbl">
            <span>Workspace Mode</span>
            <select id="add-worker-ws" class="select-pill" style="max-width:none;height:30px">
              <option value="share">share (isolated git worktree)</option>
              <option value="inherit">inherit (shared workspace)</option>
              <option value="branch">branch (isolated branch clone)</option>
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
            <span>Context Lineage (optional fork)</span>
            <select id="add-worker-fork" class="select-pill" style="max-width:none;height:30px">
              <option value="">Fresh worker context</option>
              ${forkableMembers
                .map((m) => `<option value="${esc(m.name)}">Fork memory from @${esc(m.name)} (${esc(m.model)})</option>`)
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
      <button type="button" class="pri-btn" id="members-toggle-add">
        ${ICONS.plus}<span>Add Worker</span>
      </button>
    </div>

    ${addDrawerHtml}

    ${
      coords.length > 0
        ? `<div style="margin-bottom:14px">
            <div class="sec-head"><span class="sec-title">Command &amp; Liaison</span></div>
            <div class="member-list">${coords
              .map((m) => renderMemberRow(m, modelOptions, ui.armedKill))
              .join("")}</div>
          </div>`
        : ""
    }

    <div>
      <div class="sec-head">
        <span class="sec-title">Squad Workers, Helpers &amp; Reviewers</span>
        <span class="phase-step-badge">${workers.length}</span>
      </div>
      ${
        workers.length > 0
          ? `<div class="member-list">${workers
              .map((m) => renderMemberRow(m, modelOptions, ui.armedKill))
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
                    .map((m) => renderMemberRow(m, modelOptions, ui.armedKill))
                    .join("")}</div>`
                : ""
            }
          </div>`
        : ""
    }
  </div>`;
}
