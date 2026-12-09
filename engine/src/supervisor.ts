import { join } from "node:path";
import { ENGINE_VERSION, loadConfig } from "./config";
import { MissionAborted } from "./control";
import { atomicWriteJson, nowIso, readJson, truncate } from "./fsx";
import { Mission, StepFailure, roleTag } from "./mission";
import { ReactiveSwarm } from "./reactive_swarm";
import { buildReport } from "./report";
import { extractRatchet, projectReviews, runBlindReview, runLocalGate, runMasterJudge } from "./review_ratchet";
import { freezeWave0, runWaves } from "./squad_runners";
import { classifyTier, fastTrackDag, planDag, runRfcArena } from "./triage_arena";
import type { DagPlan, LockedIssue, MasterJudgment, MasterPlan, MissionState, ModelAlias, RatchetRule } from "./types";

/**
 * The supervisor daemon: a stateless Ralph Loop over
 * `beads/mission_state.json`.
 *
 * Each iteration reads `next_decision_required`, runs that one step, and
 * writes the card back together with an immutable handoff card. Nothing a
 * later step needs is kept only in memory, so every model call boots from
 * disk and the process itself can die and be restarted at any step boundary.
 *
 *   triage_and_dispatch -> rfc_arena | plan_dag | fast_track
 *   rfc_arena -> plan_dag -> wave0_freeze -> dispatch_waves
 *   dispatch_waves -> blind_review -> master_judge -> delta_fix -> blind_review ...
 *   ... -> ratchet_and_report -> done
 *   any step -> await_user_decision (USER_ESCALATION; the process parks and exits)
 */

type StepResult = "continue" | "park";
type StepHandler = (mission: Mission) => Promise<StepResult>;

const STEP_LABELS: Record<string, string> = {
  triage_and_dispatch: "Adaptive triage",
  rfc_arena: "Running the tri-model RFC arena",
  plan_dag: "Compiling the wave DAG",
  fast_track: "Fast-tracking a single slice",
  wave0_freeze: "Freezing Wave 0 contracts",
  dispatch_waves: "Dispatching DAG waves",
  blind_review: "Coordinating blind review",
  master_judge: "Judging blind-review findings",
  delta_fix: "Directing the delta fix",
  await_user_decision: "Waiting for a human decision",
  ratchet_and_report: "Extracting the ratchet and writing the report",
};

function loadDag(mission: Mission): DagPlan {
  const dag = mission.readArtifact<DagPlan>("dag_plan.json");
  if (!dag) throw new StepFailure("dispatch_waves", "dag_plan.json is missing from the run's artifacts.");
  return mission.cfg.schemas.assert<DagPlan>("dag_plan", dag);
}

const openIssues = (state: MissionState): LockedIssue[] => state.locked_r1_issues.filter((i) => (i.status ?? "open") === "open");

// ---------------------------------------------------------------- escalation

interface EscalationInput {
  kind: "circuit_breaker" | "slice_failure" | "step_failure" | "spec_ambiguity";
  title: string;
  reason: string;
  /** Step re-entered when the human answers "retry". */
  resumeStep: string;
}

/** Layer 4 and every other dead end: ask the human, persist, and let the process park. */
function escalate(mission: Mission, input: EscalationInput): void {
  const unresolved = openIssues(mission.state);
  const event = mission.mailbox.emit("USER_ESCALATION", {
    kind: input.kind,
    title: input.title,
    reason: input.reason,
    unresolved_issues: unresolved,
    active_failures: mission.state.active_failures,
    integration_branch: mission.state.integration_branch ?? null,
    options: [
      { decision: "approve", effect: "Accept the work as it stands and finish the mission." },
      { decision: "retry", effect: "Try again from the failed step. Put any guidance for the swarm in `note`." },
      { decision: "abort", effect: "Stop the mission. Nothing is merged into the user's branch." },
    ],
    response_shape: { decision: "approve | retry | abort", note: "optional guidance" },
  });
  const post = mission.post(
    "fable-master",
    `@gemini-liaison Human decision needed: ${input.title}. ${truncate(input.reason, 600)} (event \`${event.event_id}\`; reply approve, retry or abort.)`
  );
  mission.view.raise({ id: "escalation", kind: "escalation", title: input.title, detail: truncate(input.reason, 600), agent: "fable-master", seq: post.seq });
  mission.view.mutate((view) => {
    if (view.reviews && input.kind === "circuit_breaker") view.reviews.status = "USER_ESCALATION";
  });
  mission.members.upsert("fable-master", { status: "paused", activity: `Escalated to the user: ${input.title}` });
  mission.saveState(
    { status: "awaiting_user", pending_event_id: event.event_id, resume_step: input.resumeStep, next_decision_required: "await_user_decision" },
    "escalation"
  );
}

