# Triad Swarm Build Plan

## 1. Constraints & Ownership Boundary
- **Compliant Execution**: Use only official Antigravity plugin APIs (`plugin.json`, `mcp_config.json`, `hooks.json`, `MCP App`) and public `claude` / `codex` CLI flags. Strip `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` from subprocesses and never pass `--bare` so local OAuth subscriptions are used.
- **Disjoint Build Ownership**:
  - **AGY Scope**: `plugin.json`, `mcp_config.json`, `hooks.json`, `assets/`, `rules/`, `skills/`, `agy-server/`, `ui/`
  - **Claude Scope**: `models.json`, `schemas/`, `engine/`

## 2. Model Routing
- **Top Liaison, Cartographer & Security Auditor**: Antigravity `Gemini` (requirement alignment, `context_pack.md` generation, planning proposal, security audit on sensitive diffs, final user report).
- **Master Orchestrator**: Claude Code `Fable` (stateless short invocations backed by `.triad/beads/` handoff cards; handles plan synthesis, interface freeze, DAG dispatch, and post-review decisions).
- **Subagent Squads**:
  - **Frontend & UI**: `Fable` lead + `--agents` `Opus` workers (SVG/CSS code-first; mandatory `browser` live QA).
  - **Backend**: `Fable` freezes interface contract -> Codex `Astra` builds core engine -> `Fable` wires integration.
  - **Hardest Tasks**: Mandatory Red-to-Green repro for bugs; parallel Git Worktree Arena (`Fable` vs `Astra`) for core algorithms/architecture.
  - **Medium Tasks**: `Opus` in isolated Worktree.
  - **Trivial Tasks**: `Sonnet` in isolated Worktree.
  - **Multimodal & Live QA**: GPT + Gemini dual image generation (specialized routing / hero asset comparison); AGY `browser` live screenshots; Gemini `Flash` live doc lookup.
- **Holistic Review**: `Astra` (`-s read-only` strict blind review) + isolated read-only `Fable` (+ conditional Gemini visual/security review) -> `Fable` Master decides next step -> extract Ratchet rule and wake top-level `Gemini` to report.

## 3. Core Pipeline
1. **Adaptive Triage**: `Tier S` (single-slice fast track), `Tier M` (skip RFC arena, straight to contract freeze & DAG), `Tier L/XL` (full tri-model RFC arena).
2. **Tri-Model Plan Synthesis (`Tier L/XL`)**: Independent blind proposals from `Gemini`, `Claude Fable`, and `GPT Astra` -> `Astra` stress-tests against over-engineering -> `Fable` picks a Base Winner and merges strengths from the other two.
3. **Contract Freeze & Parallel Execution**: `Wave 0` commits shared types/stubs -> subagents execute in isolated `.triad/worktrees/<slice_id>` -> local compile/test/anti-cheat gate -> isolated reconciliation worktree check.
4. **Blind Review Convergence Lock**: Only `P0/P1` with concrete repro paths block (`P2/P3` pass with notes); Round 2 checks only Round 1 issues and patch regressions; Master holds pragmatic veto; hard 2-round cap before escalating to user.

## 4. Shared Runtime Contract (`<workspace>/.triad/runs/<mission_id>/`)
- **State Bus**: `board.jsonl` (`@mention` & `#seq` feed), `members.json` (roster & live activity), `view.json` (UI projection), `beads/` (handoff cards).
- **Async Event Mailbox**: `events/outbox/*.req.json` (Engine -> AGY requests for proposal/browser/image/security/completion) and `events/inbox/*.res.json` (AGY -> Engine responses).
- **Engine CLI (`engine/bin/triad-engine`)**: Exposes `doctor`, `start`, `reply-event`, `intervene`, and `report` subcommands for `agy-server`.

## 5. Split Build Tasks
- **AGY Workstream**:
  1. `plugin.json`, `mcp_config.json`, `hooks.json` (block direct source writes by top chat while lock is active + `Stop` gate).
  2. `agy-server/`: model orchestration MCP tools, App delta-polling/control tools, and `ui://triad-swarm/board.html` (`aux_pane` + `global`).
  3. `ui/`: 1:1 Native Swarm themed 5-tab panel (`Overview`, `Board`, `Members`, `Graph`, `Arena & Reviews`).
  4. `rules/AGENTS.md` & `skills/triad/SKILL.md`: `/triad` command, `context_pack.md`, zero-polling mailbox watcher, and final report.
- **Claude Workstream**:
  1. `models.json` and `schemas/*.schema.json`.
  2. `engine/`: 3-file 4-cursor board store, `Beads` state manager, triage & tri-model synthesis engine, `Wave 0` & Git Worktree guard, 6-squad runners, local anti-cheat gate, 4-lock blind reviewer, ratchet extractor, and `triad-engine` CLI.
