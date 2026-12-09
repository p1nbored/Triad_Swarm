import { ICONS } from "./icons.js";
import type { BoardPollSnapshot, ProposalCard, ReviewFinding } from "./types.js";
import { esc } from "./utils.js";

function renderProposalColumn(
  label: string,
  famCls: string,
  prop: ProposalCard | null | undefined
): string {
  if (!prop) {
    return `<div class="prop-card" style="opacity:0.65">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
        <span class="model-badge ${famCls}">${esc(label)}</span>
        <span class="ts">Not invoked / Tier M-S</span>
      </div>
      <p style="margin:4px 0 0;font-size:var(--text-xs);color:var(--sw-fg-muted)">
        Tri-model parallel RFC runs on <code>Tier L</code> and <code>Tier XL</code> architecture missions.
      </p>
    </div>`;
  }

  return `<div class="prop-card ${prop.is_base_winner ? "winner" : ""}">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap">
      <span class="model-badge ${famCls}">${esc(prop.author)} · ${esc(prop.model)}</span>
      ${prop.is_base_winner ? `<span class="winner-tag">Base Winner</span>` : ""}
    </div>
    <p style="margin:4px 0;font-size:var(--text-xs);color:var(--sw-fg)">${esc(prop.summary)}</p>
    ${
      prop.key_decisions && prop.key_decisions.length > 0
        ? `<ul class="prop-list">
            ${prop.key_decisions.map((d) => `<li>${esc(d)}</li>`).join("")}
          </ul>`
        : ""
    }
    ${
      prop.touched_files && prop.touched_files.length > 0
        ? `<div class="file-pills">
            ${prop.touched_files
              .slice(0, 6)
              .map(
                (fp) =>
                  `<button type="button" class="file-pill" data-open-file="${esc(fp)}">${ICONS.file}<span>${esc(fp)}</span></button>`
              )
              .join("")}
          </div>`
        : ""
    }
  </div>`;
}

function renderFindingCard(f: ReviewFinding): string {
  const sev = f.severity.toUpperCase();
  const isBlocking = sev.startsWith("P0") || sev.startsWith("P1");
  const sevShort = sev.slice(0, 2);

  return `<div class="finding-card ${isBlocking ? "blocking" : ""}">
    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
      <span class="sev-pill ${esc(sevShort)}">${esc(f.severity)}</span>
      <strong style="font-size:var(--text-xs)">${esc(f.title)}</strong>
      ${f.locked_r1 ? `<span class="prov-badge" title="Locked in Round 1 scope">🔒 R1-Locked</span>` : ""}
      ${f.status ? `<span class="prov-badge">${esc(f.status)}</span>` : ""}
      <span class="spacer"></span>
      ${
        f.file
          ? `<button type="button" class="file-pill" data-open-file="${esc(f.file)}">${ICONS.file}<span>${esc(f.file)}${f.line ? `:${f.line}` : ""}</span></button>`
          : ""
      }
    </div>
    ${
      f.repro_scenario
        ? `<div style="margin-top:5px;font-size:var(--text-2xs);color:var(--sw-fg-2)">
            <b>Repro Trigger:</b> <code>${esc(f.repro_scenario)}</code>
          </div>`
        : ""
    }
    ${
      f.suggestion
        ? `<div style="margin-top:3px;font-size:var(--text-2xs);color:var(--sw-fg-muted)">
            <b>Fix:</b> ${esc(f.suggestion)}
          </div>`
        : ""
    }
  </div>`;
}

