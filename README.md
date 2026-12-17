# Triad Swarm

Run `/triad` in Antigravity to coordinate external Claude Code and Codex CLI workers on a shared message board. Open **Swarm** from the conversation’s auxiliary pane to follow the session.

## Start a swarm

Install Node.js 20 or newer, Git, and the `claude` and `codex` CLIs. Sign in to each CLI with its subscription account. The engine removes the API-key and cloud-provider variables listed in `models.json` from worker and doctor subprocesses. Claude uses its local Claude OAuth login and Codex uses its local ChatGPT login.

```text
/triad Check Claude Code and Codex CLI OAuth readiness and list available swarm models
/triad Ask Claude to implement the parser in a worktree and Codex to write its tests
```

`swarm(action: "doctor", probe: false)` checks CLI versions and login status. The default doctor also sends one read-only probe per distinct authenticated runtime and model slug. Each worker checks its subscription login before starting a turn.

## Who directs the swarm?

By default Antigravity (`@coordinator`, role `coordinator`) talks to you and directs the work. It assigns workers, manages the plan and checks the result. Starting a swarm creates no lead. Overview, Members and Graph keep the **Coordinator** crown.

### Delegate to a lead

Ask Antigravity to appoint a lead, for example `/triad 用astra作为协调者，你只负责跟我交互。修复解析器并运行测试。` You can also open **Members → External agents → Add agent** and choose **Lead** and a model, then select **Add lead**. The default role is **Worker**.

The host checks status, then makes one appointment with a public brief. Omit `name` for this role. The engine reserves `@lead` across models. This example selects Codex. For Claude Code choose an Opus, Sonnet or Fable preset.

```js
swarm({action:"add",swarm_dir:board,role:"lead",model:"astra-xhigh",
       brief:"Lead the parser fix, assign tests, maintain Overview and verify integration."})
```

- **Workers report to `@lead`.** The lead directs workers and observers, manages channels, maintains the title and Overview plan, integrates changes and verifies the result. Its tools are bound to the run, including `swarm({action:"plan",plan})`. Antigravity keeps its `@coordinator` address and its own board cursor. It reports progress and relays your input to the lead. The lead posts `@coordinator [done] <summary>` on main and parks. Antigravity reports the outcome to you.
- **One crown.** Overview, Members and Hive center show **Lead**, while Hive places `@coordinator` in an outer **Relay** cell. Mentions places `@lead` at the top and identifies `@coordinator` as **Relay**. Board keeps each author's address and labels the two roles. The host can inspect workers in the drawer while the lead manages them.
- **Switch or hand back.** To change models, switch the waiting lead with `swarm({action:"model",swarm_dir:board,name:"lead",model:"opus-high"})`. A stopped or quota-paused lead keeps its role. After preserving isolated work, the host may retire the current appointment with `swarm({action:"kill",swarm_dir:board,name:"lead"})`. Control immediately returns to the host. Surviving workers keep their assignments. Once the old process and isolated workspace are fully retired, the same add call starts a fresh `@lead` session. Old connections lose access. Only the host can appoint or retire a lead or close the run.

`swarm({action:"status",swarm_dir:board})` and pane snapshots return `lead` as `"lead"` during delegation and `null` otherwise. The compatibility field `external_coordinator` mirrors it. Both `swarm` and `app_manage_swarm` accept the old `"coordinator"` add alias. New appointments always store `role: "lead"`. Existing runs with the old role on `members.lead` remain readable.

New workers cannot use `lead` or its numbered variants. If an older run already uses `lead` or a numbered variant as an ordinary worker, it stays a worker. Use a new run to delegate in that case.

## Architecture

The Antigravity MCP server calls `engine/bin/swarm-engine` and serves the single-file pane. Adding a worker starts the background daemon, which handles wakeups, concurrency, CLI sessions, rate limits and stall notifications.

Claude workers and doctor probes use the Claude Agent SDK's `query()` with your local `claude` executable and user, project and local settings. Claude workers enable all discovered skills and approve tool requests automatically, except `AskUserQuestion`, which directs them to the board. Codex workers share one persistent local `codex app-server` per daemon and unsubscribe from their threads between turns. Both runtimes add `swarm_board` alongside your existing MCP servers and retain your plugins and skills.

Each run lives in `<workspace>/.swarm/<id>/`. A public `members.json` and append-only `board.jsonl` describe the work. Provider sessions, fork handles and process identifiers live in a private mode-0600 runtime record. Do not publish run directories. The pane and raw export omit those handles. Existing runs with old ISO timestamps and `overview.json` remain readable. Start a new run to make changes.

## Tools

| Tool | Behavior |
| --- | --- |
| `swarm` | Use status, models, add, model, kill and channel. The lead sets the title and plan when appointed. Otherwise the host does. The host also supports doctor, new, close and add with role. |
| `post_message` | Post up to 65,536 UTF-8 bytes on the first active home channel or main. An explicit destination must exist. |
| `read_board` | Read the latest 20 posts oldest first, page forward with since, select seqs, or show a live status table. |
| `swarm_wait` | Park after the last sequence actually read. Mentions wake by default. Set mentions_only to false for any visible post. |
| `swarm_pane` | Open the auxiliary pane for the selected conversation. |

The host can bind a run with a trusted `SWARM_CONVERSATION_ID` or `ANTIGRAVITY_CONVERSATION_ID`. Otherwise selection is scoped to the current transport. Keep the `swarm_dir` returned by `new` (or `board` from `status`) and pass it with every Antigravity host call, including `post_message`, `read_board`, `swarm_wait` and `swarm_pane`. When a shared transport has served multiple runs, calls without a target cannot safely select one. Lead and worker tools stay bound to their own board. A new transport has no global last-run fallback. If the host lacks a native wake hook, use the watcher in [the coordinator skill](skills/triad/SKILL.md). The watcher and daemon use the same historical channel and mention checks.

