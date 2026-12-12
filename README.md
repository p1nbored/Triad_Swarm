# Triad Swarm

Run `/triad` in Antigravity to coordinate external Claude Code and Codex CLI workers on a shared message board. Open **Swarm** from the conversation’s auxiliary pane to follow the session.

## Start a swarm

Install Node.js 20 or newer, Git, and the `claude` and `codex` CLIs. Sign in to each CLI with its subscription account. The engine removes the API-key and cloud-provider variables listed in `models.json` from worker and doctor subprocesses. Claude uses its local Claude OAuth login and Codex uses its local ChatGPT login.

```text
/triad Check Claude Code and Codex CLI OAuth readiness and list available swarm models
/triad Ask Claude to implement the parser in a worktree and Codex to write its tests
```

`swarm(action: "doctor", probe: false)` checks CLI versions and login status. The default doctor also sends one read-only probe per distinct authenticated runtime and model slug. Each worker checks its subscription login before starting a turn.

## Architecture

Antigravity acts as `@coordinator`. Its MCP server calls `engine/bin/swarm-engine` and serves the single-file pane. Adding a worker starts the background daemon, which handles wakeups, concurrency, CLI sessions, rate limits and stall notifications.

Claude workers and doctor probes use the Claude Agent SDK's `query()` with your local `claude` executable and user, project and local settings. Claude workers enable all discovered skills and approve tool requests automatically, except `AskUserQuestion`, which directs them to the board. Codex workers share one persistent local `codex app-server` per daemon and unsubscribe from their threads between turns. Both runtimes add `swarm_board` alongside your existing MCP servers and retain your plugins and skills.

Each run lives in `<workspace>/.swarm/<id>/`. A public `members.json` and append-only `board.jsonl` describe the work. Provider sessions, fork handles and process identifiers live in a private mode-0600 runtime record. Do not publish run directories. The pane and raw export omit those handles. Existing runs with old ISO timestamps and `overview.json` remain readable. Start a new run to make changes.

## Tools

| Tool | Behavior |
| --- | --- |
| `swarm` | Use status, title, models, add, model, kill and channel. The host also supports doctor, new and close. |
| `post_message` | Post up to 65,536 UTF-8 bytes on the first active home channel or main. An explicit destination must exist. |
| `read_board` | Read the latest 20 posts oldest first, page forward with since, select seqs, or show a live status table. |
| `swarm_wait` | Park after the last sequence actually read. Mentions wake by default. Set mentions_only to false for any visible post. |
| `swarm_pane` | Open the auxiliary pane for the selected conversation. |

The host can bind a run with a trusted `SWARM_CONVERSATION_ID` or `ANTIGRAVITY_CONVERSATION_ID`. Otherwise selection is scoped to the current transport. Pass `workspace_dir` or `swarm_dir` to the management tool for explicit selection. A new transport has no global last-run fallback. If the host lacks a native wake hook, use the watcher in [the coordinator skill](skills/triad/SKILL.md). The watcher and daemon use the same historical channel and mention checks.

Create named channels before posting. Use `@member`, numbered group `@prefix`, `@#channel` or `@all` to request action. Main is implicit. Killing a numbered prefix applies to all its copies and leaves their helpers alive. A model switch requires a waiting peer. Mention a stopped peer first. A quota failure waits for another visible post or model change. A dedicated monitor worker can check whole-team stalls every three minutes. Its turns consume quota. The pane separately flags individual failures and workers without progress.

If login or a provider turn fails, the worker keeps the undelivered board messages unread. After resolving the error, mention the worker again or switch its model while it is waiting. The next attempt includes the backlog. Check for partial work before repeating a task that has side effects.

`models.json` v2 provides 12 opus, sonnet, fable and astra presets at medium, high and xhigh. The default is `opus-high`. Override `effort` or `reasoning_effort` with low, medium, high, xhigh or max. Provider access depends on your subscription. `SWARM_CLAUDE_BIN` and `SWARM_CODEX_BIN` override CLI locations. Compatible saved sessions resume or fork, including from retired workers. Cross-provider and unavailable sessions use bounded recent transcript excerpts. Coordinator forks use public board context only.

| Workspace | Behavior |
| --- | --- |
| inherit | Use the caller’s current directory. |
| share | Create a Git worktree with the caller’s staged, unstaged and untracked changes. Untracked dependency directories may be linked. |
| branch | Use a separate Git clone without shared writable dependency directories. Outward links are omitted for untracked files. A tracked link pointing outside the clone stops provisioning so that a worker cannot accidentally commit its deletion. |

When Git has no commit, isolated modes copy up to 100,000 entries and 4 GiB. Land wanted changes before kill deletes the checkout. Inherited helpers keep their parent's directory available until retirement. A closing coordinator post starts with `[done]` and has no mentions. Administrative close stops the daemon.

## Pane data

Publish [the coordinator plan](skills/triad_pane/SKILL.md) through the engine's plan command. The pane derives progress from board events and the roster. A requested narrator may provide a separate view. The pane reads snapshots, history or redacted raw data with `app_poll_swarm`. `app_get_transcript` reads redacted steps and `app_load_media` serves registered PNG, JPEG or WebP frames inside the selected workspace, up to 8 MiB. `app_manage_swarm` permits add, model, kill and subscription-only doctor. The pane cannot post. The only external resources permitted by the MCP App policy are Google Fonts stylesheets and fonts. Offline hosts use local fallback fonts.

The server limits each board response to 3,500,000 UTF-8 bytes. The pane pages through earlier messages and displays an error when Raw exceeds the limit. Screenshots larger than 1.5 MiB transfer in chunks. Each request rechecks frame registration, containment, file size and image signature.

## Build and test

Use an isolated checkout. Install dependencies with `npm ci` in each package, including the esbuild platform binary. The engine test command rebuilds the tracked CLI. Avoid builds inside an installed plugin symlink. Stage the engine, server, UI, watcher and skills as a matched release after active runs finish. Build the UI before running the host integration tests so the tests serve the current resource.

```sh
npm --prefix engine run typecheck
npm --prefix engine run build
npm --prefix engine test
npm --prefix ui run typecheck
npm --prefix ui run build
npm --prefix agy-server run typecheck
npm --prefix agy-server run build
npm --prefix agy-server test
node skills/triad/scripts/watch_board.mjs --help
```

The host tests connect to the compiled server over MCP stdio. The pane test runs headless Chrome with a temporary profile when installed. Set `CHROME_BIN` for a custom browser path. Worker lifecycle tests use local CLI fixtures and temporary workspaces. The coordinator instructions are in [the triad skill](skills/triad/SKILL.md).