function parseDecision(reply: Record<string, unknown>): { decision: "approve" | "retry" | "abort" | null; note: string } {
  const raw = [reply.decision, reply.action, reply.choice, reply.answer].find((v) => typeof v === "string") as string | undefined;
  const note = [reply.note, reply.guidance, reply.message, reply.comment].find((v) => typeof v === "string" && v.trim()) as string | undefined;
  const text = (raw ?? "").toLowerCase();
  let decision: "approve" | "retry" | "abort" | null = null;
  if (/\b(abort|stop|cancel|halt)\b/.test(text)) decision = "abort";
  else if (/\b(approve|approved|accept|ship|merge|ok|okay|lgtm)\b/.test(text)) decision = "approve";
  else if (/\b(retry|fix|continue|again|proceed|resume)\b/.test(text)) decision = "retry";
  else if (!raw && note) decision = "retry"; // guidance alone means "keep going, like this"
  return { decision, note: (note ?? "").trim() };
}

// ---------------------------------------------------------------- steps

const triage: StepHandler = async (mission) => {
  const { git, cfg, brief } = mission;
  git.assertRepo();
  git.ensureExcluded();
  const baseRef = brief.base_ref ?? "HEAD";
  const branch = git.createIntegrationBranch(baseRef);
  const baseSha = mission.state.base_sha ?? (branch.created ? branch.baseSha : git.mergeBase(baseRef) || branch.baseSha);

  const result = classifyTier(brief, mission.contextPack, cfg.models.tiers);
  mission.tier = result.tier;
  mission.setPhase(1, "Adaptive Triage");
  mission.writeArtifact("triage.json", result);
  const pipeline = cfg.models.tiers[result.tier].pipeline;
  const next = pipeline === "fast_track" ? "fast_track" : pipeline === "rfc_arena" ? "rfc_arena" : "plan_dag";
  const route =
    pipeline === "fast_track"
      ? "fast-track single slice + local gate"
      : pipeline === "rfc_arena"
        ? "tri-model RFC arena, then Wave 0 and the DAG"
        : "straight to Wave 0 and the DAG (no RFC committee)";
  mission.post("fable-master", `Triage: **Tier ${result.tier}** (${result.reasons.join("; ")}). Route: ${route}. Work lands on \`${git.integrationBranch}\`.`);
  mission.saveState(
    {
      status: "running",
      integration_branch: git.integrationBranch,
      base_sha: baseSha,
      started_at: mission.state.started_at ?? nowIso(),
      next_decision_required: next,
    },
    "triage"
  );
  return "continue";
};

const rfcArena: StepHandler = async (mission) => {
  const scout = mission.git.syncToIntegration("_scout");
  const plan = await runRfcArena(mission, scout.path);
  mission.saveState(
    { frozen_contracts: plan.frozen_contracts.map((c) => `${c.id} ${c.title}`), next_decision_required: "plan_dag" },
    "rfc_arena"
  );
  return "continue";
};

const planStep: StepHandler = async (mission) => {
  const scout = mission.git.syncToIntegration("_scout");
  mission.setPhase(1, "DAG Planning");
  const plan = mission.readArtifact<MasterPlan>("master_plan.json");
  const dag = await planDag(mission, scout.path, plan);
  mission.writeArtifact("dag_plan.json", dag);
  for (const slice of dag.slices) mission.view.upsertWorkstream({ id: slice.id, title: slice.title, squad: slice.squad, status: "queued" });
  mission.post("fable-master", `DAG compiled: ${dag.slices.length} slice(s), ${dag.wave0.contracts.length} Wave 0 contract(s). ${truncate(dag.summary, 400)}`);
  mission.saveState({ next_decision_required: "wave0_freeze" }, "plan_dag");
  return "continue";
};

