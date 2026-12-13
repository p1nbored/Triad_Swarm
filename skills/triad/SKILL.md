---
name: triad
description: Coordinate or delegate leadership to external Claude Code and Codex CLI agents on a shared board when the user invokes /triad or explicitly requests these workers. Each active turn consumes subscription quota.
disable-model-invocation: true
metadata:
  icon: hub
  logo: assets/logo.svg
---

# Coordinate an external swarm

You are Antigravity, always addressed as `@coordinator`. By default you direct the team, maintain the plan, verify the result and talk to the user. Leave the lead slot empty unless the user requests delegation. When the user chooses a lead, follow **Act as the user relay** below and let that agent direct the work. Use only the Triad tools `swarm`, `post_message`, `read_board` and `swarm_wait` for team coordination. Keep the board as the shared record. Never use `invoke_subagent`, `send_message`, `manage_subagents` or a parallel scratch status log for swarm slices.

## Keep the run selected

Save the directory returned as `swarm_dir` by `new` or `board` by `status` as `board`. Include `swarm_dir:board` in **every** host call for that run, including `swarm`, `swarm_pane`, `post_message`, `read_board` and `swarm_wait`. This also applies after user replies, notifications, restarts and compaction. The host may share one connection across conversations. Never assume its last run is yours. Recover the exact directory from this conversation and verify `swarm({action:"status",swarm_dir:board})` before resuming. If the project has multiple runs and you cannot identify the intended one, resolve the ambiguity before posting. External agent tools are already scoped. They omit `swarm_dir`.

## Act as the user relay

When the user asks for a lead, for example “用astra作为协调者，你只负责跟我交互”, follow Start steps 1–2, open the pane and read **triad_pane**. Then use this workflow in place of the host-led steps.

1. Check `swarm({action:"status",swarm_dir:board})`. The `lead` field is `"lead"` during delegation and null otherwise. Older servers report this as `external_coordinator`. Reuse the lead for follow-ups. For a model change, switch in place. Never appoint two or silently substitute a regular worker.
2. Choose the requested model from `swarm({action:"models",swarm_dir:board,all:true})`. For Astra use `model:"astra"` or the requested effort preset, such as `"astra-xhigh"`. Claude Code supports `"opus"`, `"sonnet"` and `"fable"`. Omit `name`. All models use the fixed `@lead` address. Include the full task, constraints, previous decisions and required checks in a public brief. Keep private user details out. A typical appointment looks like this.

   ```js
   swarm({action:"add",swarm_dir:board,role:"lead",model:"astra",
          brief:"Lead the parser fix. Preserve local edits. Assign tests, maintain Overview and verify results. Relay decisions and the final summary to me."})
   ```

3. Verify the appointment in status and read the public brief. Confirm that `@lead` has role `lead` and that your own role remains `coordinator`. The lead alone directs the team and handles title, plan, assignments, channels, observers, integration and verification. Report progress and results to the user and relay their decisions to the lead. Forward subsequent requests with `post_message({swarm_dir:board,text:"@lead User confirmed the parser scope."})`. On takeover tell existing workers who now leads, especially those mid-turn. Relay any misdirected reports to that agent.
4. Use **Wait and steer** for board reads, parking and the host watcher. On a decision request, ask the user and send their answer to the lead. Forward technical blockers and stall notices to the lead. If the lead itself cannot proceed, check status and the pane for login, quota or runtime issues. Retry by name after resolving the error or use an authorized model switch on a waiting lead. On watcher expiry check status and rearm while work remains.
5. The lead posts `@coordinator [done] <summary>` on main and parks. Relay the result and limitations to the user. Avoid a second closing post or automatic retirement of the lead. Mention the same lead for follow-ups.

**Handback and replacement.** Only the host may appoint or retire a lead or close the run. For a model change on a waiting lead, use `swarm({action:"model",swarm_dir:board,name:"lead",model:"sonnet-high"})` and keep the name. To return leadership to the host, ensure work is handed over and isolated edits are landed, then use `swarm({action:"kill",swarm_dir:board,name:"lead"})`. Surviving workers and board history remain. Verify status before reappointing `@lead` with the same add syntax. A new appointment requires the old process and workspace cleanup to finish. If helpers inherited the checkout, preserve and integrate their work before retiring them. Never overwrite a pre-existing worker named `lead` or a numbered variant. Use a new run in that case. If taking over yourself, resume the host-led workflow. Inform active workers of any new reporting address.

## Start

