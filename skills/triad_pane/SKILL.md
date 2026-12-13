---
name: triad_pane
description: Coordinator guidance for the Overview of an active external Triad swarm. Read before briefing workers.
disable-slash-command: true
---

The active coordinator owns the Overview plan. With `@lead` appointed, Antigravity relays user messages and leaves plan updates to the lead. From **Members → External agents → Add agent**, choose **Coordinator** and a model when adding an external coordinator. Its fixed name is `lead`. Only one can be active. Switch a waiting lead's model to retain its name. Retiring the lead hands control back to Antigravity and allows a fresh appointment after cleanup.

Publish a UTF-8 plan up to 64 KiB via `swarm({action:"plan",plan})` on the external coordinator's run-bound connection. If the host leads, use `swarm({action:"plan",swarm_dir:board,plan})`. A CLI alternative uses the exact caller's name (`lead` for any external coordinator or `coordinator` for the host), the directory returned by status, and a temporary payload containing just the plan.

```sh
node "<plugin-root>/engine/dist/swarm-engine.cjs" plan --agent "<caller-name>" --swarm-dir "<board>" --payload-file "<payload.json>"
```

```json
{"goal":{"title":"Fix the split pane layout","line":"Keep controls usable in both themes"},"tasks":{"layout":"Align pane controls","check":"Verify both themes"},"threads":[{"id":"t-layout","title":"Pane controls","goal":"Keep both themes readable","tasks":["layout","check"]}]}
```

The helper validates and atomically publishes `plan.json`. Use a 4–8 word goal title and at most 12 words for its line. Put every task worker in exactly one of 1–6 outcome threads. Keep ids stable. Omit both coordinators and the observers. With no task workers, a goal alone can use `tasks:{}` and `threads:[]`. Rewrite only for a changed goal, roster or assignment. The board supplies live progress, questions and blockers.

For visible changes, assign one worker to capture full-window screenshots at meaningful steps. In restricted macOS workers, reuse a connected browser or a non-Chrome renderer. Avoid launching desktop Chrome or Chromium, even headless, and the cached chrome-headless-shell from Playwright or Puppeteer. Explicit external browser tests can run in an approved environment. If a browser crashes at startup or triggers an OS error dialog, stop retries and tell the team which launcher and environment failed so peers also skip that launch. Use another available renderer or report the missing visual check. Keep size, screen and theme consistent. Save a PNG, JPEG or WebP within the run's scratch directory or workspace, at most 8 MiB. Avoid spaces in filenames. On its own line in the worker's post use `Screenshot: /absolute/path.png | what changed` with at most ten caption words. Skip screenshots for backend, documentation and research. An optional user-requested narrator view takes precedence.
