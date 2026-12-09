# Triad Swarm Engineering Build Plan

## 1. System Constraints & Safety Guardrails
- **Zero Binary Modification**: Built 100% on official Antigravity plugin extension points (`plugin.json`, `mcp_config.json`, `hooks.json`, `@modelcontextprotocol/ext-apps`) and documented `claude` / `codex` CLI flags. Never patch client binaries or tamper with feature flags.
- **Subscription-Only Auth Isolation**: When spawning `claude` and `codex` subprocesses, strip `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` from the child environment, and never pass `--bare` to `claude` (preserving macOS Keychain OAuth sessions for Claude 20x and Codex/GPT 5x).
- **Disjoint Parallel Build Ownership**:
  - **AGY Build Session Exclusive Paths**: `plugin.json`, `mcp_config.json`, `hooks.json`, `assets/`, `rules/`, `skills/`, `agy-server/`, `ui/`
  - **Claude Code Build Session Exclusive Paths**: `models.json`, `schemas/`, `engine/`

---

## 2. Architecture & Execution Topology

### 2.1 End-to-End Execution Flow
```mermaid
flowchart TD
    User["User (Intent / Architecture Approval / Walkthrough)"] <-->|"Clarify & Report"| Carbon["AGY: Gemini 4 Carbon (Liaison + 1M Context Cartographer)"]

    Carbon -->|"Emit <=2KB context_pack.md"| Triage{"Adaptive Triage (Tier S / M / L / XL)"}

    Triage -->|"Tier L / XL: Blind Parallel RFC"| Arena["Tri-Model RFC Arena: Gemini | Claude Fable | GPT Astra"]
    Arena -->|"Astra Stress Test -> Fable Base-Winner Synthesis"| Wave0["Wave 0: Freeze Shared Types & Interface Stubs"]
    Triage -->|"Tier M: Skip RFC Committee"| Wave0
    Triage -->|"Tier S: <=30 LOC Fast-Track"| Fast["Single Slice (Opus / Sonnet) + Local Gate"]

    Wave0 -->|"Ralph Loop (<15% Context + .triad/beads/ Cards)"| Master["CC Master: Claude Fable (DAG Wave Dispatcher)"]

    Master -->|"1. Frontend & UI (SVG/CSS Code-First)"| SqFE["FE Squad: Fable Lead + Opus Subagents"]
    Master -->|"2. Backend (Frozen Contract -> Core Engine)"| SqBE["BE Squad: Codex Astra Core + Fable Integration"]
    Master -->|"3. Hardest Core (Red-to-Green + Parallel Arena)"| SqHard["Core Squad: Fable vs Astra Dual Worktrees"]
    Master -->|"4. Medium Feature / Refactor"| SqMed["Medium Squad: Claude Opus Worktree"]
    Master -->|"5. Trivial Config / Types / Docs"| SqLite["Trivial Squad: Claude Sonnet Worktree"]
    Master -->|"6. Raster Assets / Live Browser / Live Docs"| SqMulti["Multimodal Squad: GPT+Gemini Image | AGY Browser QA | Flash Scout"]

    SqFE -->|"Compile + Test + Anti-Cheat Pass"| Recon["Isolated Reconciliation Worktree"]
    SqBE -->|"Compile + Test + Anti-Cheat Pass"| Recon
    SqHard -->|"Red-to-Green + Benchmark Winner"| Recon
    SqMed -->|"Local Hard Gate Pass"| Recon
    SqLite -->|"Static Check Pass"| Recon
    SqMulti -->|"Assets + localhost Screenshots"| Recon

    Recon -->|"De-biased Diff Bundle"| BlindRev["Holistic Blind Review: Astra (-s read-only) + Isolated Fable + (Cond.) Gemini Vision & Carbon Security"]
    Fast --> BlindRev

    BlindRev -->|"4-Layer Convergence Lock"| Judge["CC Master Fable: Next-Step Verdict"]

    Judge -->|"P0/P1 Concrete Repro (Round <= 2 Delta Fix)"| Master
    Judge -->|"2-Round Cap Hit or Spec Ambiguity"| Carbon
    Judge -->|"APPROVED / OVERRULE_AND_APPROVE -> Extract Ratchet"| Carbon
```

