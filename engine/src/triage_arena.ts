import { createHash } from "node:crypto";
import type { PromptSection } from "./beads_state";
import { modelSpec, type ModelsConfig } from "./config";
import { MissionAborted } from "./control";
import { truncate } from "./fsx";
import { Mission, StepFailure, roleTag } from "./mission";
import { detectGates } from "./review_ratchet";
import type { JsonSchema } from "./schema";
import type {
  DagPlan,
  MasterPlan,
  MissionBrief,
  ModelAlias,
  Proposal,
  ProposalCard,
  ProposalSource,
  StressTest,
  Tier,
  ViewProposals,
} from "./types";
import { TIERS } from "./types";
import { validateDag } from "./wave0_worktree";

/**
 * Adaptive triage and the Tri-Model RFC Arena.
 *
 *   Tier S   fast-track: one slice, no planning call at all
 *   Tier M   skip the RFC committee; Master plans the DAG directly
 *   Tier L/XL  blind parallel proposals (Host via mailbox + configured CLI runtimes)
 *              -> stress test -> Master Base-Winner synthesis
 */

// ---------------------------------------------------------------- triage

export interface TriageResult {
  tier: Tier;
  hint: Tier | null;
  reasons: string[];
  signals: { touched_files: number; escalate_hits: string[]; trivial_hits: string[] };
}

const rank = (tier: Tier): number => TIERS.indexOf(tier);
const higher = (a: Tier, b: Tier): Tier => (rank(a) >= rank(b) ? a : b);

