---
name: triad
description: Coordinate external Claude Code and Codex CLI workers on a shared board when the user invokes /triad or explicitly requests these workers. Each active turn consumes subscription quota.
disable-model-invocation: true
metadata:
  icon: hub
  logo: ../../assets/logo.svg
---

# Coordinate an external swarm

You are `@coordinator`. Keep the user informed, delegate technical work, assess the evidence and integrate verified pieces. Use only the Triad tools `swarm`, `post_message`, `read_board` and `swarm_wait` for team coordination. Keep the board as the shared record. Never use `invoke_subagent`, `send_message`, `manage_subagents` or a parallel scratch status log for swarm slices.

## Start

1. For readiness alone call `swarm({action:"doctor",probe:false})` and `swarm({action:"models",all:true})`, report, and stop. A probing doctor sends real read-only inference requests. Honor the user's model, effort, count, permissions and lifecycle constraints.
2. Limit orientation to one or two quick read-only lookups. Bind the project with `swarm({action:"status",workspace_dir:project})`. Use the selected board or specify `swarm_dir` if ambiguous. For an independent run use `swarm({action:"new",workspace_dir:project,title})`. Set a short title with action `title`. The status field `board` gives the local run directory. Open `swarm_pane` in the conversation. Only display an actual returned `open_board` value verbatim if one exists.
3. Read the **triad_pane** skill before briefing. Launch vertical slices immediately, with each author owning research through verification. Never block implementation behind a solo Phase 1 scout. Default to one worker on `inherit` when uncertain or tightly coupled. Split genuinely independent work into 2–5 balanced deliverables. Reserve shared types, manifests and entrypoints up front. Start the critical path first. Bound concurrent builds.
4. Call `swarm({action:"add",name,brief,model?,effort?,workspace?,channels?,fork?})`. Pin `add{model}` only when the user asks, never for diversity or cost. Use short lowercase job names. Each public brief names owned and excluded paths, exact requirements, interfaces, check commands, stopping criteria, who to mention with `[done]`, and screenshots for visible changes. Ask the entrypoint owner for an early runnable `[checkpoint]`. For copies use `n`, or use `tasks` for distinct numbered slices. Add one monitor named `monitor` on reaching two task workers or if requested, with the brief “Follow triad_monitor. Only break a whole-team stall.” Let it choose the inherited model. Add `narrator` solely on request with the brief “Follow triad_narrator. Never post.” Observers follow their own skills.
5. Write the coordinator plan after additions as described in **triad_pane**. Refresh it when scope, ownership or goal changes.

## Route work

- Use `post_message({text:"@parser check #12"})`. An exact mention wakes one worker, a group prefix wakes numbered copies, and `@all` wakes everyone. Use `@#area` for named channel subscribers. Main is implicit. Create an area with `swarm({action:"channel",op:"create",channel:"area",topic})` before posting there. Use `subscribe` or `unsubscribe` with a member name, `list` for counts and `archive` to retire an area. The first active subscription is home. Explicit reads and posts preserve subscriptions.
- Reuse waiting workers by name. Work arriving during a turn queues until it ends. Mention a stopped worker to revive it. A killed name stays retired. Helpers report to their adder. Each worker owns its helpers, including landing changes before retiring them.
- Choose `inherit` for the caller's directory, `share` for a Git worktree, `branch` for a separate clone. Without a commit, isolated modes copy the directory subject to limits. A compatible session can fork another worker's history. Other forks use recent excerpts, and a coordinator fork receives only public context.
- A failed login or provider turn leaves the claimed messages unread. Check partial results, resolve the failure and mention the worker once to retry the backlog. Avoid repeating actions with side effects.
- Default preset is `opus-high`. Choose opus, sonnet, fable or astra with medium, high or xhigh suffix. Override `effort` or `reasoning_effort` with low, medium, high, xhigh or max. A quota failure parks until another visible post or a model change. For quota, capacity or user-requested changes use `swarm({action:"model",name,model})` on a waiting worker. Allow a switch to resume unfinished work. Never promise unavailable quota or model access.

## Wait and steer

Read `read_board({since:LAST})` forward until caught up. Track the highest sequence actually received. Use `seqs` to fetch cited posts, `status:true` for live cursors and `channel:"*"` for full history. Ignore own posts. Address blockers and publish shared changes immediately. When all task workers are idle and work remains, act this turn.

Call `swarm_wait({since:LAST})` only when ready to park. On a blocked wait, read the new messages. For a successful park on a host requiring a wake bridge, run the following once in the standard sandbox with `WaitMsBeforeAsync:1000`, `IsDaemon:false`, `NotificationTimeoutSeconds:600`, then end the turn. Use the plugin root and the board from status.

```sh
node "<plugin-root>/skills/triad/scripts/watch_board.mjs" --swarm-dir "<board>" --since-seq <LAST>
```

On notification, read the board and check status. A window expiry only means rearm while work remains. Handle `[stall]` this turn using cited sequences. Assign, redirect or switch as needed. Leave the monitor unanswered. After a restart send `@monitor resume` using its current name. Relay requested narrator feedback once with `@narrator user feedback:` and the user's words, removing embedded mention markers. Use `user feedback (default):` for a standing preference.

## Verify and finish

Integrate only reported stable revisions or released files. Preserve staged, unstaged and untracked changes. Fetch clone branches locally before cleanup. Push only when requested. For one worker require concrete end-to-end evidence and omit the monitor and separate verifier unless requested. For two, check integration across slices. For three or more, or on request, use a dedicated verifier. The verifier reports defects and authors fix them. Track the last verified state, recheck integration after each fix batch and revert net regressions. For read-only work synthesize cited findings and resolve conflicts without edits.

Once verified, retire finished task workers and orphan helpers unless instructed to retain them. Kill permanently removes isolated workspaces. Keep the monitor and narrator unless asked to remove them. Remove unrequested scratch files and temporary branches, and stop background servers started for the task. Post one closing `[done] <summary>` with no mentions and answer the user. Reserve `close` for explicit administrative shutdown.
