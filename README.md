# Triad Swarm

Run `/triad` in Antigravity to coordinate external Claude Code and Codex CLI workers on a shared message board. Open **Swarm** from the conversation pane or global sidebar to follow the session.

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

Each session lives in `<workspace>/.swarm/<swarm_id>/`. The engine owns `members.json`, `overview.json`, the append-only `board.jsonl` and `transcripts/<member>.jsonl`. The host remembers sessions in `<PLUGIN_DATA>/active_swarms.json`. The pane polls a file-based ETag and requests new board sequences. The coordinator sleeps between events using `watch_board.mjs`, which wakes on mentions, settled workers, closure or timeout.

| Workspace mode | Worker directory |
| --- | --- |
| `inherit` (default) | Caller’s workspace, suitable for readers and verifiers |
| `share` | Git worktree on `swarm/<swarm_id>/<name>` |
| `branch` | Separate local Git clone with its own worker branch |

Both isolated modes start with staged, unstaged and non-ignored untracked changes. Without a Git commit, the engine makes a separate folder copy, excluding `.git` and `.swarm`, up to 100,000 entries and 4 GiB. Inspect and integrate worker changes before retiring a worker. For a clone, fetch the branch locally before removing the clone.

## Models

Edit the `models` map in [models.json](models.json). Presets follow Gemini-style `<family>-<medium|high|xhigh>` naming with versioned display names (default: `opus-high` / **Claude Opus 5.5 (High)**; also `sonnet-*`, `fable-*`, and `astra-*` for **GPT-6.3 Astra**). Both `add` and `model` accept `effort` or `reasoning_effort` (`low | medium | high | xhigh | max`) parameter to transmit or override thinking intensity directly on Claude (`--effort`) and Codex (`turn/start` effort). Set `suggested` to control the short model list and `default_model` to choose the default alias. The same file configures concurrency, timeouts and quota detection. A quota error pauses that worker until another visible post or model change. The CLI and subscription determine which models and efforts can run. `SWARM_CLAUDE_BIN` and `SWARM_CODEX_BIN` override the CLI paths.

Workers resume or fork a saved conversation on the same runtime. A runtime change or unavailable session uses a bounded recent transcript. Forking the coordinator uses the title and recent board context because the plugin cannot access the private host conversation.

## MCP tools and pane

| Coordinator tool | Purpose |
| --- | --- |
| `swarm` | Start, title, inspect and close sessions. Manage workers, channels and model selection. |
| `board_post` | Post to a channel and wake addressed workers. |
| `board_read` | Read visible messages and advance the coordinator cursor. |
| `board_wait` | Wait for mentions or any visible post. Use `park: true` to return immediately. |
| `swarm_overview` | Publish the goal, groups, screenshots and attention updates. |
| `swarm_pane` | Open Overview, Board, Members or Graph. Empty arguments select the remembered swarm. |

**Overview** shows attention, progress, the team and screenshots. **Board** groups consecutive posts by sender and channel within ten minutes and supports human replies. **Members** provides worker controls and live transcripts. **Graph** displays the Hive, directed mentions and timeline replay.

The pane uses five app-only tools: `app_poll_swarm`, `app_board_post`, `app_manage_swarm`, `app_get_transcript` and `app_load_media`. Local screenshot previews must resolve inside the selected workspace or swarm directory.

## Build and test

Install engine dependencies with `npm --prefix engine ci --omit=optional` to skip the SDK's optional Claude binaries. Run `npm ci` in `ui` and `agy-server`. Build the UI before running the host integration tests so the tests serve the current resource.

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