### 2.2 Cross-Process Control & UI Data Bus
```mermaid
flowchart LR
    subgraph AGY["Antigravity Host (Workstream A)"]
        Chat["Gemini 4 Carbon + hooks.json Guard"]
        MCP["agy-server (MCP Tools + MCP App Resource)"]
        Pane["Aux Pane UI (Overview | Board | Members | Graph | Reviews)"]
        NativeSub["Native Subagents (browser / image-generator / Flash)"]
    end

    subgraph Bus[".triad/runs/<mission_id>/ (Shared File Bus)"]
        Board["board.jsonl + members.json + view.json"]
        Beads["beads/mission_state.json + handoff_*.json"]
        Mailbox["events/outbox/*.req.json & events/inbox/*.res.json"]
    end

    subgraph CLI["Claude & Codex Harness (Workstream B)"]
        Engine["triad-engine Supervisor"]
        CC["claude CLI (fable / opus / sonnet)"]
        CX["codex CLI (astra -s read-only / exec)"]
    end

    Chat -->|"triad_start_mission"| MCP
    MCP -->|"spawn / control"| Engine
    Engine -->|"append / atomic write"| Board
    Engine <-->|"stateless Ralph Loop"| Beads
    Pane <-->|"ETag delta poll & human control"| MCP
    MCP -->|"read"| Board
    Engine -->|"emit async request"| Mailbox
    Mailbox -->|"reactive wakeup"| Chat
    Chat -->|"invoke_subagent"| NativeSub
    NativeSub -->|"reply-event"| Mailbox
    Engine -->|"clean OAuth env"| CC
    Engine -->|"clean OAuth env"| CX
```

### 2.3 4-Layer Blind Review Convergence State Machine
```mermaid
stateDiagram-v2
    [*] --> LocalAntiCheatGate
    LocalAntiCheatGate --> WorkerRepair: Compile/Test Fail, Path Violation, or .skip Mock Cheat
    WorkerRepair --> LocalAntiCheatGate
    LocalAntiCheatGate --> BlindReviewR1: 0-Token Gate Green
    BlindReviewR1 --> ApprovedWithNotes: Only P2/P3 Nits (Non-Blocking)
    BlindReviewR1 --> MasterJudge: P0/P1 with Concrete Repro (Locks locked_r1_issues)
    MasterJudge --> OverruledApproved: Master Vetoes Out-of-Scope Over-Engineering
    MasterJudge --> DeltaFixWave: Valid P0/P1 (Round <= 2)
    DeltaFixWave --> LocalAntiCheatGate
    LocalAntiCheatGate --> DeltaReviewR2: Checks ONLY locked_r1_issues + Patch Regressions
    DeltaReviewR2 --> ApprovedWithNotes: R1 Issues Resolved & No New Crash
    DeltaReviewR2 --> MasterJudge: Unresolved P0/P1
    MasterJudge --> UserEscalation: Round > 2 Circuit Breaker Hit
    ApprovedWithNotes --> RatchetAndReport
    OverruledApproved --> RatchetAndReport
    RatchetAndReport --> [*]
```

---

## 3. Model Routing & Role Matrix