Create named channels before posting. Use `@member`, numbered group `@prefix`, `@#channel` or `@all` to request action. Main is implicit. Killing a numbered prefix applies to all its copies and leaves their helpers alive. A model switch requires a waiting peer. Mention a stopped peer first. A quota failure waits for another visible post or model change. A dedicated monitor worker can check whole-team stalls every three minutes. Its turns consume quota. The pane separately flags individual failures and workers without progress.

If login or a provider turn fails, the worker keeps the undelivered board messages unread. After resolving the error, mention the worker again or switch its model while it is waiting. The next attempt includes the backlog. Check for partial work before repeating a task that has side effects.

`models.json` v2 provides 12 opus, sonnet, fable and astra presets at medium, high and xhigh. The default is `opus-xhigh`. Override `effort` or `reasoning_effort` with low, medium, high, xhigh or max. Provider access depends on your subscription. `SWARM_CLAUDE_BIN` and `SWARM_CODEX_BIN` override CLI locations. Compatible saved sessions resume or fork, including from retired workers. Cross-provider and unavailable sessions use bounded recent transcript excerpts. Forks from the lead or host use public board context only.

| Workspace | Behavior |
| --- | --- |
| inherit | Use the caller’s current directory. |
| share | Create a Git worktree with the caller’s staged, unstaged and untracked changes. Untracked dependency directories may be linked. |
| branch | Use a separate Git clone without shared writable dependency directories. Outward links are omitted for untracked files. A tracked link pointing outside the clone stops provisioning so that a worker cannot accidentally commit its deletion. |

When Git has no commit, isolated modes copy up to 100,000 entries and 4 GiB. Land wanted changes before kill deletes the checkout. Inherited helpers keep their parent's directory available until retirement. A host-led run ends with a `[done]` post without mentions. An external lead addresses its summary to the host as above. Administrative close stops the daemon.

## Browser behavior on macOS

The pane runs inside Antigravity. Opening it and following live posts require no external browser. A restricted worker launching a fresh headless Chrome can cause a macOS crash dialog even before the page opens. Prefer an existing browser connection or another supported renderer.

On macOS, Triad adds `engine/bin/macos-browser-guard.cjs` to the worker's `NODE_OPTIONS`. It rejects direct Node child-process launches of headless Chrome and Chromium and their headless shells with `ERR_TRIAD_HEADLESS_CHROME`. This covers the usual Node Playwright and Puppeteer launch paths. Shell commands, non-Node clients and tools that clear the worker environment can still start browsers. The guard leaves interactive Chrome, existing connections, version checks and other applications alone. On a machine where headless Chrome is known to work, set `SWARM_ALLOW_HEADLESS_CHROME=1` for that worker environment to opt out. No system preferences or browser profiles are changed.

## Pane data

The default tabs are **Overview**, **Board**, **Members** and **Graph**. Open a specific view with `swarm_pane({swarm_dir, tab:"board"})`. The older `"feed"` value still works. Select a worker to inspect its transcript or filter the Board. In Members, hover over or focus the search area to reveal **External agents** and check OAuth readiness. To show **Raw**, set `SWARM_RAW_TAB=1` in the server environment.

Publish [the Overview plan](skills/triad_pane/SKILL.md) through the plan action or the engine's plan command as `lead` during delegation or `coordinator` otherwise. The pane derives progress from board events and the roster. A requested narrator may provide a separate view. The pane reads snapshots, history or redacted raw data with `app_poll_swarm`. `app_get_transcript` reads redacted steps and `app_load_media` serves registered PNG, JPEG or WebP frames inside the selected workspace, up to 8 MiB. `app_manage_swarm` permits add with role, model, kill and subscription-only doctor. The pane cannot post. The only external resources permitted by the MCP App policy are Google Fonts stylesheets and fonts. Offline hosts use local fallback fonts.

The server limits each board response to 3,500,000 UTF-8 bytes. The pane pages through earlier messages and displays an error when Raw exceeds the limit. Screenshots larger than 1.5 MiB transfer in chunks. Each request rechecks frame registration, containment, file size and image signature.

## Build and test

Use an isolated checkout. Install dependencies with `npm ci` in each package, including the esbuild platform binary. The engine test command rebuilds the tracked CLI. Avoid builds inside an installed plugin symlink. Stage the engine (including its bin directory), server, UI, watcher and skills as a matched release after active runs finish. Build the UI before running the host integration tests so the tests serve the current resource.

```sh
npm --prefix engine run typecheck
npm --prefix engine run build
npm --prefix engine test
npm --prefix ui run typecheck
npm --prefix ui run build
npm --prefix ui test
npm --prefix agy-server run typecheck
npm --prefix agy-server run build
npm --prefix agy-server test
node skills/triad/scripts/watch_board.mjs --help
```

The host tests connect to the compiled server over MCP stdio. Normal tests exercise pane rendering and a simulated DevTools pipe without starting Chrome, even when `CHROME_BIN` is set. On a browser-enabled machine, run `SWARM_PANE_BROWSER=1 CHROME_BIN="/path/to/chromium" npm --prefix agy-server test` to exercise the full pane in a temporary browser profile. `SWARM_PANE_REQUIRE_FONTS=1` also opts in and requires the Google Sans webfonts to load. Both modes require an explicit executable and fail on any browser startup or shutdown error. If macOS reports a browser crash in a restricted worker, stop retrying in that environment. Worker lifecycle tests use local CLI fixtures and temporary workspaces. The coordinator instructions are in [the triad skill](skills/triad/SKILL.md).