const fastTrack: StepHandler = async (mission) => {
  const { dag, model } = fastTrackDag(mission);
  mission.writeArtifact("dag_plan.json", dag);
  mission.writeArtifact("fast_track.json", { model });
  mission.setPhase(1, "Fast-Track Slice");
  mission.saveState({ next_decision_required: "dispatch_waves" }, "fast_track");
  return "continue";
};

const wave0: StepHandler = async (mission) => {
  const dag = loadDag(mission);
  const { frozen } = await freezeWave0(mission, dag);
  mission.saveState({ frozen_contracts: frozen, next_decision_required: "dispatch_waves" }, "wave0_freeze");
  return "continue";
};

const dispatch: StepHandler = async (mission) => {
  const dag = loadDag(mission);
  const override = mission.tier === "S" ? mission.readArtifact<{ model?: ModelAlias }>("fast_track.json")?.model : undefined;
  const result = await runWaves(mission, dag, override);
  if (!result.ok) {
    escalate(mission, {
      kind: "slice_failure",
      title: `${result.failures.length} slice(s) could not be landed`,
      reason: result.failures.join(" | "),
      resumeStep: "dispatch_waves",
    });
    return "continue";
  }
  // Tier S is a fast track: the local gate is its whole verification.
  if (mission.tier === "S") {
    mission.saveState({ active_failures: [], next_decision_required: "ratchet_and_report" }, "dispatch_waves");
  } else {
    mission.saveState({ active_failures: [], review_round: 1, review_base_sha: null, next_decision_required: "blind_review" }, "dispatch_waves");
  }
  return "continue";
};

const blindReview: StepHandler = async (mission) => {
  const { git, state } = mission;
  const dag = loadDag(mission);
  const pass = Math.max(1, state.review_round);
  const delta = pass > 1;
  mission.setPhase(3, delta ? "Delta-Only Review" : "Holistic Blind Review");
  const tree = git.syncToIntegration("_review");
  const fromSha = delta ? (state.review_base_sha ?? state.base_sha) : state.base_sha;
  if (!fromSha) throw new StepFailure("blind_review", "The mission base commit is not recorded; cannot build the review diff.");
  const proof = mission.readArtifact<{ proof: string }>("gate_proof.json")?.proof ?? "No gate output was recorded.";
  const underReview = openIssues(state);
  if (delta && underReview.length === 0) {
    mission.saveState({ review_outcome: "APPROVED_WITH_NOTES", next_decision_required: "ratchet_and_report" }, `blind_review_r${pass}`);
    return "continue";
  }

  mission.post(
    "fable-master",
    delta
      ? `Delta review (pass ${pass}): reviewers may only verify the ${underReview.length} locked issue(s) and regressions on lines the fix touched.`
      : "Holistic blind review: reviewers get the contract, the raw diff and the test proof. No author names, no rationale."
  );
  const round = await runBlindReview(mission, dag, { round: pass, fromSha, toSha: tree.baseSha, proof, cwd: tree.path, locked: underReview });

  let locked: LockedIssue[];
  if (!delta) {
    locked = round.blocking;
  } else {
    const stillOpen = new Set(round.blocking.map((i) => i.id));
    const known = new Set(state.locked_r1_issues.map((i) => i.id));
    locked = [
      ...state.locked_r1_issues.map((i) => ((i.status ?? "open") === "open" && !stillOpen.has(i.id) ? { ...i, status: "fixed" as const } : i)),
      ...round.blocking.filter((i) => !known.has(i.id)),
    ];
  }

  for (const verdict of round.verdicts) {
    const blocking = verdict.findings.filter((f) => f.severity === "P0_CRITICAL" || f.severity === "P1_BLOCKING").length;
    const reviewer = verdict.reviewer ?? "reviewer";
    if (mission.members.has(reviewer)) {
      mission.post(reviewer, `Verdict **${verdict.verdict}**: ${truncate(verdict.summary, 400)} (${blocking} P0/P1, ${verdict.findings.length - blocking} advisory).`);
    }
  }
  if (round.demoted > 0 || round.discarded > 0) {
    mission.post(
      "system",
      `Convergence lock: ${round.demoted} P0/P1 finding(s) without a concrete repro were demoted to advisory; ${round.discarded} out-of-scope finding(s) were discarded.`,
      { kind: "system" }
    );
  }

  const approved = round.blocking.length === 0;
  projectReviews(mission, round, locked, approved ? round.status : "CHANGES_REQUESTED");
  mission.writeArtifact(`review/r${pass}/round.json`, {
    round: pass,
    status: round.status,
    blocking: round.blocking,
    notes: round.notes,
    demoted: round.demoted,
    discarded: round.discarded,
  });
  mission.saveState(
    approved
      ? { locked_r1_issues: locked, review_outcome: round.status === "APPROVED" ? "APPROVED" : "APPROVED_WITH_NOTES", next_decision_required: "ratchet_and_report" }
      : { locked_r1_issues: locked, next_decision_required: "master_judge" },
    `blind_review_r${pass}`
  );
  return "continue";
};

