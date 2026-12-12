---
name: triad_pane
description: Coordinator guidance for the Overview of an active external Triad swarm. Read before briefing workers.
disable-slash-command: true
---

After adding workers, write a UTF-8 JSON plan of at most 64 KiB. Use the run directory returned as `board` by status and a temporary payload containing just the plan.

```sh
node "<plugin-root>/engine/dist/swarm-engine.cjs" plan --agent coordinator --swarm-dir "<board>" --payload-file "<payload.json>"
```

```json
{"goal":{"title":"Fix the split pane layout","line":"Keep controls usable in both themes"},"tasks":{"layout":"Align pane controls","check":"Verify both themes"},"threads":[{"id":"t-layout","title":"Pane controls","goal":"Keep both themes readable","tasks":["layout","check"]}]}
```

The helper validates and atomically publishes `plan.json`. Use a 4–8 word goal title and at most 12 words for its line. Put every task worker in exactly one of 1–6 outcome threads. Keep ids stable. Omit observers. Rewrite only for a changed goal, roster or assignment. The board supplies live progress, questions and blockers.

For visible changes, ask the worker for a full-window screenshot at meaningful steps. Keep size, screen and theme consistent. Save a PNG, JPEG or WebP within the run's scratch directory or workspace, at most 8 MiB. Avoid spaces in filenames. On its own line in the worker's post use `Screenshot: /absolute/path.png | what changed` with at most ten caption words. Skip screenshots for backend, documentation and research. An optional user-requested narrator view takes precedence.