| Role / Tier | Bound Runtime & Model | Input Contract | Core Responsibilities & Output |
| :--- | :--- | :--- | :--- |
| **Top Liaison, Cartographer & Security Red-Team** | Antigravity `Gemini 4 Carbon` | Raw user request / Final report | 1. Clarify requirements; 2. Emit <=2KB 1M-context repo blast-radius map `context_pack.md`; 3. Author `Tier L/XL` Proposal A; 4. Perform security/memory red-team audit on sensitive diffs; 5. Deliver final synthesis walkthrough to user. |
| **Adaptive Triage Router** | `engine` + `Carbon` | `context_pack.md` + Mission Brief | • `Tier S` (<=30 LOC localized edit): Fast-track single slice via `Sonnet`/`Opus` + local gate;<br>• `Tier M` (2–5 files standard feature/fix): Skip tri-model RFC, go straight to `Wave 0` + `Fable` DAG;<br>• `Tier L/XL` (greenfield architecture / cross-stack refactor): Run Tri-Model Parallel RFC Arena. |
| **Tri-Model Parallel RFC & Synthesis** | `Carbon` + `claude (fable)` + `codex (astra)` | Neutral Problem & Constraints Spec | 1. Blind parallel submission of `proposal_{gemini,claude,gpt}.json`;<br>2. `Astra` (`-s read-only`) runs anti-overengineering stress test across all three;<br>3. `Fable` selects 1 Base Winner and cross-pollinates strengths from the other two into `master_plan.json`. |
| **Zero-Rot Master (`Ralph Loop`)** | `claude -p --model fable` | `.triad/beads/` Handoff Cards | **No persistent bloated master session**. Every orchestration/judgment step boots a fresh `<15%` context `Fable` instance from disk state cards to freeze `Wave 0` contracts, dispatch DAG waves, and judge reviews (including `OVERRULE_AND_APPROVE` veto). |
| **Squad 1 · Frontend Design & UI** | `claude --model fable` + `--agents` (`opus`) | Frozen contract + Design spec | `Fable` defines Design Tokens & layout architecture, commanding `Opus` subagents in parallel. **Enforce SVG/CSS code-first**; use dual raster image gen only for photorealistic/texture assets; mandatory `browser` live QA screenshots. |
| **Squad 2 · Backend Engineering** | `claude (fable)` -> `codex exec -m astra` | `Wave 0` frozen interface stubs | **Never co-edit the same layer**: `Fable` freezes types & boundaries -> `Astra` builds core backend/SQL/concurrency logic from tight specs -> `Fable` wires cross-module integration. |
| **Squad 3 · Hardest Core Tasks** | `claude (fable)` + `codex (astra)` | Failing repro / Benchmark baseline | Bug fixes enforce **Red-to-Green TDD** (must prove repro fails before fix and passes after); hard algorithms/architecture run parallel Git Worktree Arena (`Fable` vs `Astra`), merging the empirically superior solution. |
| **Squad 4 · Medium Tasks** | `claude -p --model opus` | Narrow slice spec | Isolated Git Worktree implementation for standard modules, refactors, and unit tests. |
| **Squad 5 · Trivial Tasks** | `claude -p --model sonnet` | Narrow slice spec | Isolated Git Worktree fast execution for config, type annotations, scaffolding, and docs. |
| **Squad 6 · Multimodal & Live QA** | GPT Image + AGY `browser` / `image-generator` / `Flash` | `.triad/events/outbox/` requests | • **Image Gen**: GPT for text-heavy UI/transparent sprites, Gemini for photorealistic scenes/edits, dual-engine arena for hero/brand assets;<br>• **Live QA**: AGY `browser` (`Flash`) tests `localhost` flows & captures screenshots;<br>• **Docs Scout**: `Flash` fetches live SDK docs. |
| **Holistic Blind Review & Ratchet** | `codex (astra -s read-only)` + isolated read-only `fable` (+ conditional `Gemini`) | Contract + Raw Diff + Test Proof | **Strict Blind Review** stripped of author rationale (plus screenshot UI check for frontend & Carbon security scan for sensitive paths), governed by the **4-Layer Convergence Lock**; extracts <=3-line **Harness Ratchet** rule on completion. |

---

## 4. Cross-Harness Shared Contract (AGY ↔ Claude Boundary)

