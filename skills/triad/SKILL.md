---
name: triad
description: >-
  Orchestrates heterogeneous multi-runtime engineering missions across Antigravity,
  Claude Code, and Codex via the Triad Swarm harness (configured in models.json). Use
  when the user invokes /triad, asks to dispatch a coding, debugging, refactoring, or
  full-stack mission to Triad Swarm, or when waking up to process .triad/runs/<id>/events/outbox/
  async callback requests.
---

# Triad Swarm (`/triad`) Execution Protocol

Follow this runbook whenever dispatching, monitoring, or finalizing a **Triad Swarm** mission. Model slugs, runtime flags, and routing rules come strictly from `models.json` — never hardcode model names or subscription tiers.

---

## Step 0: Readiness Check (On First Use or `/triad doctor`)

If the user asks to check environment readiness (or if a mission fails to launch), call the MCP tool `triad_doctor`:
- Confirms `claude` and `codex` authenticate via clean local OAuth sessions with API keys stripped.
- Confirms `git` and `engine/bin/triad-engine` availability.

---

## Step 1: Converge Intent & Emit `<=2KB` Context Pack

1. If critical requirements are ambiguous, clarify concisely with `ask_question` before dispatching.
2. Classify the mission tier (thresholds configured in `models.json`):
   - **`S`** (`<=30` LOC localized tweak): Single-slice fast-track + local gate.
   - **`M`** (`2–5` files standard feature or bugfix): Skip tri-model RFC; go straight to `Wave 0` contract freeze + DAG + blind review.
   - **`L` / `XL`** (new architecture, cross-stack feature, or deep refactor): Full Tri-Model Parallel RFC Arena -> anti-overengineering stress test -> Base-Winner synthesis.
3. Scan the workspace and write a high-density **`<=2048`-byte** blast-radius map to `<workspace>/.triad/context_pack.md`:

```markdown
# Context Pack: <Short Title>
- **Tier**: <S|M|L|XL>
- **Stack & Build/Test Gates**: `<compile cmd>` | `<test cmd>` | `<lint cmd>`
- **Entrypoints & Touched Modules**:
  - `path/to/fileA`: <role & blast radius>
  - `path/to/fileB`: <shared interface / Wave 0 boundary>
- **Invariants & Risk Zones**:
  - <auth/concurrency/schema constraints workers must not violate>
```

Keep `context_pack.md` strictly under `2048` bytes so downstream `Ralph Loop` short sessions stay within the configured context budget.

---

## Step 2: Start Mission & Open the Live Aux Pane

Call these two MCP tools in parallel:

1. **`triad_start_mission`**:
   - `workspace`: absolute path to the repository root
   - `title`: concise mission title
   - `objective`: converged specification and constraints
   - `tier`: `"S" | "M" | "L" | "XL"`
   - `context_pack_path`: `"<workspace>/.triad/context_pack.md"`
   - `acceptance_criteria`: list of concrete verification checks (including Red-to-Green repro requirements for bugfixes)
   - `conversation_id`: current Antigravity Conversation ID
2. **`triad_open_panel`**:
   - `workspace`: absolute path to the repository root
   - `tab`: `"overview"`

> [!IMPORTANT]
> Once `triad_start_mission` engages `<workspace>/.triad/active.lock`, `hooks.json` blocks direct `edit_file` / `write_file` calls on workspace source files. Do not attempt to edit source code directly while the lock is active.

---

## Step 3: Arm Zero-Polling Outbox Watcher (0-Token Idle Sleep)

Using `watcher_script` and `run_dir` returned by `triad_start_mission`, start the local event watcher in **Standard Sandbox Mode** (`BypassSandbox: false`):

```bash
node <watcher_script> --run-dir <run_dir>
```

- Pass `WaitMsBeforeAsync: 1000`, `IsDaemon: false`, and `NotificationTimeoutSeconds: 600`.
- Immediately **stop calling tools** and tell the user in one sentence that Triad Swarm is live in the Aux Pane.
- Do **not** poll in a loop. When `triad-engine` writes an event to `<run_dir>/events/outbox/<event_id>.req.json`, `watch_outbox.mjs` prints the pending event JSON and exits `0`, waking you up automatically via Antigravity Reactive Wakeup.

---

## Step 4: Fulfill Outbox Callback Events (`events/outbox/*.req.json`)

When woken up by `watch_outbox.mjs`, inspect each `pending_events[]` entry by `type`:

### 1. `NEED_GEMINI_PROPOSAL` (`Tier L / XL` Blind Parallel RFC)
Author Proposal A independently (without reading peer proposals) optimizing for architectural simplicity, clean Wave 0 contracts, and blast-radius safety. Call `triad_submit_event_result` with `result` conforming to `schemas/proposal.schema.json`:
```json
{
  "summary": "High-level design summary",
  "architecture": "Core data flow and module boundaries",
  "key_decisions": ["Decision 1", "Decision 2"],
  "touched_files": ["src/..."],
  "wave0_contracts": ["Shared interface / stub to freeze in Wave 0"],
  "risks": ["Edge case & mitigation"],
  "estimated_slices": 3,
  "test_strategy": "Key unit/integration verification plan"
}
```
Then re-arm `watch_outbox.mjs` (Step 3).

### 2. `NEED_BROWSER_QA` (Live Frontend Verification)
1. Immediately delegate to `invoke_subagent` with `TypeName: "browser"` and `Model: "flash"` (unless user specified another model), passing the target `localhost` URL, user flows to click/verify, and completion criteria from `payload`.
2. Wait for the `browser` subagent to finish (do not poll).
3. Verify its claims and screenshot paths against the host-provided `BROWSER_HOST_FACTS` message.
4. Submit verified QA findings and screenshot paths via `triad_submit_event_result`:
```json
{
  "verdict": "APPROVED_WITH_NOTES",
  "summary": "Verified localhost flows and responsive layout",
  "findings": [],
  "screenshots": [
    { "path": "/absolute/path/from/BROWSER_HOST_FACTS.png", "caption": "Flow verified", "route": "/" }
  ]
}
```
Then re-arm `watch_outbox.mjs`.

### 3. `NEED_IMAGE_GEN` (Photorealistic / Texture / Hero Raster Assets)
1. Verify the request legitimately requires raster art (icons, logos, geometric backgrounds, and diagrams must use inline SVG/CSS code instead).
2. Delegate to `invoke_subagent` with `TypeName: "image-generator"` and the asset brief from `payload`.
3. Submit `{ "paths": ["/absolute/path/to/generated_asset.png"] }` via `triad_submit_event_result` (`triad-engine` copies it into `payload.output_path`), then re-arm `watch_outbox.mjs`.

### 4. `NEED_SECURITY_AUDIT` (Security & Memory Red-Team)
1. Read `payload.bundle_path` and surrounding sensitive workspace files in full context.
2. Audit for auth/permission bypasses, injection vectors, concurrency/lock races, resource/memory leaks, and contract violations.
3. Enforce the **Concrete Repro Threshold**: classify an issue as `P0_CRITICAL` or `P1_BLOCKING` **only** if you provide a concrete `repro_scenario`; all stylistic or speculative suggestions must be `P2_ADVISORY` or `P3_NIT`.
4. Submit `{ "verdict": "APPROVED_WITH_NOTES", "summary": "Security audit summary", "findings": [...] }` via `triad_submit_event_result`, then re-arm `watch_outbox.mjs`.

### 5. `PEER_BOARD_MENTION` (Live Peer-to-Peer Swarm Board Discussion)
1. A Claude or Codex worker mentioned `@gemini-liaison` on `board.jsonl`. Inspect `payload.messages` (or call `triad_board_read` for broader channel context).
2. Reply directly on the shared board via `triad_board_post` (addressing `@<peer>` or `#<channel>`, and passing `event_id` so the outbox request is marked acknowledged). You can also add helpers, switch a waiting worker's model, kill a helper, or manage `#channels` via `triad_swarm_manage`.
3. Re-arm `watch_outbox.mjs`.

### 6. `USER_ESCALATION` (2-Round Circuit Breaker or Spec Ambiguity)
1. Present `payload.title`, `payload.reason`, and `payload.options` (`approve` / `retry` / `abort`) clearly to the user (use `ask_question` when discrete options apply).
2. Once the user responds, submit `{ "decision": "approve | retry | abort", "note": "user guidance" }` via `triad_submit_event_result` (which automatically wakes/respawns the parked `triad-engine` supervisor), then re-arm `watch_outbox.mjs`.

### 7. `MISSION_COMPLETE` (Final Walkthrough & Harness Ratchet)
1. Call `triad_get_report` with `run_dir` and `release_lock: true` (clears `<workspace>/.triad/active.lock`).
2. Call `triad_open_panel` (`tab: "arena"`) so the Aux Pane displays the final review convergence and Ratchet card.
3. Deliver a concise, structured walkthrough to the user:
   - **What Shipped**: Key architectural decisions, slices merged, and clickable `file://` links to modified files.
   - **Verification & Blind Review Proof**: Local compile/test gates, Browser QA evidence (if UI), and blind review convergence summary (including any `OVERRULE_AND_APPROVE` rationale).
   - **Harness Ratchet Recommendation**: Present the extracted `<=3`-line safeguard rule (if any `P0/P1` issue was caught and fixed) and let the user know they can adopt it with one click in the **Arena & Reviews** tab.