const masterJudge: StepHandler = async (mission) => {
  const { state, cfg } = mission;
  const blocking = openIssues(state);
  if (blocking.length === 0) {
    mission.saveState({ review_outcome: "APPROVED_WITH_NOTES", next_decision_required: "ratchet_and_report" }, "master_judge");
    return "continue";
  }
  const pass = Math.max(1, state.review_round);
  const used = state.repair_rounds_used ?? 0;
  const tree = mission.git.syncToIntegration("_review");
  mission.setPhase(3, "Master Judgment");
  const judgment = await runMasterJudge(mission, { blocking, round: pass, repairsUsed: used, cwd: tree.path });
  mission.writeArtifact(`review/r${pass}/judgment.json`, judgment);

  const rulings = new Map(judgment.rulings.map((r) => [r.issue_id, r]));
  const locked = state.locked_r1_issues.map((issue) =>
    (issue.status ?? "open") === "open" && rulings.get(issue.id)?.ruling === "OVERRULED" ? { ...issue, status: "overruled" as const } : issue
  );
  const overruled = judgment.rulings.filter((r) => r.ruling === "OVERRULED").length;
  const reason = [state.overrule_reason, judgment.overrule_reason].filter(Boolean).join(" | ") || null;

  if (judgment.decision === "USER_ESCALATION") {
    mission.state.locked_r1_issues = locked;
    const breaker = used >= cfg.models.review.max_repair_rounds;
    escalate(mission, {
      kind: breaker ? "circuit_breaker" : "spec_ambiguity",
      title: breaker ? `Circuit breaker: P0/P1 issues remain after ${used} repair round(s)` : "The Master needs a human decision on the contract",
      reason: judgment.escalation_reason ?? judgment.summary,
      resumeStep: "delta_fix",
    });
    return "continue";
  }

  if (judgment.decision === "OVERRULE_AND_APPROVE") {
    mission.view.mutate((view) => {
      if (!view.reviews) return;
      view.reviews.status = "OVERRULE_AND_APPROVE";
      view.reviews.overrule_reason = reason ?? undefined;
      view.reviews.locked_r1_issues = locked.map((i) => ({ ...i, locked_r1: true }));
    });
    mission.post("fable-master", `Master veto: **OVERRULE_AND_APPROVE**. ${overruled} finding(s) overruled as out of scope. Reason: ${truncate(reason ?? judgment.summary, 500)}`);
    mission.saveState(
      { locked_r1_issues: locked, review_outcome: "OVERRULE_AND_APPROVE", overrule_reason: reason, next_decision_required: "ratchet_and_report" },
      "master_judge"
    );
    return "continue";
  }

  mission.view.mutate((view) => {
    if (!view.reviews) return;
    view.reviews.status = "DELTA_FIX";
    if (reason) view.reviews.overrule_reason = reason;
    view.reviews.locked_r1_issues = locked.map((i) => ({ ...i, locked_r1: true }));
  });
  const valid = locked.filter((i) => (i.status ?? "open") === "open").length;
  mission.post(
    "fable-master",
    `Judgment: **DELTA_FIX**. ${valid} finding(s) upheld${overruled ? `, ${overruled} overruled` : ""}. Repair round ${used + 1}/${cfg.models.review.max_repair_rounds} starts.`
  );
  mission.saveState({ locked_r1_issues: locked, overrule_reason: reason, next_decision_required: "delta_fix" }, "master_judge");
  return "continue";
};

