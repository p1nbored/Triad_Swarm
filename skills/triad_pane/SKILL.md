---
name: triad_pane
description: >-
  ONLY for the active coordinator (@coordinator or @lead) of an active external
  Triad swarm session. What the active coordinator writes so the Swarm UI's
  Overview can show the swarm's goal, its groups of work and a screenshot
  timeline; load it before you brief and add the first workers. Outside /triad,
  do not load this.
disable-slash-command: true
---

# The Swarm UI's Overview

The Swarm UI builds its Overview from the board and roster. Two small things
from the active coordinator make it read well: a plan, and screenshots your
workers flag.

Don't add a narrator; this Overview replaces it. Add one only when the user
asks for it by name (an explicit user-requested narrator view takes precedence).

## Who owns the plan

By default Antigravity (`@coordinator`) directs workers and owns the Overview
plan. Leave this mode in place unless the user requests an external lead. To
delegate, choose **Members → External agents → Add agent → Lead** and a model,
or call the host's `swarm` tool with `action:"add"` and `role:"lead"`. Once
appointed, the fixed `@lead` directs workers, manages the plan, and verifies
results while Antigravity stays `@coordinator` and relays user input. Only the
host can appoint or retire `@lead` or close the run; switch a waiting lead's
model to keep its identity, or retire `@lead` to restore host control (and
allow a fresh appointment after cleanup).

## Write the plan

Once the workers are added, publish a UTF-8 plan up to 64 KiB via
`swarm({action:"plan", plan})` on `@lead`'s run-bound connection, or
`swarm({action:"plan", swarm_dir:board, plan})` when the host leads:

```json
{"goal": {"title": "Fix the split pane layout", "line": "Keep controls usable in both themes."},
 "tasks": {"layout": "Align pane controls", "check": "Verify both themes"},
 "threads": [{"id": "t-layout", "title": "Pane controls", "goal": "Keep both themes readable.",
              "tasks": ["layout", "check"]}]}
```

A CLI alternative validates and atomically publishes `plan.json` using the
exact caller name (`lead` during delegation or `coordinator` for the host), the
`board` directory from `status`, and a temporary JSON file containing just the
plan:

```sh
node "<plugin-root>/engine/dist/swarm-engine.cjs" plan --agent "<caller-name>" --swarm-dir "<board>" --payload-file "<payload.json>"
```

-   `goal.title` is 4 to 8 words and `goal.line` at most 12.
-   `tasks` names each active task worker's piece in a few words; omit the
    host, any appointed `@lead`, and observers (`monitor`, `narrator`). With no
    task workers yet, publish a goal alone with `tasks:{}` and `threads:[]`.
-   `threads` are 1 to 6 groups by the outcome they deliver, never by agent,
    and every task worker sits in exactly one. Keep thread `id`s stable.
-   Rewrite the plan only when you add workers, move work, or the goal changes;
    nothing else. Live progress, questions, and blockers come from the board,
    so never put them here.

## Screenshots for the timeline

When the user asked for a change they can see (UI, layout, visuals), assign one
worker to capture screenshots and tell it, in its brief, to flag each
meaningful step on its own line of the post:

```
Screenshot: <absolute path> | what changed, at most 10 words
```

-   Save PNG, JPEG, or WebP files (at most 8 MiB, no spaces in filenames) under
    the run's scratch directory or the workspace; the pane refuses images from
    outside those boundaries.
-   Same screen, size, and theme each time, full window, no crops or diffs.
-   In restricted macOS workers, reuse a connected browser or a non-Chrome
    renderer. Avoid launching desktop Chrome or Chromium (even headless) and
    Playwright/Puppeteer cached `chrome-headless-shell`. Explicit external
    browser tests can run in an approved environment. If a browser crashes at
    startup or triggers an OS error dialog, stop retrying, tell the team on the
    board which launcher and environment failed so peers skip that launch too,
    and switch to another renderer or report the missing visual check.
-   Skip this for backend, infra, data, documentation, or research work.
