---
name: triad_pane
description: Planning guidance for the Overview of an active external Triad swarm. Read before briefing workers.
disable-slash-command: true
---

By default Antigravity (`@coordinator`) directs workers and owns the Overview plan. Leave this mode in place unless the user requests a lead. To delegate, choose **Members → External agents → Add agent → Lead** and a model, or use the host's add action with `role:"lead"`. The fixed `@lead` now directs workers, manages the plan and verifies results. Antigravity stays `@coordinator` and reports to the user, forwarding input to the lead. Only the host can appoint or retire the lead or close the run. Switch a waiting lead's model to retain its identity. Retiring the lead restores host control and allows a new appointment after cleanup.

Publish a UTF-8 plan up to 64 KiB via `swarm({action:"plan",plan})` on the lead's run-bound connection. If the host leads, use `swarm({action:"plan",swarm_dir:board,plan})`. A CLI alternative uses the exact caller's name (`lead` during delegation or `coordinator` for the host), the directory returned by status, and a temporary payload containing just the plan.

```sh
node "<plugin-root>/engine/dist/swarm-engine.cjs" plan --agent "<caller-name>" --swarm-dir "<board>" --payload-file "<payload.json>"
```

```json
{"goal":{"title":"Fix the split pane layout","line":"Keep controls usable in both themes"},"tasks":{"layout":"Align pane controls","check":"Verify both themes"},"threads":[{"id":"t-layout","title":"Pane controls","goal":"Keep both themes readable","tasks":["layout","check"]}]}
```

The helper validates and atomically publishes `plan.json`. Use a 4–8 word goal title and at most 12 words for its line. Put every task worker in exactly one of 1–6 outcome threads. Keep ids stable. Omit the host, the appointed lead and observers. With no task workers, a goal alone can use `tasks:{}` and `threads:[]`. Rewrite only for a changed goal, roster or assignment. The board supplies live progress, questions and blockers.

For visible changes, assign one worker to capture full-window screenshots at meaningful steps. In restricted macOS workers, reuse a connected browser or a non-Chrome renderer. Avoid launching desktop Chrome or Chromium, even headless, and the cached chrome-headless-shell from Playwright or Puppeteer. Explicit external browser tests can run in an approved environment. If a browser crashes at startup or triggers an OS error dialog, stop retries and tell the team which launcher and environment failed so peers also skip that launch. Use another available renderer or report the missing visual check. Keep size, screen and theme consistent. Save a PNG, JPEG or WebP within the run's scratch directory or workspace, at most 8 MiB. Avoid spaces in filenames. On its own line in the worker's post use `Screenshot: /absolute/path.png | what changed` with at most ten caption words. Skip screenshots for backend, documentation and research. An optional user-requested narrator view takes precedence.