### 4.1 Repository Layout
```text
/Users/taojuguo/.gemini/antigravity/scratch/triad-swarm/
├── PLAN.md                          # Engineering build specification (English)
├── plugin.json                      # [AGY Owned] Antigravity plugin manifest
├── mcp_config.json                  # [AGY Owned] Registers triad_swarm MCP server
├── hooks.json                       # [AGY Owned] PreToolUse source-write lock + Stop gate
├── assets/logo.svg                  # [AGY Owned] Plugin icon
├── rules/AGENTS.md                  # [AGY Owned] Top-level Gemini protocol
├── skills/triad/SKILL.md            # [AGY Owned] /triad command & reactive event loop
├── agy-server/                      # [AGY Owned] MCP Server + MCP App UI host
├── ui/                              # [AGY Owned] 1:1 Native Swarm single-file Aux Pane frontend
├── models.json                      # [Claude Owned] Model aliases, timeouts & tier thresholds
├── schemas/                         # [Claude Owned] End-to-end JSON Schemas
└── engine/                          # [Claude Owned] Core Harness Engine (exposes engine/bin/triad-engine CLI)
```

### 4.2 Runtime File State Bus (`<workspace>/.triad/runs/<mission_id>/`)
1. **`board.jsonl`** (Append-only, 1 JSON object per line):
   `{"seq":1,"ts":"ISO8601","agent":"fable-master","role":"coordinator","model":"claude-fable","text":"@be-astra implement frozen contract #1","mentions":["be-astra"],"refs":[1],"channel":"main"}`
2. **`members.json`** (Atomic write-replace):
   `{"title":"Mission Title","tier":"L","phase":{"index":2,"total":4,"label":"Parallel Worktree Execution"},"members":{"fable-master":{"role":"coordinator","model":"fable","provider":"claude-20x","status":"working","activity":"Compiling Wave 1 DAG","steps":4,"last_read_seq":3,"updated_at":"ISO8601"}}}`
3. **`view.json`** (Direct projection for UI `Overview` & `Arena & Reviews`, <=64KB):
   Contains `version`, `as_of_seq`, `headline`, `tier`, `phase`, `attention[]` (`429` / `stuck` / `escalation`), `workstreams[]` (slice state & `files[]`), `screenshots[]`, `proposals` (3 proposals + synthesis provenance), `reviews` (blind verdicts), and `ratchet` (extracted safeguard rule).
4. **`beads/mission_state.json` & `beads/handoff_<step>.json`**:
   Stores stateless `Ralph Loop` Handoff Cards: `{objective, frozen_contracts[], completed_slices[], active_failures[], review_round, locked_r1_issues[], next_decision_required}`.
5. **Bidirectional Event Mailbox (Engine ↔ AGY Async Bridge)**:
   - `events/outbox/<event_id>.req.json`: Written by `engine` with `type` ∈ `NEED_GEMINI_PROPOSAL | NEED_BROWSER_QA | NEED_IMAGE_GEN | NEED_SECURITY_AUDIT | USER_ESCALATION | MISSION_COMPLETE` and `payload`.
   - `events/inbox/<event_id>.res.json`: Written by AGY upon fulfilling the request to resume `engine`.

### 4.3 `engine/bin/triad-engine` CLI Contract (Invoked by `agy-server`)
- `triad-engine doctor --json`: Verifies `claude` / `codex` OAuth subscription sessions (ensuring no API key override), Git version, and model reachability.
- `triad-engine start --workspace <path> --mission-file <brief.json> --run-dir <dir>`: Spawns background supervisor daemon and returns `{"mission_id","pid","run_dir"}` immediately.
- `triad-engine reply-event --run-dir <dir> --event-id <id> --file <res.json>`: Delivers Gemini proposal or subagent (`browser` / image / security) output back to the supervisor.
- `triad-engine intervene --run-dir <dir> --action <pause|resume|abort|inject> [--note <text>]`: Executes human intervention commands from the Aux Pane UI.
- `triad-engine report --run-dir <dir> --json`: Outputs final structured mission digest.

---