const deltaFix: StepHandler = async (mission) => {
  const { git, cfg, state } = mission;
  const dag = loadDag(mission);
  const issues = openIssues(state);
  const used = state.repair_rounds_used ?? 0;
  if (issues.length === 0) {
    mission.saveState({ next_decision_required: "ratchet_and_report", review_outcome: state.review_outcome ?? "APPROVED_WITH_NOTES" }, "delta_fix");
    return "continue";
  }
  const pass = Math.max(1, state.review_round);
  const judgment = mission.readArtifact<MasterJudgment>(`review/r${pass}/judgment.json`);
  const before = git.integrationTip();
  const model = cfg.models.routing.squads.hardest.primary;
  const agent = "fix-fable";
  mission.ensureMember(agent, "delta-fixer", model, "working");
  mission.setPhase(3, `Delta Fix · repair round ${used + 1}`);
  git.removeWorktree("_fix");
  const worktree = git.provisionWorktree("_fix");
  const gates = (["typecheck", "build", "lint", "test"] as const).map((k) => dag.gates[k]).filter((c): c is string => Boolean(c));

  const sections = (failure?: string) => [
    { body: roleTag("delta_fix", { mission: mission.missionId, round: used + 1 }) },
    {
      body: `Blind review found the blocking issues below in this Git worktree (your current directory). Fix exactly these issues with the smallest change that resolves each one.
- Touch nothing unrelated: the next review only looks at the lines you change, and a regression there blocks the mission.
- Add or adjust a test that would have caught each issue where the repository has tests.
- Do not skip, focus or delete tests. Do not run git; the harness commits.
- End with a short summary mapping each issue id to what you changed.`,
    },
    {
      title: "Issues to fix",
      priority: 1,
      body: issues
        .map((i) => `- ${i.id} [${i.severity}] ${i.title}${i.file ? ` (${i.file}${i.line ? `:${i.line}` : ""})` : ""}\n  Repro: ${i.repro_scenario ?? "(none)"}\n  Suggested fix: ${i.suggestion ?? "(none)"}`)
        .join("\n"),
    },
    { title: "Master's fix directives", body: (judgment?.fix_directives ?? []).map((d) => `- ${d}`).join("\n") },
    { title: "Gate commands", body: gates.map((g) => `- ${g}`).join("\n") },
    ...mission.briefSections(),
    ...(failure ? [{ title: "The local gate rejected your fix. Repair exactly this", body: failure, priority: 4, keepTail: true, minBytes: 3000 }] : []),
  ];

  mission.post("fable-master", `@${agent} Delta fix, repair round ${used + 1}: resolve ${issues.map((i) => i.id).join(", ")} and nothing else.`);
  const max = cfg.models.review.max_gate_repair_attempts;
  let failure: string | undefined;
  let proof = "";
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await mission.work({ agent, model, cwd: worktree.path, timeoutMs: cfg.models.timeouts.worker_ms, allowCommands: gates, sections: sections(failure) });
    if (!outcome.ok && attempt >= max) throw new StepFailure("delta_fix", `The delta fix agent failed: ${outcome.error}`);
    const gate = await runLocalGate(mission, { worktree: worktree.path, baseSha: worktree.baseSha, ownedPaths: null, gates: dag.gates });
    if (gate.ok) {
      proof = gate.proof;
      break;
    }
    if (attempt >= max) throw new StepFailure("delta_fix", `The delta fix does not pass the local gate: ${truncate(gate.failure, 400)}`);
    failure = gate.failure;
  }

  const sha = git.commitAll(worktree.path, `triad(fix): repair round ${used + 1} (${issues.map((i) => i.id).join(", ")})`);
  if (!sha) throw new StepFailure("delta_fix", "The delta fix agent changed nothing, so the blocking issues are still present.");
  git.fastForwardIntegration(sha);
  git.removeWorktree("_fix");
  mission.writeArtifact("gate_proof.json", { proof, head: sha });
  mission.post(agent, `Delta fix committed at \`${sha.slice(0, 10)}\` (${git.filesBetween(before, sha).length} file(s)). Ready for delta-only review.`);
  mission.saveState(
    { review_base_sha: before, repair_rounds_used: used + 1, review_round: pass + 1, next_decision_required: "blind_review" },
    `delta_fix_${used + 1}`
  );
  return "continue";
};