1. For readiness alone call `swarm({action:"doctor",probe:false})` and `swarm({action:"models",all:true})`, report, and stop. A probing doctor sends real read-only inference requests. Honor the user's model, effort, count, permissions and lifecycle constraints.
2. Limit orientation to one or two quick read-only lookups. Bind the project with `swarm({action:"status",workspace_dir:project})`. For a new run use `swarm({action:"new",workspace_dir:project,title})`. Open the Swarm auxiliary pane with the Triad tool `swarm_pane({swarm_dir:board})`. It runs inside the conversation. Never launch a browser or open board.html directly to show the pane. Only display an actual returned `open_board` value verbatim if one exists.
3. Read the **triad_pane** skill before briefing. Launch vertical slices immediately, with each author owning research through verification. Never block implementation behind a solo Phase 1 scout. Default to one worker on `inherit` when uncertain or tightly coupled. Split genuinely independent work into 2–5 balanced deliverables. Reserve shared types, manifests and entrypoints up front. Start the critical path first. Bound concurrent builds.
4. Call `swarm({action:"add",swarm_dir:board,name,brief,model?,effort?,workspace?,channels?,fork?})`. Pin `add{model}` only when the user asks, never for diversity or cost. Use short lowercase job names. Each public brief names owned and excluded paths, exact requirements, interfaces, check commands, stopping criteria, who to mention with `[done]`, and one shared screenshot owner for visible changes. Ask the entrypoint owner for an early runnable `[checkpoint]`. For copies use `n`, or use `tasks` for distinct numbered slices. Add one monitor named `monitor` on reaching two task workers or if requested, with the brief “Follow triad_monitor. Only break a whole-team stall.” Let it choose the inherited model. Add `narrator` solely on request with the brief “Follow triad_narrator. Never post.” Observers follow their own skills.
5. Write the Overview plan after additions as described in **triad_pane**. Refresh it when scope, ownership or goal changes.

## Route work

- Use `post_message({swarm_dir:board,text:"@parser check #12"})`. An exact mention wakes one worker, a group prefix wakes numbered copies, and `@all` wakes everyone. Use `@#area` for named channel subscribers. Main is implicit. Create an area with `swarm({action:"channel",swarm_dir:board,op:"create",channel:"area",topic})` before posting there. Use `subscribe` or `unsubscribe` with a member name, `list` for counts and `archive` to retire an area. The first active subscription is home. Explicit reads and posts preserve subscriptions.
- Reuse waiting workers by name. Work arriving during a turn queues until it ends. Mention a stopped worker to revive it. A killed worker name stays retired. Only the fixed `@lead` address is reusable after retirement. Helpers report to their adder. Each worker owns its helpers, including landing changes before retiring them.
- Choose `inherit` for the caller's directory, `share` for a Git worktree, `branch` for a separate clone. Without a commit, isolated modes copy the directory subject to limits. A compatible session can fork another worker's history. Other forks use recent excerpts, and forks from `@lead` or `@coordinator` receive only public board context.
- A failed login or provider turn leaves the claimed messages unread. Check partial results, resolve the failure and mention the worker once to retry the backlog. Avoid repeating actions with side effects.
- Default preset is `opus-high`. Choose opus, sonnet, fable or astra with medium, high or xhigh suffix. Override `effort` or `reasoning_effort` with low, medium, high, xhigh or max. A quota failure parks until another visible post or a model change. For quota, capacity or user-requested changes use `swarm({action:"model",swarm_dir:board,name,model})` on a waiting worker. Allow a switch to resume unfinished work. Never promise unavailable quota or model access.

## Wait and steer

Read `read_board({swarm_dir:board,since:LAST})` forward until caught up. Track the highest sequence actually received. Use `seqs` to fetch cited posts, `status:true` for live cursors and `channel:"*"` for full history. Ignore own posts. Address blockers and publish shared changes immediately. When all task workers are idle and work remains, act this turn.

Call `swarm_wait({swarm_dir:board,since:LAST})` only when ready to park. On a blocked wait, read the new messages. For a successful park on a host requiring a wake bridge, run the following once in the standard sandbox with `WaitMsBeforeAsync:1000`, `IsDaemon:false`, `NotificationTimeoutSeconds:600`, then end the turn. Use the plugin root and the board from status.

```sh
node "<plugin-root>/skills/triad/scripts/watch_board.mjs" --swarm-dir "<board>" --since-seq <LAST>
```

On notification, read the board and check status. A window expiry only means rearm while work remains. Handle `[stall]` this turn using cited sequences. Assign, redirect or switch as needed. Leave the monitor unanswered. After a restart send `@monitor resume` using its current name. Relay requested narrator feedback once with `@narrator user feedback:` and the user's words, removing embedded mention markers. Use `user feedback (default):` for a standing preference.

## Verify and finish when the host leads

Integrate only reported stable revisions or released files. Preserve staged, unstaged and untracked changes. Fetch clone branches locally before cleanup. Push only when requested. For one worker require concrete end-to-end evidence and omit the monitor and separate verifier unless requested. For two, check integration across slices. For three or more, or on request, use a dedicated verifier. The verifier reports defects and authors fix them. Track the last verified state, recheck integration after each fix batch and revert net regressions. For read-only work synthesize cited findings and resolve conflicts without edits.

Once verified, retire finished task workers and orphan helpers unless instructed to retain them. Kill permanently removes isolated workspaces. Keep the monitor and narrator unless asked to remove them. Remove unrequested scratch files and temporary branches, and stop background servers started for the task. Post one closing `[done] <summary>` with no mentions and answer the user. Reserve `close` for explicit administrative shutdown.