/** Distinct file paths the context pack names in its bullet list. */
export function countTouchedFiles(contextPack: string): number {
  const files = new Set<string>();
  for (const line of contextPack.split("\n")) {
    if (!/^\s*[-*]\s/.test(line)) continue;
    for (const match of line.matchAll(/`([^`\s]+)`/g)) {
      const token = match[1];
      if (/^<.*>$/.test(token)) continue; // template placeholder
      if (token.includes("/") || /\.[A-Za-z0-9]{1,6}$/.test(token)) files.add(token);
    }
  }
  return files.size;
}

function keywordHits(text: string, keywords: string[]): string[] {
  return keywords.filter((k) => new RegExp(`(^|[^a-z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`, "i").test(text));
}

/**
 * Deterministic tier classifier. Carbon's hint is trusted as a floor: the
 * engine raises it when the context pack shows more files than the tier can
 * hold, and never lowers it. Keywords only matter when there is no hint,
 * because a hint already reflects a reading of the whole repository.
 */
export function classifyTier(brief: MissionBrief, contextPack: string, tiers: ModelsConfig["tiers"]): TriageResult {
  const text = `${brief.title}\n${brief.objective}`;
  const touched = countTouchedFiles(contextPack);
  const escalate = keywordHits(text, tiers.escalate_keywords);
  const trivial = keywordHits(text, tiers.trivial_keywords);
  const reasons: string[] = [];

  let byFiles: Tier = "S";
  if (touched > (tiers.S.max_files ?? 1)) byFiles = "M";
  if (touched > (tiers.M.max_files ?? 5)) byFiles = "L";
  if (touched > (tiers.L.max_files ?? 20)) byFiles = "XL";

  const hint = brief.tier ?? null;
  let tier: Tier;
  if (hint) {
    tier = higher(hint, byFiles);
    reasons.push(`Carbon hinted Tier ${hint}`);
    if (tier !== hint) reasons.push(`raised to ${tier}: context pack names ${touched} files`);
  } else {
    tier = byFiles;
    if (escalate.length > 0) {
      tier = higher(tier, "L");
      reasons.push(`architecture-scale wording (${escalate.join(", ")})`);
    }
    // Without a hint, only an obviously small edit earns the fast track.
    if (tier === "S" && trivial.length === 0) {
      tier = "M";
      reasons.push("no hint and no sign of a trivial edit: defaulting to M");
    } else {
      reasons.push(`context pack names ${touched} file(s)`);
    }
  }
  return { tier, hint, reasons, signals: { touched_files: touched, escalate_hits: escalate, trivial_hits: trivial } };
}

// ---------------------------------------------------------------- fast track (Tier S)

/** Tier S needs no planner: the brief itself is the single slice. */
export function fastTrackDag(mission: Mission): { dag: DagPlan; model: ModelAlias } {
  const { cfg, brief } = mission;
  const trivial = keywordHits(`${brief.title}\n${brief.objective}`, cfg.models.tiers.trivial_keywords).length > 0;
  const model = trivial ? cfg.models.routing.fast_track.default : cfg.models.routing.fast_track.logic;
  const dag: DagPlan = {
    mission_id: mission.missionId,
    tier: "S",
    summary: `Fast-track single slice: ${brief.title}`,
    gates: detectGates(brief, mission.contextPack, mission.workspace),
    wave0: { contracts: [], files: [] },
    slices: [
      {
        id: "fast-1",
        title: truncate(brief.title, 120),
        squad: trivial ? "trivial" : "medium",
        mode: "standard",
        depends_on: [],
        owned_paths: ["**"],
        spec: brief.objective,
        acceptance_criteria: brief.acceptance_criteria ?? [],
      },
    ],
    browser_qa: null,
  };
  return { dag: cfg.schemas.assert<DagPlan>("dag_plan", dag), model };
}

// ---------------------------------------------------------------- RFC arena

const SOURCES: ProposalSource[] = ["gemini", "claude", "gpt"];

function resolveAuthors(mission: Mission): Record<ProposalSource, { author: string; model: string; member: string }> {
  const { cfg } = mission;
  const claudeSpec = modelSpec(cfg, cfg.models.routing.rfc.claude);
  const gptSpec = modelSpec(cfg, cfg.models.routing.rfc.gpt);
  const hostModel = mission.brief.host_model || mission.members.get("gemini-liaison")?.model || "host-liaison";
  return {
    gemini: { author: hostModel, model: hostModel, member: "gemini-liaison" },
    claude: { author: claudeSpec.display_name, model: claudeSpec.board_model, member: "rfc-fable" },
    gpt: { author: gptSpec.display_name, model: gptSpec.board_model, member: "rfc-astra" },
  };
}

const PROPOSAL_RULES = `You are one of three architects answering the same brief independently. You cannot see the other proposals; do not ask for them.

Design the smallest architecture that fully meets the brief:
- Prefer extending what the repository already has over new abstractions, layers, or dependencies.
- Name the real files and modules you would touch. Inspect the repository (read-only) before answering.
- Call out the shared types or interfaces that must be frozen before parallel work starts (wave0_contracts).
- List concrete risks with their mitigations, not generic caveats.
- estimated_slices is the number of independently mergeable work slices.`;

/** Maps anonymised labels to the real authors, in an order fixed per mission. */
export function anonymise(missionId: string, sources: ProposalSource[]): Record<string, ProposalSource> {
  const ordered = [...sources].sort((a, b) => {
    const ha = createHash("sha1").update(`${missionId}:${a}`).digest("hex");
    const hb = createHash("sha1").update(`${missionId}:${b}`).digest("hex");
    return ha.localeCompare(hb);
  });
  const labels = ["X", "Y", "Z"];
  const map: Record<string, ProposalSource> = {};
  ordered.forEach((source, i) => {
    map[labels[i]] = source;
  });
  return map;
}

/** Accepts a proposal from outside the engine (Gemini via AGY), keeping only schema fields. */
export function coerceProposal(raw: unknown): Proposal | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v) => v !== null && v !== undefined).map(String) : []);
  const summary = typeof r.summary === "string" ? r.summary : typeof r.overview === "string" ? r.overview : "";
  const architecture = typeof r.architecture === "string" ? r.architecture : summary;
  const decisions = list(r.key_decisions ?? r.decisions);
  if (!summary.trim() || decisions.length === 0) return null;
  const slices = Number(r.estimated_slices);
  const proposal: Proposal = {
    summary,
    architecture,
    key_decisions: decisions,
    touched_files: list(r.touched_files ?? r.files),
    risks: list(r.risks),
    estimated_slices: Number.isInteger(slices) && slices >= 1 ? Math.min(slices, 24) : Math.max(1, Math.min(decisions.length, 24)),
  };
  const contracts = list(r.wave0_contracts);
  if (contracts.length) proposal.wave0_contracts = contracts;
  if (typeof r.test_strategy === "string") proposal.test_strategy = r.test_strategy;
  return proposal;
}

function card(meta: { author: string; model: string }, proposal: Proposal): ProposalCard {
  return {
    author: meta.author,
    model: meta.model,
    summary: proposal.summary,
    architecture: proposal.architecture,
    key_decisions: proposal.key_decisions,
    touched_files: proposal.touched_files,
    risks: proposal.risks,
    estimated_slices: proposal.estimated_slices,
    is_base_winner: false,
  };
}

function renderProposals(labels: Record<string, ProposalSource>, proposals: Partial<Record<ProposalSource, Proposal>>): PromptSection[] {
  return Object.entries(labels).map(([label, source]) => {
    const p = proposals[source] as Proposal;
    return {
      title: `Proposal ${label}`,
      priority: 4,
      minBytes: 1500,
      body: [
        `Summary: ${p.summary}`,
        `Architecture: ${p.architecture}`,
        `Key decisions:\n${p.key_decisions.map((d) => `- ${d}`).join("\n")}`,
        `Touched files: ${p.touched_files.join(", ") || "(none listed)"}`,
        `Risks:\n${p.risks.map((d) => `- ${d}`).join("\n") || "- (none listed)"}`,
        `Wave 0 contracts: ${(p.wave0_contracts ?? []).join("; ") || "(none listed)"}`,
        `Estimated slices: ${p.estimated_slices}`,
      ].join("\n"),
    };
  });
}

/** Narrows a string property of a derived provider schema to a fixed set of labels. */
function restrict(schema: JsonSchema, path: string[], labels: string[]): void {
  let node = schema as Record<string, unknown>;
  for (const key of path) {
    const next = node[key];
    if (!next || typeof next !== "object") return;
    node = next as Record<string, unknown>;
  }
  delete node.type;
  node.enum = labels;
}

function patchView(mission: Mission, patch: Partial<ViewProposals>): void {
  mission.view.mutate((view) => {
    view.proposals = { gemini: null, claude: null, gpt: null, stress_test: null, synthesis: null, ...(view.proposals ?? {}), ...patch };
  });
}

export async function runRfcArena(mission: Mission, scoutDir: string): Promise<MasterPlan> {
  const { cfg } = mission;
  const routing = cfg.models.routing;
  const authors = resolveAuthors(mission);
  mission.setPhase(1, "Tri-Model Parallel RFC Arena");
  mission.ensureMember("gemini-liaison", "liaison", { board_model: authors.gemini.model, provider: "antigravity" });
  mission.ensureMember("rfc-fable", "architect", routing.rfc.claude);
  mission.ensureMember("rfc-astra", "architect", routing.rfc.gpt);

  const dispatch = mission.post(
    "fable-master",
    "@gemini-liaison @rfc-fable @rfc-astra Blind parallel RFC: each of you submits an independent proposal for this mission. Do not read each other's work."
  );

  const proposals: Partial<Record<ProposalSource, Proposal>> = {};
  const accept = (source: ProposalSource, proposal: Proposal): void => {
    const stamped: Proposal = { ...proposal, author: authors[source].author, model: authors[source].model };
    proposals[source] = cfg.schemas.assert<Proposal>("proposal", stamped);
    mission.writeArtifact(`proposal_${source}.json`, stamped);
    patchView(mission, { [source]: card(authors[source], stamped) });
    mission.post(authors[source].member, `Proposal submitted (#${dispatch.seq}): ${truncate(stamped.summary, 500)}`, { refs: [dispatch.seq] });
  };

  // A resumed supervisor reuses proposals that already landed on disk.
  for (const source of SOURCES) {
    const saved = mission.readArtifact<Proposal>(`proposal_${source}.json`);
    if (saved && cfg.schemas.issues("proposal", saved).length === 0) {
      proposals[source] = saved;
      patchView(mission, { [source]: card(authors[source], saved) });
    }
  }

  const authorSections = (): PromptSection[] => [
    { body: roleTag("proposal", { mission: mission.missionId }) },
    { body: PROPOSAL_RULES },
    ...mission.briefSections(),
  ];

  const viaGemini = async (): Promise<void> => {
    if (proposals.gemini) return;
    const pending = mission.mailbox.list().find((e) => e.type === "NEED_GEMINI_PROPOSAL");
    const event =
      pending ??
      mission.mailbox.emit("NEED_GEMINI_PROPOSAL", {
        title: mission.brief.title,
        objective: mission.brief.objective,
        acceptance_criteria: mission.brief.acceptance_criteria ?? [],
        constraints: mission.brief.constraints ?? [],
        context_pack: mission.contextPack,
        instructions: PROPOSAL_RULES,
        response_schema: cfg.schemas.providerSchema("proposal", ["author", "model"]),
      });
    mission.members.upsert("gemini-liaison", { status: "working", activity: "Authoring Proposal A (blind)" });
    const timeoutMs = cfg.models.timeouts.event_reply_ms.NEED_GEMINI_PROPOSAL;
    const reply = await mission.mailbox.awaitResponse(event.event_id, { timeoutMs, check: () => mission.control.check() });
    const proposal = reply ? coerceProposal(reply) : null;
    if (proposal) {
      accept("gemini", proposal);
      mission.members.upsert("gemini-liaison", { status: "waiting", activity: "Proposal A delivered" });
    } else {
      mission.members.upsert("gemini-liaison", { status: "waiting", activity: "No usable proposal" });
      mission.view.raise({
        id: "rfc-gemini-missing",
        kind: "warning",
        title: reply ? "Gemini's proposal was not usable" : "Gemini's proposal did not arrive in time",
        detail: "The arena continues with the proposals that were submitted.",
        agent: "gemini-liaison",
      });
    }
  };

  const viaAgent = async (source: "claude" | "gpt", model: ModelAlias): Promise<void> => {
    if (proposals[source]) return;
    try {
      const proposal = await mission.ask<Proposal>({
        agent: authors[source].member,
        role: "proposal",
        model,
        cwd: scoutDir,
        schemaName: "proposal",
        omit: ["author", "model"],
        sections: authorSections(),
        timeoutMs: cfg.models.timeouts.planner_ms,
      });
      accept(source, proposal);
    } catch (err) {
      if (err instanceof MissionAborted) throw err;
      mission.log(`RFC proposal from ${source} failed: ${(err as Error).message}`);
      mission.view.raise({
        id: `rfc-${source}-missing`,
        kind: "warning",
        title: `${authors[source].author} did not produce a proposal`,
        detail: truncate((err as Error).message, 300),
        agent: authors[source].member,
      });
    }
  };

  await Promise.all([viaGemini(), viaAgent("claude", routing.rfc.claude), viaAgent("gpt", routing.rfc.gpt)]);

  const submitted = SOURCES.filter((s) => proposals[s]);
  if (submitted.length === 0) throw new StepFailure("rfc_arena", "No architect produced a usable proposal.");
  const labels = anonymise(mission.missionId, submitted);
  const labelOf = (source: ProposalSource): string => Object.keys(labels).find((l) => labels[l] === source) as string;
  const labelNames = Object.keys(labels);
  const toSource = (label: unknown): unknown => (typeof label === "string" && labels[label] ? labels[label] : label);

  // ---- Astra stress test. Proposals are shown without authorship.
  mission.setPhase(1, "Anti-Overengineering Stress Test");
  mission.ensureMember("astra-stress", "stress-tester", routing.stress_test);
  let stress = mission.readArtifact<StressTest>("stress_test.json");
  if (!stress) {
    const schema = cfg.schemas.providerSchema("stress_test", ["reviewer"]);
    restrict(schema, ["properties", "recommended_base"], labelNames);
    restrict(schema, ["properties", "critiques", "items", "properties", "target"], labelNames);
    try {
      stress = await mission.ask<StressTest>({
        agent: "astra-stress",
        role: "stress_test",
        model: routing.stress_test,
        cwd: scoutDir,
        schemaName: "stress_test",
        providerSchema: schema,
        sections: [
          { body: roleTag("stress_test", { mission: mission.missionId }) },
          {
            body: `Stress-test these anonymous architecture proposals for over-engineering. For each, find the speculative scope: abstractions with one implementation, configurability nobody asked for, new dependencies or services the brief does not need, premature generality. Also flag anything that would not actually meet the brief. Then name the proposal that is the best base to build on (labels: ${labelNames.join(", ")}) and list the complexity that should be pruned from it.`,
          },
          ...mission.briefSections(),
          ...renderProposals(labels, proposals),
        ],
        timeoutMs: cfg.models.timeouts.planner_ms,
        postprocess: (raw) => ({
          ...raw,
          recommended_base: toSource(raw.recommended_base),
          critiques: Array.isArray(raw.critiques)
            ? raw.critiques.map((c) => (c && typeof c === "object" ? { ...c, target: toSource((c as { target?: unknown }).target) } : c))
            : raw.critiques,
        }),
      });
      const stressDisplay = `${modelSpec(cfg, routing.stress_test).display_name} (-s read-only)`;
      stress.reviewer = stressDisplay;
      mission.writeArtifact("stress_test.json", stress);
    } catch (err) {
      if (err instanceof MissionAborted) throw err;
      // The stress test sharpens synthesis but is not required for it.
      mission.log(`Stress test failed: ${(err as Error).message}`);
      stress = null;
    }
  }
  if (stress) {
    const stressDisplay = `${modelSpec(cfg, routing.stress_test).display_name} (-s read-only)`;
    patchView(mission, {
      stress_test: {
        reviewer: stress.reviewer ?? stressDisplay,
        critiques: stress.critiques.map((c) => `[${c.target}] ${c.issue}`),
        pruned_complexity: stress.pruned_complexity,
        recommended_base: stress.recommended_base,
      },
    });
    mission.post("astra-stress", `Stress test: ${truncate(stress.summary, 500)} Recommended base: **${stress.recommended_base}**.`, { refs: [dispatch.seq] });
  }

  // ---- Fable synthesis: one Base Winner, strengths of the others folded in.
  mission.setPhase(1, "Base-Winner Synthesis");
  const schema = cfg.schemas.providerSchema("master_plan", ["mission_id", "synthesizer"]);
  restrict(schema, ["properties", "base_winner"], labelNames);
  restrict(schema, ["properties", "adopted_from_others", "items", "properties", "source"], labelNames);
  restrict(schema, ["properties", "rejected_ideas", "items", "properties", "source"], labelNames);
  const mapSources = (list: unknown): unknown =>
    Array.isArray(list) ? list.map((e) => (e && typeof e === "object" ? { ...e, source: toSource((e as { source?: unknown }).source) } : e)) : list;

  const stressSection: PromptSection[] = stress
    ? [
        {
          title: "Stress-test findings",
          priority: 2,
          body: [
            stress.summary,
            ...stress.critiques.map((c) => `- [${labelOf(c.target as ProposalSource) ?? c.target}] ${c.issue}`),
            `Prune: ${stress.pruned_complexity.join("; ") || "(nothing)"}`,
            `Recommended base: ${labelOf(stress.recommended_base as ProposalSource) ?? stress.recommended_base}`,
          ].join("\n"),
        },
      ]
    : [];

  const plan = await mission.ask<MasterPlan>({
    agent: "fable-master",
    role: "synthesis",
    model: routing.synthesis,
    cwd: scoutDir,
    schemaName: "master_plan",
    providerSchema: schema,
    sections: [
      { body: roleTag("synthesis", { mission: mission.missionId }) },
      {
        body: `Synthesise the master plan. Choose exactly one proposal as the Base Winner (labels: ${labelNames.join(", ")}) and build on its structure. Adopt specific strengths from the other proposals where they improve the base (adopted_from_others, citing the label each came from), and drop what the stress test showed to be speculative. Define the frozen contracts (ids C1, C2, …): the shared types and interfaces that parallel slices will depend on and may not change. Keep the plan as small as the brief allows.`,
      },
      ...mission.briefSections(),
      ...stressSection,
      ...renderProposals(labels, proposals),
    ],
    timeoutMs: cfg.models.timeouts.planner_ms,
    postprocess: (raw) => ({
      ...raw,
      base_winner: toSource(raw.base_winner),
      adopted_from_others: mapSources(raw.adopted_from_others),
      ...(raw.rejected_ideas !== undefined ? { rejected_ideas: mapSources(raw.rejected_ideas) } : {}),
    }),
    validate: (value) => (submitted.includes(value.base_winner) ? [] : [`base_winner must be one of the submitted proposals (${labelNames.join(", ")})`]),
  });
  const masterSynthesizer = `${modelSpec(cfg, cfg.models.routing.master).display_name} Master`;
  plan.mission_id = mission.missionId;
  plan.synthesizer = masterSynthesizer;
  mission.writeArtifact("master_plan.json", plan);

  mission.view.mutate((view) => {
    const p = view.proposals;
    if (!p) return;
    for (const source of SOURCES) {
      const entry = p[source];
      if (entry) entry.is_base_winner = source === plan.base_winner;
    }
    p.synthesis = {
      synthesizer: masterSynthesizer,
      base_winner: plan.base_winner,
      adopted_from_others: plan.adopted_from_others,
      frozen_contracts: plan.frozen_contracts.map((c) => `${c.id} ${c.title}`),
      summary: plan.summary,
    };
  });
  mission.post(
    "fable-master",
    `Synthesis complete. Base Winner: **${authors[plan.base_winner].author}**. ${truncate(plan.summary, 400)}` +
      (plan.adopted_from_others.length ? ` Adopted ${plan.adopted_from_others.length} idea(s) from the other proposals.` : ""),
    { refs: [dispatch.seq] }
  );
  return plan;
}

// ---------------------------------------------------------------- DAG planning

const DAG_RULES = `Plan the work as a dependency DAG of slices. Inspect the repository (read-only) so that paths and commands are real.

Squads (pick by the nature of the work):
- frontend: UI components, layout, styles. Vector graphics are written as SVG/CSS code.
- backend: server logic, data access, SQL, concurrency. A second model wires cross-module integration; list those wiring files in integration_paths.
- hardest: a bug with a failing reproduction (mode "red_to_green", set repro_cmd to a command that exits non-zero while the bug exists) or a genuinely hard algorithm or design (mode "arena": two models implement it in parallel and the empirically better one is merged; benchmark_cmd is an optional tie-breaker).
- medium: standard modules, refactors, unit tests.
- trivial: configuration, type annotations, scaffolding, documentation.
- multimodal: photorealistic or textured raster images only (raster_assets). Icons, logos, diagrams and illustrations are code, not raster.

Rules:
- owned_paths are the only files a slice may write. Slices that can run in the same wave must own disjoint paths. Tests belong to the slice that owns the code they test.
- depends_on expresses real ordering only; independent slices run in parallel.
- spec must be tight and self-contained: the implementer sees the spec, the acceptance criteria and the frozen contracts, not this conversation.
- wave0 holds shared types and interface stubs that two or more slices depend on. List the files it may create in wave0.files. Leave contracts empty if slices share nothing.
- gates are shell commands run from the repository root. Use the repository's real commands; use null where none exists. Never invent a command.
- Set browser_qa only when the mission changes a user-visible web UI that can be served on localhost; otherwise null.
- Use as few slices as the work honestly needs.`;

export async function planDag(mission: Mission, scoutDir: string, plan: MasterPlan | null): Promise<DagPlan> {
  const { cfg } = mission;
  const planSections: PromptSection[] = plan
    ? [
        {
          title: "Master plan to implement",
          priority: 2,
          minBytes: 2000,
          body: [
            plan.summary,
            `Architecture: ${plan.architecture}`,
            `Key decisions:\n${plan.key_decisions.map((d) => `- ${d}`).join("\n")}`,
            `Frozen contracts:\n${plan.frozen_contracts.map((c) => `- ${c.id} ${c.title}: ${c.description}${c.files?.length ? ` (files: ${c.files.join(", ")})` : ""}`).join("\n") || "- (none)"}`,
            `Risks:\n${plan.risks.map((d) => `- ${d}`).join("\n") || "- (none)"}`,
          ].join("\n"),
        },
      ]
    : [];

  const dag = await mission.ask<DagPlan>({
    agent: "fable-master",
    role: "dag_plan",
    model: cfg.models.routing.master,
    cwd: scoutDir,
    schemaName: "dag_plan",
    omit: ["mission_id", "tier"],
    sections: [
      { body: roleTag("dag_plan", { mission: mission.missionId, tier: mission.tier }) },
      { body: DAG_RULES },
      ...mission.briefSections(),
      ...planSections,
    ],
    timeoutMs: cfg.models.timeouts.planner_ms,
    validate: (value) => validateDag(value),
  });
  dag.mission_id = mission.missionId;
  dag.tier = mission.tier;

  // The brief's explicit gates win; a planner that found none falls back to detection.
  const detected = detectGates(mission.brief, mission.contextPack, scoutDir);
  for (const key of ["setup", "typecheck", "build", "lint", "test"] as const) {
    const explicit = mission.brief.gates?.[key];
    if (explicit !== undefined) dag.gates[key] = explicit;
    else if (dag.gates[key] === undefined || dag.gates[key] === null) dag.gates[key] = detected[key] ?? null;
  }
  return cfg.schemas.assert<DagPlan>("dag_plan", dag);
}