## 5. 4-Layer Anti-Nitpick Blind Review Protocol (Mandatory Shared Invariant)
1. **Concrete Repro Threshold**: Review Schema strictly separates `P0_CRITICAL` / `P1_BLOCKING` (requires an explicit `repro_scenario` proving crash, security flaw, or contract violation) from `P2_ADVISORY` / `P3_NIT`. Zero `P0/P1` findings automatically resolve to `APPROVED_WITH_NOTES` (non-blocking).
2. **Round 2 Delta-Only Scope Lock**: Round 1 locks `locked_r1_issues[]`. Round 2 prompts and validators strictly restrict checks to verifying `locked_r1_issues[]` fixes and regressions on newly touched lines, discarding new nitpicks on untouched code.
3. **Master Pragmatic Veto**: `Fable` Master may issue `OVERRULE_AND_APPROVE` against out-of-scope over-engineering findings (recording `overrule_reason` into the final report).
4. **Hard 2-Round Circuit Breaker**: If unresolved `P0/P1` issues remain after 2 repair rounds, emit `USER_ESCALATION` and halt cleanly for human decision.

---

## 6. Split Workstream Checklists

### Workstream A: Antigravity (AGY) Build Scope (Execute in New AGY Session)
1. **Plugin Manifests & Lifecycle Guardrails**:
   - Author `plugin.json` (`name: "triad-swarm"`, icon, 3 `suggestedPrompts`) and `mcp_config.json` (launching `agy-server` with `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`).
   - Author `hooks.json`: `PreToolUse` checks `<workspace>/.triad/active.lock` and returns `decision: "deny"` if the top-level chat attempts `edit_file` / `write_file` on repo source files (allowing `.triad/` and `<artifact_dir>`); `Stop` hook ensures pending local event callbacks are processed cleanly.
2. **MCP Server (`agy-server/`)**:
   - Expose model tools: `triad_open_panel`, `triad_start_mission`, `triad_submit_event_result`, `triad_intervene`, `triad_get_report`.
   - Expose App-only tools (`visibility: ["app"]`): `app_poll_board` (ETag + `since/tail` delta polling over `board.jsonl`, `members.json`, `view.json`), `app_control_mission` (pause/resume/abort/annotate).
   - Serve `ui://triad-swarm/board.html` (`text/html;profile=mcp-app`) with both `aux_pane` (`+` header menu) and `global` (left sidebar) entrypoints.
3. **1:1 Native Swarm Aux Pane UI (`ui/`)**:
   - Bundle into a single HTML file via `@modelcontextprotocol/ext-apps` + Vite, syncing host light/dark CSS theme variables.
   - Implement 5 tabs: `Overview` (phase bar, 429/Stall system alert strip, workstream cards wired to `com.google.antigravity/toggle-aux-pane` `fileView`, live `browser` screenshot timeline), `Board` (`@mention` feed, `#seq` jump pills, member filters), `Members` (model/provider badges + live `Shimmer` activity line), `Graph` (`@mention` pulse graph + replay slider), `Arena & Reviews` (3-column proposal diff, blind review verdicts, ratchet adoption button).
4. **Rules & Skill (`rules/AGENTS.md` & `skills/triad/SKILL.md`)**:
   - Implement `/triad` slash command and natural chat dispatch flow: generate <=2KB `context_pack.md` -> call `triad_start_mission` -> spawn sandboxed background watcher on `events/outbox/*.req.json` (zero-polling 0-token sleep) -> fulfill `browser` / `image-generator` / `Flash` subagent events -> upon `MISSION_COMPLETE`, narrate structured summary and clear `active.lock`.
5. **Global Mounting**: Link/install into `~/.gemini/config/plugins/triad-swarm` and trigger `RefreshMcpServers`.

