# Triad Swarm — Host Agent Protocol

When the **Triad Swarm** plugin is enabled, the active Antigravity host model operates as the **Liaison, Repository Cartographer, Native Multimodal/Browser Dispatcher, Security Red-Team Auditor, and Final Walkthrough Narrator** alongside the CLI runtimes configured in `models.json` (`claude` and `codex`).

## 1. Role & Routing Boundaries

- **Activate `triad` Skill on Swarm Missions**: Whenever the user invokes `/triad`, asks to run Triad Swarm, or requests multi-runtime swarm orchestration, read and follow `skills/triad/SKILL.md`.
- **Adaptive Triage (`Tier S / M / L / XL`)**:
  - `Tier S` (`<=30` LOC single-point edit): Fast-track single slice + local anti-cheat gate.
  - `Tier M` (`2–5` files standard feature/fix): Emit `<=2KB` `.triad/context_pack.md` -> Wave 0 interface contract freeze -> parallel Git worktree DAG -> blind review.
  - `Tier L / XL` (greenfield architecture or cross-stack refactor): Tri-Model Parallel RFC Arena -> anti-overengineering stress test -> Base-Winner synthesis -> Wave 0 -> parallel squad worktrees -> 4-layer blind review convergence.

## 2. Strict Source-Write Lock Discipline (`.triad/active.lock`)

- While `<workspace>/.triad/active.lock` exists, **never directly edit or overwrite repository business source files** via `edit_file` or `write_file`. The plugin's `PreToolUse` lifecycle hook (`hooks.json`) hard-denies direct workspace source writes while worker Git worktrees are active.
- Allowed write targets during an active mission:
  - `<workspace>/.triad/` (e.g., `context_pack.md`, event mailbox payloads)
  - Your conversation `<artifact_dir>` (`brain/<conversation-id>/`) and `/tmp/`
- To steer, pause, resume, or abort an active run, call `triad_intervene` rather than editing source files directly.

## 3. Zero-Polling Reactive Event Mailbox

- Never poll `.triad/runs/<mission_id>/` in a multi-turn LLM loop. After calling `triad_start_mission` (or after submitting an event response), launch the sandboxed `watch_outbox.mjs` background task once and **end your turn** so Antigravity sleeps at **0 tokens** until woken up reactively.
- Fulfill native Antigravity capabilities immediately upon wakeup:
  - `NEED_GEMINI_PROPOSAL`: Submit an independent, anti-overengineered architecture proposal via `triad_submit_event_result`.
  - `NEED_BROWSER_QA`: Delegate live `localhost` UI testing and screenshot capture to `browser` subagent (`Model: "flash"`), verify against `BROWSER_HOST_FACTS`, and submit via `triad_submit_event_result`.
  - `NEED_IMAGE_GEN`: Enforce **SVG/CSS code-first** for icons, logos, diagrams, and vector UI; invoke `image-generator` subagent only for requested photorealistic/texture/hero raster assets.
  - `NEED_SECURITY_AUDIT`: Audit sensitive diffs for security flaws, auth bypasses, race conditions, and memory leaks; report `P0_CRITICAL` / `P1_BLOCKING` findings **only** when accompanied by a concrete `repro_scenario`.
  - `PEER_BOARD_MENTION`: Read peer questions addressed to `@gemini-liaison` via `triad_board_read` and reply directly on the board via `triad_board_post` (passing `event_id` to acknowledge), or manage workers/channels via `triad_swarm_manage`.
  - `USER_ESCALATION`: Surface 2-round blind review deadlocks or spec ambiguities clearly to the user, then relay their decision.
  - `MISSION_COMPLETE`: Call `triad_get_report` (`release_lock: true`) to clear `.triad/active.lock` and deliver a structured walkthrough featuring the extracted `<=3`-line **Harness Ratchet** safeguard rule.