const awaitUser: StepHandler = async (mission) => {
  const { state } = mission;
  const eventId = state.pending_event_id;
  const reply = eventId ? mission.mailbox.response(eventId) : null;
  if (!eventId) {
    // The card says "ask the user" but no question was recorded: ask it now.
    escalate(mission, {
      kind: "step_failure",
      title: "The mission is waiting for a decision",
      reason: state.active_failures.join(" | ") || "The previous step could not finish.",
      resumeStep: state.resume_step ?? "dispatch_waves",
    });
    return "continue";
  }
  if (!reply) return "park";

  const { decision, note } = parseDecision(reply);
  mission.view.clear("escalation");
  if (note) state.steering_notes = [...(state.steering_notes ?? []), truncate(note, 1000)].slice(-8);

  if (decision === "abort") {
    mission.post("system", `The user chose to abort the mission${note ? `: ${truncate(note, 300)}` : "."}`, { kind: "control" });
    mission.control.write({ status: "aborted", last_action: "abort", last_note: note || null });
    throw new MissionAborted("Mission aborted by the user's escalation decision");
  }
  if (decision === "approve") {
    const locked = state.locked_r1_issues.map((i) => ((i.status ?? "open") === "open" ? { ...i, status: "overruled" as const } : i));
    const reason = [state.overrule_reason, `User accepted the work as it stands${note ? `: ${note}` : ""}`].filter(Boolean).join(" | ");
    mission.view.mutate((view) => {
      if (!view.reviews) return;
      view.reviews.status = "USER_APPROVED";
      view.reviews.overrule_reason = reason;
      view.reviews.locked_r1_issues = locked.map((i) => ({ ...i, locked_r1: true }));
    });
    mission.post("system", `The user approved the work as it stands${note ? `: ${truncate(note, 300)}` : "."}`, { kind: "control" });
    mission.saveState(
      {
        status: "running",
        pending_event_id: null,
        resume_step: null,
        locked_r1_issues: locked,
        review_outcome: "USER_APPROVED",
        overrule_reason: reason,
        next_decision_required: "ratchet_and_report",
      },
      "user_decision"
    );
    return "continue";
  }
  if (decision === "retry") {
    const resume = state.resume_step && state.resume_step !== "await_user_decision" ? state.resume_step : "dispatch_waves";
    mission.post("system", `The user asked the swarm to retry from \`${resume}\`${note ? `: ${truncate(note, 300)}` : "."}`, { kind: "control" });
    mission.saveState({ status: "running", pending_event_id: null, resume_step: null, active_failures: [], next_decision_required: resume }, "user_decision");
    return "continue";
  }

  // The reply could not be read as a decision: ask again rather than guess.
  escalate(mission, {
    kind: "step_failure",
    title: "The escalation reply was not understood",
    reason: `Expected a decision of approve, retry or abort but received: ${truncate(JSON.stringify(reply), 300)}`,
    resumeStep: state.resume_step ?? "dispatch_waves",
  });
  return "continue";
};

const ratchetAndReport: StepHandler = async (mission) => {
  const { git, state } = mission;
  mission.setPhase(mission.tier === "S" ? 2 : 4, mission.tier === "S" ? "Local Gate & Report" : "Harness Ratchet & Report");
  const tip = git.syncToIntegration("_scout");

  const fixed = state.locked_r1_issues.filter((i) => i.status === "fixed");
  let ratchet = mission.readArtifact<RatchetRule>("ratchet_rule.json");
  if (!ratchet && fixed.length > 0) {
    try {
      ratchet = await extractRatchet(mission, fixed, tip.path);
      mission.writeArtifact("ratchet_rule.json", ratchet);
    } catch (err) {
      if (err instanceof MissionAborted) throw err;
      // The ratchet is a suggestion to the user; a failed extraction must not fail a finished mission.
      mission.log(`Ratchet extraction failed: ${(err as Error).message}`);
    }
  }
  if (ratchet) {
    const rule = ratchet;
    mission.view.mutate((view) => {
      view.ratchet = { ...rule, adopted: view.ratchet?.adopted ?? false };
    });
    mission.post("fable-master", `Harness Ratchet suggested for \`${rule.target_file}\`: ${truncate(rule.rule, 480)}`);
  }

  for (const id of ["_review", "_recon", "_fix", "_wave0"]) git.removeWorktree(id);
  git.pruneSliceBranches();
  mission.view.clear("escalation");
  mission.members.settleAll("done", "Mission complete");
  mission.saveState({ active_failures: [], pending_event_id: null, resume_step: null });
  mission.flush();

  // report.json first, then the event that tells AGY to read it, then the
  // terminal card. A restart in between repeats this step without a second event.
  const report = buildReport(mission.cfg, mission.runDir, { final: true, stats: runStats(mission) });
  atomicWriteJson(join(mission.runDir, "report.json"), report);
  const announced = mission.mailbox.list().find((e) => e.type === "MISSION_COMPLETE");
  if (!announced) {
    const event = mission.mailbox.emit(
      "MISSION_COMPLETE",
      {
        summary: report.summary,
        outcome: report.outcome,
        integration_branch: report.integration_branch,
        head_sha: report.head_sha,
        merge_hint: report.merge_hint,
        changed_files: report.changed_files.slice(0, 60),
        review_outcome: report.review.outcome,
        overrule_reason: report.review.overrule_reason,
        ratchet: report.ratchet,
        report_path: join(mission.runDir, "report.json"),
      },
      false
    );
    mission.post(
      "fable-master",
      `@gemini-liaison Mission complete. ${report.summary} The user's own branch was not touched. (event \`${event.event_id}\`)`
    );
  }
  mission.saveState({ status: "completed", next_decision_required: "done" }, "complete");
  mission.control.write({ status: "completed", last_action: "complete" });
  const finalSeq = mission.board.headSeq();
  for (const [memberName, rec] of Object.entries(mission.members.snapshot().members)) {
    if (rec.provider === "antigravity" || memberName === "gemini-liaison") continue;
    if ((rec.last_read_seq ?? 0) < finalSeq) {
      mission.members.upsert(memberName, { last_read_seq: finalSeq });
      mission.cursors.markRead(memberName, finalSeq);
    }
  }
  mission.flush();
  return "continue";
};