export function renderArenaHtml(
  snap: BoardPollSnapshot,
  opts: { showAdvisoryNotes: boolean; canAttachContext: boolean }
): string {
  const proposals = snap.view?.proposals;
  const reviews = snap.view?.reviews;
  const ratchet = snap.view?.ratchet;

  // 1. Tri-Model RFC Arena
  const arenaHtml = `<div>
    <div class="sec-head">
      <span class="sec-title">Tri-Model Parallel RFC Arena</span>
      <span class="phase-step-badge">Tier ${esc(snap.view?.tier || snap.members_state?.tier || "M")}</span>
    </div>
    <div class="arena-grid">
      ${renderProposalColumn("Proposal A", "fam-gemini", proposals?.gemini)}
      ${renderProposalColumn("Proposal B", "fam-claude", proposals?.claude)}
      ${renderProposalColumn("Proposal C", "fam-codex", proposals?.gpt)}
    </div>
    ${
      proposals?.stress_test
        ? `<div class="card" style="margin-top:8px">
            <div class="sec-head">
              <span class="card-lbl">Anti-Overengineering Stress Test${proposals.stress_test.reviewer ? ` · ${esc(proposals.stress_test.reviewer)}` : ""}</span>
              ${
                proposals.stress_test.recommended_base
                  ? `<span class="model-badge fam-codex">Recommended: ${esc(proposals.stress_test.recommended_base)}</span>`
                  : ""
              }
            </div>
            <ul class="prop-list">
              ${proposals.stress_test.critiques.map((c) => `<li>${esc(c)}</li>`).join("")}
            </ul>
          </div>`
        : ""
    }
    ${
      proposals?.synthesis
        ? `<div class="card" style="margin-top:8px">
            <div class="sec-head">
              <span class="card-lbl">Master Plan Synthesis${proposals.synthesis.synthesizer ? ` · ${esc(proposals.synthesis.synthesizer)}` : ""}</span>
              <span class="winner-tag">Base: ${esc(proposals.synthesis.base_winner)}</span>
            </div>
            <p style="margin:4px 0;font-size:var(--text-xs)">${esc(proposals.synthesis.summary)}</p>
            ${
              proposals.synthesis.adopted_from_others && proposals.synthesis.adopted_from_others.length > 0
                ? `<ul class="prop-list">
                    ${proposals.synthesis.adopted_from_others
                      .map((a) => `<li><b>From ${esc(a.source)}:</b> ${esc(a.idea)}</li>`)
                      .join("")}
                  </ul>`
                : ""
            }
          </div>`
        : ""
    }
  </div>`;

  // 2. 4-Layer Blind Review Convergence
  const allFindings = [...(reviews?.locked_r1_issues ?? []), ...(reviews?.findings ?? [])];
  const seenIds = new Set<string>();
  const dedupFindings = allFindings.filter((f) => {
    const key = `${f.id}:${f.title}`;
    if (seenIds.has(key)) return false;
    seenIds.add(key);
    return true;
  });

  const blockingFindings = dedupFindings.filter(
    (f) => f.severity.toUpperCase().startsWith("P0") || f.severity.toUpperCase().startsWith("P1")
  );
  const advisoryFindings = dedupFindings.filter((f) => !blockingFindings.includes(f));

  const reviewHtml = `<div style="margin-top:16px">
    <div class="sec-head">
      <span class="sec-title">4-Layer Blind Review Convergence</span>
      <span class="phase-step-badge">Round ${reviews?.round ?? snap.beads?.review_round ?? 0} / ${reviews?.max_rounds ?? 2}</span>
    </div>
    <div class="card">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
        <div style="font-size:var(--text-sm);font-weight:600">
          Verdict: <code>${esc(reviews?.status ?? "AWAITING_DIFF_BUNDLE")}</code>
        </div>
        <span class="ts">${blockingFindings.length} P0/P1 · ${advisoryFindings.length} P2/P3</span>
      </div>

      <div class="lock-strip">
        <span class="lock-chip active">1. P0/P1 Concrete Repro Gate</span>
        <span class="lock-chip ${(reviews?.round ?? 0) >= 2 || reviews?.delta_lock_active ? "active" : ""}">2. R2 Delta-Only Scope Lock</span>
        <span class="lock-chip ${reviews?.status === "OVERRULE_AND_APPROVE" ? "active" : ""}">3. Master Pragmatic Veto</span>
        <span class="lock-chip active">4. Hard 2-Round Circuit Breaker</span>
      </div>

      ${
        reviews?.overrule_reason
          ? `<div class="alert-banner info" style="margin-bottom:8px">
              <span class="alert-dot"></span>
              <div class="alert-body">
                <div class="alert-title">Master Pragmatic Veto (OVERRULE_AND_APPROVE)</div>
                <div class="alert-detail">${esc(reviews.overrule_reason)}</div>
              </div>
            </div>`
          : ""
      }

      ${
        reviews && reviews.verdicts.length > 0
          ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px">
              ${reviews.verdicts
                .map(
                  (v) => `<div class="prov-badge" style="height:auto;padding:4px 8px">
                    <b>${esc(v.reviewer)}</b> (${esc(v.model)}): <code>${esc(v.verdict)}</code>
                  </div>`
                )
                .join("")}
            </div>`
          : ""
      }

      ${
        blockingFindings.length > 0
          ? blockingFindings.map(renderFindingCard).join("")
          : `<p style="margin:4px 0;font-size:var(--text-xs);color:var(--sw-fg-muted)">
              Zero open P0_CRITICAL / P1_BLOCKING findings with concrete repro paths.
            </p>`
      }

      ${
        advisoryFindings.length > 0
          ? `<div style="margin-top:8px">
              <button type="button" class="ghost-btn" id="toggle-advisory-notes">
                ${opts.showAdvisoryNotes ? "Hide" : "Show"} ${advisoryFindings.length} Non-Blocking P2/P3 Advisory Notes
              </button>
              <div class="${opts.showAdvisoryNotes ? "" : "hidden"}">
                ${advisoryFindings.map(renderFindingCard).join("")}
              </div>
            </div>`
          : ""
      }
    </div>
  </div>`;

  // 3. Harness Ratchet Safeguard Extractor
  const ratchetHtml = `<div style="margin-top:16px">
    <div class="sec-head">
      <span class="sec-title">Harness Ratchet Safeguard</span>
      ${ratchet?.adopted ? `<span class="tier-pill tier-S">Adopted ✓</span>` : ""}
    </div>
    ${
      ratchet
        ? `<div class="ratchet-card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
              <strong style="font-size:var(--text-sm)">${ICONS.shield} ${esc(ratchet.title)}</strong>
              <span class="prov-badge">Target: ${esc(ratchet.target_file)}</span>
            </div>
            ${
              ratchet.rationale
                ? `<p style="margin:4px 0 0;font-size:var(--text-xs);color:var(--sw-fg-2)">${esc(ratchet.rationale)}</p>`
                : ""
            }
            <div class="ratchet-rule-box">${esc(ratchet.rule)}</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button type="button" class="pri-btn" id="adopt-ratchet-btn" ${ratchet.adopted ? "disabled" : ""}>
                ${ratchet.adopted ? `Adopted in ${esc(ratchet.target_file)}` : `Adopt Ratchet into ${esc(ratchet.target_file)}`}
              </button>
              ${
                opts.canAttachContext
                  ? `<button type="button" class="ghost-btn" id="attach-ratchet-ctx">Attach Rule to Next Chat</button>`
                  : ""
              }
            </div>
          </div>`
        : `<div class="card" style="font-size:var(--text-xs);color:var(--sw-fg-muted)">
            When blind review catches and resolves a real <code>P0/P1</code> bug, Triad Swarm extracts a ≤3-line <b>Harness Ratchet</b> rule here for one-click adoption into your repository.
          </div>`
    }
  </div>`;

  return `<div>${arenaHtml}${reviewHtml}${ratchetHtml}</div>`;
}
