import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { BeadsStore } from "./beads_state";
import { BoardStore } from "./board_store";
import { ENGINE_VERSION, modelSpec, type EngineConfig } from "./config";
import { isPidAlive, nowIso, readJson } from "./fsx";
import { Mailbox } from "./mailbox";
import type {
  AttentionAlert,
  ControlDoc,
  DagPlan,
  GateCommands,
  LockedIssue,
  MasterPlan,
  MembersDoc,
  MissionBrief,
  MissionState,
  PhaseInfo,
  RatchetRule,
  Tier,
  ViewDoc,
  ViewReviews,
  WorkstreamCard,
} from "./types";
import { GitWorkspace } from "./wave0_worktree";

/**
 * `triad-engine report`: the structured mission digest. It is derived
 * entirely from the run directory (and the integration branch), so it can be
 * produced at any moment by a process that is not the supervisor.
 */

export type ReportStatus = "running" | "paused" | "awaiting_user" | "completed" | "aborted" | "failed" | "stalled";

export interface SupervisorRecord {
  pid?: number;
  state?: string;
  exit_reason?: string;
  workspace?: string;
  started_at?: string;
  exited_at?: string;
  stats?: { agent_invocations?: number; peak_context_utilization?: number; quota_pauses?: number };
}

export interface MissionReport {
  ok: true;
  engine_version: string;
  generated_at: string;
  /** True once the mission has completed and report.json has been written. */
  final: boolean;
  mission_id: string;
  title: string;
  headline: string;
  objective: string;
  workspace: string | null;
  run_dir: string;
  status: ReportStatus;
  /** How the work was accepted, or where an unfinished mission stands. */
  outcome: string;
  summary: string;
  tier: Tier;
  phase: PhaseInfo | null;
  next_decision_required: string;
  supervisor: { pid: number | null; alive: boolean; state: string | null; exit_reason: string | null };
  integration_branch: string | null;
  base_sha: string | null;
  head_sha: string | null;
  /** The engine never merges into the user's branch; this is the command that would. */
  merge_hint: string | null;
  /** A checkout of the integration tip, for opening the changed files. */
  result_worktree: string | null;
  changed_files: string[];
  diff_stat: string;
  workstreams: WorkstreamCard[];
  completed_slices: string[];
  frozen_contracts: string[];
  active_failures: string[];
  gates: GateCommands | null;
  proposals_synthesis: NonNullable<ViewDoc["proposals"]>["synthesis"] | null;
  review: {
    outcome: string | null;
    passes: number;
    repair_rounds_used: number;
    max_repair_rounds: number;
    overrule_reason: string | null;
    locked_r1_issues: LockedIssue[];
    verdicts: ViewReviews["verdicts"];
    advisory_notes: number;
  };
  blind_reviews: ViewReviews | null;
  ratchet: RatchetRule | null;
  pending_events: Array<{ event_id: string; type: string; ts: string }>;
  attention: AttentionAlert[];
  stats: {
    board_messages: number;
    members: number;
    handoff_cards: number;
    agent_invocations: number;
    peak_context_utilization: number;
    quota_pauses: number;
    duration_ms: number | null;
  };
}

/** `<workspace>/.triad/runs/<mission_id>` is the layout agy-server creates. */
export function workspaceOf(runDir: string, brief: MissionBrief | null, supervisor: SupervisorRecord | null): string | null {
  if (supervisor?.workspace) return supervisor.workspace;
  if (brief?.workspace) return resolve(brief.workspace);
  const candidate = resolve(runDir, "..", "..", "..");
  return basename(resolve(runDir, "..", "..")) === ".triad" ? candidate : null;
}

function deriveStatus(control: ControlDoc, state: MissionState, final: boolean, alive: boolean): ReportStatus {
  if (control.status === "aborted" || state.status === "aborted") return "aborted";
  if (final || control.status === "completed" || state.status === "completed") return "completed";
  if (state.status === "awaiting_user") return "awaiting_user";
  if (state.status === "failed") return "failed";
  if (control.status === "paused" || state.status === "paused") return "paused";
  // The card says running but nothing is driving it.
  return alive ? "running" : "stalled";
}

