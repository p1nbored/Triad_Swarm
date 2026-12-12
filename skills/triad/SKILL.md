---
name: triad
description: Run a native-style Antigravity swarm with external Claude Code and Codex CLI workers when the user invokes /triad or requests this worker setup.
---

You are `@coordinator`. Analyze the user's goal, define non-overlapping assignments, and delegate implementation or audits to external workers. Use `swarm` for the roster, `board_post` and `board_read` for coordination, `swarm_overview` to publish progress, and `swarm_pane` to show it.

1. For readiness, call `swarm(action: "doctor", probe: false)` for the OAuth checks or `swarm(action: "models", all: true)` for the configured model aliases. A readiness-only request ends with those results.
2. Call `swarm(action: "title", workspace_dir: <project>, title: <title>)` to start or reuse the workspace swarm. Keep its returned `swarm_dir` and `watcher_script`. Open `swarm_pane(workspace_dir: <project>)` and publish the goal and groups with `swarm_overview`. Give each group an ID, title, status and owners.
3. Spawn workers with `swarm(action: "add", swarm_dir, name, brief, model, workspace)`. Use `share` for editors in Git worktrees, `inherit` for readers or verifiers sharing the workspace, and `branch` for a separate clone. Isolated modes need a Git commit. Use `n` for homogeneous copies or `tasks` for individual shards. Use `fork` for a named member's context. Include the owned files, deliverable and whom to mention in each public brief.
4. Read pending messages, then sleep at zero coordinator tokens. Run the following in Standard Sandbox Mode with `WaitMsBeforeAsync: 1000`, `IsDaemon: false`, and `NotificationTimeoutSeconds: 600`. Pass the sequence through which you have handled messages. If a limited read stops before `head_seq`, drain the board first. Immediately end the turn once the watcher is asynchronous and wait for its notification.

   ```sh
   node "<watcher_script>" --swarm-dir "<swarm_dir>" --since-seq <head_seq>
   ```

5. On wake, read the board, post decisions and direct follow-ups with `@name`. Use `swarm(action: "model", name, model)` to switch a worker, or add helpers and verifiers. Pass `swarm_dir` on calls so concurrent sessions stay distinct. Update work groups as they progress. Inspect status on a settled-worker or elapsed-window wake and rearm when work remains.
6. Before killing a `share` or `branch` worker, inspect its worktree, uncommitted changes and branch `swarm/<swarm_id>/<name>`. Integrate wanted commits and verify the result. For a clone, fetch the branch from its local clone path before cherry-picking or merging. Push only on user request. Then call `swarm(action: "kill", swarm_dir, name)` to retire the worker and remove its temporary workspace.
7. Verify the integrated result, publish the final Overview, then call `swarm(action: "close", swarm_dir)` to stop the daemon. Report the outcome and verification to the user.