const STEPS: Record<string, StepHandler> = {
  triage_and_dispatch: triage,
  rfc_arena: rfcArena,
  plan_dag: planStep,
  fast_track: fastTrack,
  wave0_freeze: wave0,
  dispatch_waves: dispatch,
  blind_review: blindReview,
  master_judge: masterJudge,
  delta_fix: deltaFix,
  await_user_decision: awaitUser,
  ratchet_and_report: ratchetAndReport,
};

// ---------------------------------------------------------------- daemon

export interface RunStats {
  agent_invocations: number;
  peak_context_utilization: number;
  quota_pauses: number;
}

function runStats(mission: Mission): RunStats {
  const carried = readJson<{ stats?: Partial<RunStats> }>(join(mission.runDir, "supervisor.json"))?.stats ?? {};
  return {
    agent_invocations: (carried.agent_invocations ?? 0) + mission.runner.invocations,
    peak_context_utilization: Number(Math.max(carried.peak_context_utilization ?? 0, mission.runner.peakUtilization).toFixed(4)),
    quota_pauses: (carried.quota_pauses ?? 0) + mission.quotaPauses,
  };
}

/** `triad-engine supervise`: the detached process `start` spawns. Returns the exit code. */
export async function runSupervisor(runDir: string, workspace: string): Promise<number> {
  const cfg = loadConfig();
  const mission = new Mission(cfg, runDir, workspace);
  const supervisorFile = join(mission.runDir, "supervisor.json");
  const carried = readJson<{ stats?: Partial<RunStats> }>(supervisorFile)?.stats ?? {};
  const record = (extra: Record<string, unknown>): void => {
    atomicWriteJson(supervisorFile, {
      pid: process.pid,
      mission_id: mission.missionId,
      workspace: mission.workspace,
      engine_version: ENGINE_VERSION,
      started_at: new Date(mission.startedAt).toISOString(),
      ...extra,
    });
  };
  record({ state: "running", stats: carried });

  const initial = mission.control.read().status;
  const postCompleteWake = initial === "completed" && mission.state.next_decision_required === "done";
  if (initial === "aborted" || (initial === "completed" && !postCompleteWake)) {
    record({ state: "exited", exit_reason: initial, exited_at: nowIso(), stats: carried });
    return 0;
  }
  if (!postCompleteWake && initial !== "paused") {
    mission.control.write({ status: "running", mission_id: mission.missionId, pid: process.pid });
  } else {
    mission.control.write({ mission_id: mission.missionId, pid: process.pid });
  }

  mission.ensureMember("fable-master", "coordinator", cfg.models.routing.master, postCompleteWake ? "done" : "working");
  mission.control.onChange((status) => {
    if (status === "paused" && mission.state.status === "running") {
      mission.members.upsert("fable-master", { status: "paused", activity: "Paused by the operator · in-flight work is finishing" });
      mission.saveState({ status: "paused" });
    } else if (status === "running" && mission.state.status === "paused") {
      mission.members.upsert("fable-master", { status: "working", activity: "Resumed by the operator" });
      mission.saveState({ status: "running" });
    }
  });
  mission.control.startPolling();
  const reactive = new ReactiveSwarm(mission);
  reactive.start();

  let exitReason = "completed";
  let finished = false;
  const finish = (code: number): number => {
    if (finished) return code;
    finished = true;
    reactive.stop();
    mission.control.stopPolling();
    try {
      mission.flush();
    } catch (err) {
      mission.log(`Final flush failed: ${(err as Error).message}`);
    }
    // supervisor.json still holds the totals carried in from earlier processes,
    // so this folds this process's counts in exactly once.
    record({ state: "exited", exit_reason: exitReason, exited_at: nowIso(), stats: runStats(mission) });
    return code;
  };

  // A signal is not an abort: the card on disk stays resumable.
  let signalCode: number | null = null;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (signalCode !== null) return;
    signalCode = signal === "SIGINT" ? 130 : 143;
    mission.log(`Received ${signal}; stopping agents. The mission can be resumed from its last handoff card.`);
    exitReason = `signal:${signal}`;
    mission.runner.shutdown();
    const code = finish(signalCode);
    // Gate commands and mailbox waits do not watch for shutdown; do not wait on them.
    setTimeout(() => process.exit(code), 3500);
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  mission.log(`Supervisor ${process.pid} started (engine ${ENGINE_VERSION}) at step ${mission.state.next_decision_required}`);
  try {
    for (;;) {
      await mission.control.gate();
      mission.ingestBoard();
      const step = mission.state.next_decision_required;
      if (step === "done") {
        await reactive.drainUntilSettled();
        break;
      }
      if (step === "await_user_decision" || step === "ratchet_and_report") {
        await reactive.drainUntilSettled();
      }
      const handler = STEPS[step];
      if (!handler) {
        throw new Error(`Unknown step "${step}" in beads/mission_state.json`);
      }
      if (step !== "await_user_decision") {
        if (mission.state.status !== "running") mission.saveState({ status: "running" });
        mission.members.upsert("fable-master", { status: "working", activity: STEP_LABELS[step] ?? step });
      }
      mission.log(`Step ${step}`);
      try {
        if ((await handler(mission)) === "park") {
          // Announce the exit before the last look at the inbox: reply-event
          // writes the reply and then reads this record, so one of the two
          // sides always sees the other and the reply cannot be lost.
          record({ state: "parking", stats: carried });
          const eventId = mission.state.pending_event_id;
          if (eventId && mission.mailbox.response(eventId)) {
            record({ state: "running", stats: carried });
            continue;
          }
          exitReason = "awaiting_user";
          mission.flush();
          mission.log("Parked: waiting for the user's decision. reply-event restarts the supervisor.");
          return finish(0);
        }
      } catch (err) {
        if (err instanceof MissionAborted || signalCode !== null) throw err;
        const message = err instanceof Error ? err.message : String(err);
        mission.log(`Step ${step} failed: ${message}`);
        if (step === "await_user_decision") throw err;
        escalate(mission, {
          kind: "step_failure",
          title: `Step "${STEP_LABELS[step] ?? step}" failed`,
          reason: truncate(message, 800),
          resumeStep: step,
        });
      }
    }
    return finish(0);
  } catch (err) {
    if (signalCode !== null) return finish(signalCode);
    if (err instanceof MissionAborted) {
      exitReason = "aborted";
      mission.runner.killAll();
      mission.members.settleAll("killed", "Aborted by the operator");
      try {
        mission.saveState({ status: "aborted" });
      } catch (saveErr) {
        mission.log(`Could not persist the aborted state: ${(saveErr as Error).message}`);
      }
      mission.log("Mission aborted; all agent processes were stopped.");
      return finish(0);
    }
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    exitReason = "crashed";
    mission.log(`Supervisor crashed: ${message}`);
    mission.view.raise({ id: "supervisor-crash", kind: "error", title: "The supervisor stopped on an internal error", detail: truncate(message, 600) });
    try {
      mission.saveState({ status: "failed" });
    } catch {
      // the card on disk still names the step to resume from
    }
    return finish(1);
  }
}
