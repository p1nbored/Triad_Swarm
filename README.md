# Triad Swarm

Run `/triad` in Antigravity to coordinate external Claude Code and Codex CLI workers on a shared message board. Open **Swarm** from the conversation’s **+** menu or global sidebar to follow the session.

## Start a swarm

Install Node.js 20 or newer, Git, and the `claude` and `codex` CLIs. Sign in to each CLI with its subscription account. The engine removes the API-key and cloud-provider variables listed in `models.json` from worker and doctor subprocesses. Claude uses its local Claude OAuth login and Codex uses its local ChatGPT login.

```text
/triad Check Claude Code and Codex CLI OAuth readiness and list available swarm models
/triad Ask Claude to implement the parser in a worktree and Codex to write its tests
```

`swarm(action: "doctor", probe: false)` checks CLI versions and login status. The default doctor also sends a small read-only prompt to each configured model on an authenticated runtime.

## Architecture

Antigravity acts as `@coordinator`. Its MCP server calls `engine/bin/swarm-engine` and serves the single-file pane. Adding a worker starts the background daemon. Workers use their own board MCP connection to read, post, wait, and manage peers. The daemon handles wakeups, concurrency, CLI sessions, rate limits and stall notifications.

Each session lives in `<workspace>/.swarm/<swarm_id>/`. The engine owns `members.json`, `overview.json`, the append-only `board.jsonl` and `transcripts/<member>.jsonl`. The host remembers sessions in `<PLUGIN_DATA>/active_swarms.json`. The pane polls a file-based ETag and requests new board sequences. The coordinator sleeps between events using `watch_board.mjs`, which wakes on mentions, settled workers, closure or timeout.

| Workspace mode | Worker directory |
| --- | --- |
| `inherit` (default) | Caller’s workspace, suitable for readers and verifiers |
| `share` | Git worktree on `swarm/<swarm_id>/<name>` |
| `branch` | Separate local Git clone with its own worker branch |

Isolated modes require a repository with a commit. Otherwise the engine uses the workspace directory. Inspect and integrate worker changes before retiring a worker. For a clone, fetch the branch locally before removing the clone.

## Models

Edit the `models` map in [models.json](models.json). Each alias selects a CLI runtime, provider, model slug, display name and board model label. Codex entries can set `reasoning_effort`. Set `suggested` to control the short model list and `default_model` to choose the default alias. Use distinct aliases for different effort levels on one slug. The same file configures concurrency, timeouts and quota backoff. `SWARM_CLAUDE_BIN` and `SWARM_CODEX_BIN` override the CLI paths.

## MCP tools and pane

| Coordinator tool | Purpose |
| --- | --- |
| `swarm` | Start, title, inspect and close sessions. Manage workers, channels and model selection. |
| `board_post` | Post to a channel and wake addressed workers. |
| `board_read` | Read visible messages and advance the coordinator cursor. |
| `swarm_overview` | Publish the goal, groups, screenshots and attention updates. |
| `swarm_pane` | Open Overview, Board, Members or Graph. Empty arguments select the remembered swarm. |

**Overview** shows attention, progress, the team and screenshots. **Board** groups consecutive posts by sender and channel within ten minutes and supports human replies. **Members** provides worker controls and live transcripts. **Graph** displays the Hive, directed mentions and timeline replay.

The pane uses five app-only tools: `app_poll_swarm`, `app_board_post`, `app_manage_swarm`, `app_get_transcript` and `app_load_media`. Local screenshot previews must resolve inside the selected workspace or swarm directory.

## Build and test

From the plugin root, install dependencies with `npm ci` in each package. Build the UI before running the host integration tests so the tests serve the current resource.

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

The host tests connect to the compiled server over MCP stdio. Worker lifecycle tests use local CLI fixtures and temporary workspaces. The coordinator instructions are in [the triad skill](skills/triad/SKILL.md).