export function buildReport(
  cfg: EngineConfig,
  runDirInput: string,
  opts: { final?: boolean; stats?: SupervisorRecord["stats"] } = {}
): MissionReport {
  const runDir = resolve(runDirInput);
  const brief = readJson<MissionBrief>(join(runDir, "brief.json"));
  if (!brief) throw new Error(`No mission found at ${runDir} (brief.json is missing)`);
  const stored = readJson<Partial<MissionReport>>(join(runDir, "report.json"));
  const final = Boolean(opts.final) || stored?.final === true;
  const supervisor = readJson<SupervisorRecord>(join(runDir, "supervisor.json"));
  const control = readJson<ControlDoc>(join(runDir, "control.json")) ?? {};
  const view = readJson<Partial<ViewDoc>>(join(runDir, "view.json")) ?? {};
  const members = readJson<Partial<MembersDoc>>(join(runDir, "members.json")) ?? {};
  const beads = new BeadsStore(runDir, cfg.schemas);
  const state = beads.load(brief.objective);
  const dag = readJson<DagPlan>(join(runDir, "artifacts", "dag_plan.json"));
  const plan = readJson<MasterPlan>(join(runDir, "artifacts", "master_plan.json"));
  const missionId = brief.mission_id ?? state.mission_id ?? basename(runDir);
  const workspace = workspaceOf(runDir, brief, supervisor);
  const tier: Tier = state.tier ?? (view.tier as Tier | undefined) ?? brief.tier ?? "M";

  // While this process is the supervisor its own pid is the live one.
  const alive = Boolean(opts.final) || (supervisor?.state !== "exited" && isPidAlive(supervisor?.pid));
  const status = deriveStatus(control, state, final, alive);

  // ---- what is on the integration branch
  const branch = state.integration_branch ?? null;
  const baseSha = state.base_sha ?? null;
  let headSha: string | null = null;
  let changedFiles: string[] = [];
  let diffStat = "";
  let resultWorktree: string | null = null;
  if (workspace && branch && existsSync(workspace)) {
    const git = new GitWorkspace(workspace, missionId, cfg.models.worktree.commit_author);
    headSha = git.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], workspace, true) || null;
    if (headSha && baseSha && headSha !== baseSha) {
      changedFiles = git
        .git(["diff", "--name-only", "--no-renames", `${baseSha}..${headSha}`], workspace, true)
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      diffStat = git.git(["diff", "--shortstat", `${baseSha}..${headSha}`], workspace, true).trim();
    }
    const tip = join(git.worktreesDir, "_scout");
    if (existsSync(tip)) resultWorktree = tip;
  }

  // ---- review convergence
  const reviews = view.reviews ?? null;
  const locked = state.locked_r1_issues;
  const openCount = locked.filter((i) => (i.status ?? "open") === "open").length;
  const reviewOutcome = state.review_outcome ?? null;
  const slices = dag?.slices ?? [];
  const landed = state.completed_slices.length;

  let outcome: string;
  if (status === "aborted") outcome = "ABORTED";
  else if (status === "completed") outcome = reviewOutcome ?? (tier === "S" ? "LOCAL_GATE_PASSED" : "COMPLETED");
  else if (status === "awaiting_user") outcome = "USER_ESCALATION";
  else outcome = "IN_PROGRESS";

  const sliceText = slices.length > 0 ? `${landed}/${slices.length} slice(s) landed` : "no slices planned yet";
  const changeText = changedFiles.length > 0 ? `, ${changedFiles.length} file(s) changed` : "";
  const repairs = state.repair_rounds_used ?? 0;
  let summary: string;
  if (status === "completed") {
    const reviewText =
      tier === "S"
        ? "Fast track: verified by the local gate only."
        : `Blind review: ${reviewOutcome ?? "not run"}${repairs > 0 ? ` after ${repairs} repair round(s)` : ""}.`;
    summary = `Tier ${tier} mission "${brief.title}" completed: ${sliceText} on ${branch ?? "the integration branch"}${changeText}. ${reviewText}`;
  } else if (status === "aborted") {
    summary = `Tier ${tier} mission "${brief.title}" was aborted at step ${state.next_decision_required}: ${sliceText}${changeText}.`;
  } else if (status === "awaiting_user") {
    summary = `Tier ${tier} mission "${brief.title}" is waiting for a human decision (${openCount} unresolved P0/P1 issue(s), ${state.active_failures.length} failure(s)): ${sliceText}.`;
  } else if (status === "stalled") {
    summary = `Tier ${tier} mission "${brief.title}" has no running supervisor; it can be resumed from step ${state.next_decision_required}: ${sliceText}.`;
  } else {
    summary = `Tier ${tier} mission "${brief.title}" is ${status} at step ${state.next_decision_required}: ${sliceText}${changeText}.`;
  }

  const mailbox = new Mailbox(runDir, missionId, cfg.schemas);
  const stats = opts.stats ?? supervisor?.stats ?? stored?.stats ?? {};
  const started = state.started_at ? Date.parse(state.started_at) : NaN;
  const ended = status === "completed" || status === "aborted" ? Date.parse(state.updated_at ?? "") : Date.now();

  return {
    ok: true,
    engine_version: ENGINE_VERSION,
    generated_at: nowIso(),
    final,
    mission_id: missionId,
    title: brief.title,
    headline: typeof view.headline === "string" && view.headline ? view.headline : brief.title,
    objective: brief.objective,
    workspace,
    run_dir: runDir,
    status,
    outcome,
    summary,
    tier,
    phase: view.phase ?? members.phase ?? null,
    next_decision_required: state.next_decision_required,
    supervisor: {
      pid: supervisor?.pid ?? null,
      alive,
      state: supervisor?.state ?? null,
      exit_reason: supervisor?.exit_reason ?? null,
    },
    integration_branch: branch,
    base_sha: baseSha,
    head_sha: headSha,
    merge_hint: branch && headSha && headSha !== baseSha ? `git merge --ff-only ${branch}` : null,
    result_worktree: resultWorktree,
    changed_files: changedFiles,
    diff_stat: diffStat,
    workstreams: Array.isArray(view.workstreams) ? view.workstreams : [],
    completed_slices: state.completed_slices,
    frozen_contracts: state.frozen_contracts,
    active_failures: state.active_failures,
    gates: dag?.gates ?? null,
    proposals_synthesis:
      view.proposals?.synthesis ??
      (plan
        ? {
            synthesizer: plan.synthesizer ?? `${modelSpec(cfg, cfg.models.routing.master).display_name} Master`,
            base_winner: plan.base_winner,
            adopted_from_others: plan.adopted_from_others,
            frozen_contracts: plan.frozen_contracts.map((c) => `${c.id} ${c.title}`),
            summary: plan.summary,
          }
        : null),
    review: {
      outcome: reviewOutcome,
      passes: state.review_round,
      repair_rounds_used: repairs,
      max_repair_rounds: cfg.models.review.max_repair_rounds,
      overrule_reason: state.overrule_reason ?? null,
      locked_r1_issues: locked,
      verdicts: reviews?.verdicts ?? [],
      advisory_notes: reviews?.findings?.length ?? 0,
    },
    blind_reviews: reviews,
    ratchet: view.ratchet ?? null,
    pending_events: mailbox
      .list()
      .filter((e) => !e.answered && e.expects_reply !== false)
      .map((e) => ({ event_id: e.event_id, type: e.type, ts: e.ts })),
    attention: Array.isArray(view.attention) ? view.attention : [],
    stats: {
      board_messages: new BoardStore(runDir).headSeq(),
      members: Object.keys(members.members ?? {}).length,
      handoff_cards: beads.handoffs().length,
      agent_invocations: stats.agent_invocations ?? 0,
      peak_context_utilization: stats.peak_context_utilization ?? state.context_utilization ?? 0,
      quota_pauses: stats.quota_pauses ?? 0,
      duration_ms: Number.isFinite(started) && Number.isFinite(ended) ? Math.max(0, ended - started) : null,
    },
  };
}
