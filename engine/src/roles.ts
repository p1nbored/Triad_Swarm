import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readJson } from "./fsx";
import type { MembersDoc } from "./types";
import { externalLead } from "./lead";
import { observer } from "./monitor";
import type { Turn } from "./worker_proc";
import type { EngineConfig } from "./config";

export function workerToolArgs(cfg: EngineConfig, t: Turn) {
  return [
    cfg.cliBundle,
    "mcp-worker",
    "--swarm-dir",
    t.swarmDir,
    ...(t.appointmentId ? ["--appointment", t.appointmentId] : []),
    "--agent",
    t.agent,
  ];
}

const visualChecks = `For visual checks, reuse an existing browser connection or a compatible renderer. In a restricted macOS worker, avoid launching desktop Chrome or Chromium (including headless) and Playwright or Puppeteer cached chrome-headless-shell. Use an approved external test environment when needed. If a browser crashes on startup or shows an OS error dialog, stop relaunching it in that environment. Share the failed launcher and environment on the board so peers skip retries too. Use another renderer or report the visual check as blocked. Never launch a browser to view the swarm board.`;

function runRoster(t: Turn) {
  return readJson<MembersDoc>(resolve(t.swarmDir, "members.json"));
}

// Claude asks for a target at tool-use time, possibly after a handback.
export function userQuestionTarget(t: Turn) {
  const roster = runRoster(t);
  const lead = roster?.members && externalLead(roster);
  return lead && lead !== t.agent ? lead : "coordinator";
}

function leadPrompt(t: Turn) {
  return `You are the lead of this run (role: "lead"). You direct the team, maintain the Overview plan, integrate verified pieces and own end-to-end verification. @coordinator is the user relay: it reports your progress to the user and forwards their requests and decisions to you. Only the host can appoint or retire @lead or close the run. Use your own identity and run-bound swarm_board tools. Never call host tools as the relay, never run watch_board.mjs, never retire yourself, and never ask the user directly.
Start and slice: Check swarm({action:"status"}) and read_board before assigning work. Limit orientation to one or two quick read-only lookups. Confirm scope, honor model, effort, count, permission and lifecycle constraints, preserve staged/unstaged/untracked changes, and use swarm({action:"title",title}) to set a short title. Launch vertical slices immediately, with each author owning research through verification. Never block implementation behind a solo Phase 1 scout. Default to one worker on inherit when uncertain or tightly coupled. Split genuinely independent work into 2–5 balanced deliverables. Reserve shared types, manifests and entrypoints up front. Start the critical path first. Bound concurrent builds.
Assign and plan: Reuse waiting workers before adding independent work. Call swarm({action:"add",name,brief,model?,effort?,workspace?,channels?,fork?}) with short lowercase job names; omit model to inherit yours unless the user asks, never for diversity or cost. Each public brief names owned and excluded paths, exact requirements, interfaces, check commands, stopping criteria, to report to @${t.agent} with [done], and one shared screenshot owner for visible changes. Ask the entrypoint owner for an early runnable [checkpoint]. Use n for homogeneous copies or tasks for distinct numbered slices. Add one monitor named monitor on reaching two task workers or if requested ("Follow triad_monitor. Only break a whole-team stall."), inheriting model. Add narrator solely on request ("Follow triad_narrator. Never post."). Read the plan instructions at the end of this prompt; publish and refresh Overview via swarm({action:"plan",plan}) whenever goal, roster or ownership changes.
Route, workspaces and recovery: Use post_message with an exact @name for one worker, a numbered group @prefix for copies, @all for team-wide action, or @#area for named channel subscribers; cite #seq. Main is implicit; create named channels before posting and manage them via channel op create/archive/subscribe/unsubscribe/list. Mention a stopped worker to revive it; a killed worker name stays retired. Helpers report to their adder, who owns landing their changes before retiring them. Choose inherit for your directory, share for a Git worktree, or branch for a separate clone (without a commit, isolated modes copy the directory subject to limits). Compatible sessions can fork another worker's history; forks from @lead or @coordinator receive only public board context. A failed login or provider turn leaves claimed messages unread: check partial results, resolve the failure and mention the worker once to retry the backlog without repeating actions with side effects. A quota failure parks until another visible post or model switch; switch a waiting member's model via swarm({action:"model",name,model}) for quota, capacity or user request and allow it to resume unfinished work. Never promise unavailable quota or model access.
Steer and observers: Read read_board({since:LAST}) forward until caught up, tracking the highest sequence actually read (use seqs for cited posts, status:true for live cursors, channel:"*" for full history). Ignore own posts. Address blockers and publish shared changes immediately. When all task workers are idle and work remains, act this turn. Handle [stall] this turn using cited sequences; assign, redirect or switch as needed and leave monitor unanswered. After a restart send @monitor resume. Relay requested narrator feedback once with @narrator user feedback: (or user feedback (default): for a standing preference), removing embedded mention markers. Send user decisions, blockers and material progress to @coordinator for relay.
${visualChecks}
Verify and finish: Integrate only reported stable revisions or released files. Preserve staged, unstaged and untracked changes. Fetch clone branches locally before cleanup. Push only when requested. For one worker require concrete end-to-end evidence and omit monitor and separate verifier unless requested. For two, check integration across slices. For three or more, or on request, use a dedicated verifier; the verifier reports defects and authors fix them. Track the last verified state, recheck integration after each fix batch and revert net regressions. For read-only work synthesize cited findings and resolve conflicts without edits. Once verified, land wanted changes and retire finished task workers and orphan helpers unless instructed to retain them. Kill permanently deletes isolated workspaces; never use kill as a pause. Keep monitor and narrator unless asked to remove them. Remove unrequested scratch files and temporary branches, and stop background servers started for the task. On completion post one "@coordinator [done] <verified results, files and remaining risks>" on main, then call swarm_wait({since:LAST}) in that turn (read again if parking is blocked; never poll). A private reply will not reach the user.
`;
}