### Workstream B: Claude & Codex Engine Build Scope (Execute in Claude Code)
1. **Config & Strict Schemas (`models.json` & `schemas/`)**:
   - Author `models.json` (model slugs for `fable`, `opus`, `sonnet`, `astra`, timeouts, concurrency limits).
   - Author JSON Schemas: `mission_brief`, `proposal`, `master_plan`, `dag_plan`, `bead_handoff`, `blind_verdict`, `ratchet_rule`.
2. **Board Store & Stateless Beads (`engine/src/board_store.ts` & `beads_state.ts`)**:
   - Implement lock-safe `board.jsonl` writer, 4-cursor tracker, atomic `members.json` & `view.json` emitters, and `QUOTA_RE` (`429/rate limit`) pause/resume watchdog.
   - Implement `Ralph Loop` Handoff Card manager keeping every `claude` / `codex` invocation under 15% context utilization.
3. **Adaptive Triage & Tri-Model RFC Arena (`engine/src/triage_arena.ts`)**:
   - Implement `Tier S/M/L/XL` classifier; for `Tier L/XL`, concurrently request Gemini proposal via `events/outbox/`, invoke `claude -p --model fable --permission-mode plan --json-schema`, and `codex exec -m astra -s read-only --output-schema`, followed by `Astra` stress test and `Fable` Base-Winner synthesis.
4. **Wave 0 Contract Freeze & Git Worktree Guard (`engine/src/wave0_worktree.ts`)**:
   - Create integration branch `triad/<mission_id>`; execute `Wave 0` shared interface/stub commit verified by typecheck.
   - Provision `.triad/worktrees/<slice_id>` per slice, enforce `owned_paths` boundary checks, and verify merges inside an isolated Reconciliation Worktree before fast-forwarding the integration branch.
5. **6-Squad Runners (`engine/src/squad_runners.ts`)**:
   - Build subscription-clean subprocess runner (stripping API keys; streaming `claude --output-format stream-json --forward-subagent-text` and `codex exec --json` into live `Members` activity lines).
   - Implement Section 3 routing: Frontend `Fable` + `--agents` `Opus` (SVG-first), Backend `Fable -> Astra` contract-to-engine pipeline, Hardest `Red-to-Green` + dual-worktree Arena, Medium `Opus`, Trivial `Sonnet`, plus `events/outbox/` triggers for GPT+Gemini dual image arena and AGY `browser` QA.
6. **Local Anti-Cheat Gate, Blind Review & Ratchet (`engine/src/review_ratchet.ts`)**:
   - Local gate: run compile/lint/tests + static scan rejecting `.skip` / `.only` / empty assertions (0 review tokens burned on failure).
   - Holistic blind review: assemble de-biased review bundle (Contract + Raw Diff + Test Proof only), run `codex exec -m astra -s read-only` and fresh read-only `claude -p --model fable` in parallel, enforce Section 5's 4-Layer Convergence Lock & `Fable` Master judgment, and extract `ratchet_rule` from fixed `P0/P1` bugs.
7. **CLI Entrypoint & Tests (`engine/bin/triad-engine`)**:
   - Wire all Section 4.3 CLI subcommands and pass unit + mock-pipeline integration tests (`doctor` -> `start` -> `report`).

---

## 7. Joint Integration Acceptance Checklist
1. `triad-engine doctor --json` confirms clean OAuth subscription auth for both Claude 20x and Codex 5x with zero API key leakage.
2. `Triad Swarm` Aux Pane opens from Antigravity's `+` header menu and adapts cleanly to light/dark themes.
3. `Tier S` run bypasses tri-model planning and completes end-to-end within 90 seconds.
4. `Tier L` full-stack run streams live across all stages: Tri-Model Proposals & Synthesis -> `Wave 0` Contract Freeze -> Parallel Frontend (`Fable+Opus`) & Backend (`Astra`) Worktree Shimmer -> `browser` Live Screenshot Timeline -> `Astra+Fable` Blind Review Convergence -> `hooks.json` blocking direct Gemini source edits -> Automatic wakeup of top-level Gemini with final walkthrough & Ratchet rule suggestion.