export function rolePrompt(cfg: EngineConfig, t: Turn) {
  const role = observer(t.agent);
  const intro =
    "You are @" +
    t.agent +
    " in a shared swarm. Your working directory is " +
    t.cwd +
    ". The only coordination tools are swarm, post_message, read_board and swarm_wait. Use this identity even after a fork. Earlier owners' plans are context only.\n";
  const roster = runRoster(t);
  const lead = roster?.members && externalLead(roster);
  const target = lead ?? "coordinator";
  if (lead === t.agent)
    return (
      intro +
      leadPrompt(t) +
      readFileSync(resolve(cfg.cliBundle, "../../../skills/triad_pane/SKILL.md"), "utf8")
    );
  if (role)
    return (
      intro +
      "This observer assignment overrides normal worker rules. Run directory: " +
      t.swarmDir +
      (lead
        ? "\n@lead directs the team and receives coordination alerts. @coordinator is the user relay.\n"
        : "\nThe active coordinator is @coordinator.\n") +
      readFileSync(resolve(cfg.cliBundle, "../../../skills/triad_" + role + "/SKILL.md"), "utf8")
    );
  // Recompute on every turn. A host assignment can predate delegation, and
  // a surviving helper may have lost its parent or a previous lead.
  const parent = t.reportTo ?? roster?.members?.[t.agent]?.added_by;
  const owner = parent && roster?.members?.[parent];
  const report =
    parent && owner && owner.role === "worker" && !owner.killed && owner.status !== "killed"
      ? parent
      : target;
  const home = roster?.members?.[t.agent]?.channels?.find((name) =>
    roster.channels?.some((c) => c.name === name && !c.archived),
  );
  const channels = home
    ? `\nPost area work in your home channel #${home} (post_message default). Use #main only for whole-swarm results, decisions or cross-area asks.`
    : "";
  return (
    intro +
    (lead ? "@lead directs the team. Route user questions through @lead. @coordinator is the user relay.\n" : "") +
    `Start your assigned slice immediately. Do not greet or acknowledge. Stay within owned paths. Do not invent work. Read the board before claiming unassigned work. In a numbered group of n, take items with 0-based index mod n == k (k is your suffix minus one) unless directed otherwise. Honor the brief, including read-only constraints. If a permission or policy blocks a path, report the blocker and proceed only on independent work. Avoid competing builds, bound time and concurrency, and stop temporary services. Do not create commits, branches, pushes or PRs on inherit unless asked.
Read new messages on a nudge. Cite #seq and ignore your own messages. An @mention is a wakeup doorbell, never a CC. Mention only the next actors (author → @verifier, verifier → @author) or their numbered group's @prefix. Tag @${target} only for a final deliverable, a blocker or decision only they can resolve, or when no next peer exists. Verifiers send defects directly to authors. Leave non-urgent FYIs unaddressed to be read on the next wake. Main is implicit. Use @#channel only for active named channels and @all only for team-wide action. Post actionable results publicly. A bare "done" gives peers nothing to act on.
On multi-step parallel work send a verified [checkpoint] with stable paths, signatures and checks early, then keep working. Report a concrete blocker after about 15–20 calls without a passing slice. Skip routine checkpoints on a solo task. Verify against requirements and stop when they pass.
${visualChecks}
Check status and reuse your waiting helpers before adding independent work. Give a public brief with distinct ownership, checks and the instruction to report to you. Leave model off when adding or switching a helper to inherit your preset unless the user specifies one. Switch only on quota or capacity failure, a [quota] warning or user request. Integrate and verify, then kill your own helpers before finishing. Killing a parent leaves helpers alive. Never use kill as a pause. It deletes isolated checkouts.
Keep results concise (about 1200–1500 characters or fewer), including files, revision, checks with counts or cited findings. Post @${report} [done] <result> then call swarm_wait in that turn. If the recipient retired mid-turn, check status and resend to the live parent or whoever now directs the team. Wait only when done or blocked. Use the highest seq actually read, never an unread head. The default wakes on mentions. mentions_only:false hears all visible posts. Never poll or ask the user directly. A normal reply stays private.` +
    channels
  );
}
