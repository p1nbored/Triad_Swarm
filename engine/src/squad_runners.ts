import { createHash } from "node:crypto";
import { copyFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { AgentOutcome, SubagentSpec } from "./agent_proc";
import type { PromptSection } from "./beads_state";
import { modelSpec } from "./config";
import { MissionAborted } from "./control";
import { ensureDir, firstLine, tail, truncate } from "./fsx";
import { Mission, StepFailure, roleTag } from "./mission";
import { runLocalGate, type GateResult } from "./review_ratchet";
import type { DagPlan, DagSlice, GateCommands, ModelAlias, RasterAsset, SquadName } from "./types";
import { computeWaves, matchesAny, runCommand, type CommandResult, type Worktree } from "./wave0_worktree";

/**
 * The six squads from PLAN.md Section 3, the Wave 0 contract freeze, and the
 * wave loop that turns a DAG into commits on the integration branch.
 *
 * Every slice runs in its own worktree. Agents only edit files; the engine
 * checks path ownership, runs the local gate, commits, verifies the merge in
 * a reconciliation worktree and fast-forwards `triad/<mission_id>`.
 *
 *   frontend    Fable lead commanding Opus subagents (`--agents`), SVG/CSS first
 *   backend     Astra builds the core, then Fable wires the integration layer
 *   hardest     Red-to-Green for bugs; Fable vs Astra dual-worktree arena
 *   medium      Opus
 *   trivial     Sonnet
 *   multimodal  raster assets: GPT image, Gemini (via the outbox), or both
 */

// ---------------------------------------------------------------- naming and prompts

const SQUAD_PREFIX: Record<SquadName, string> = {
  frontend: "fe",
  backend: "be",
  hardest: "core",
  medium: "mid",
  trivial: "triv",
  multimodal: "img",
};

/** `be-astra`; numbered when the DAG has several slices for the same squad. */
export function memberName(dag: DagPlan, slice: DagSlice, model: ModelAlias): string {
  const peers = dag.slices.filter((s) => s.squad === slice.squad);
  const base = `${SQUAD_PREFIX[slice.squad]}-${model}`;
  return peers.length > 1 ? `${base}-${peers.findIndex((s) => s.id === slice.id) + 1}` : base;
}

const WORKER_RULES = `You are implementing one slice of a larger mission inside an isolated Git worktree: your current directory. Other slices are being built in parallel by other agents in their own worktrees.

Rules:
- Write only inside the owned paths listed below. Changes anywhere else are reverted by the harness.
- Frozen contracts are read-only. Build against them; if one looks wrong, say so in your summary instead of changing it.
- Do not run git commit, branch, merge, push or stash. The harness commits your work.
- Never skip, focus (.only), empty or delete a test to make a gate pass. A static scan rejects it.
- Implement exactly the spec. No extra features, abstractions or dependencies.
- Before finishing, run the gate commands listed below if you can, and fix what they report.
- End with a short plain-text summary of what you changed.`;

interface SliceCtx {
  mission: Mission;
  dag: DagPlan;
  slice: DagSlice;
  worktree: Worktree;
  /** Shell commands a Claude worker is allowed to run. */
  allowCommands: string[];
  /** Tier S routes its single slice by `routing.fast_track`. */
  override?: ModelAlias;
}

function gateList(gates: GateCommands): string[] {
  return (["typecheck", "build", "lint", "test"] as const).map((k) => gates[k]).filter((c): c is string => Boolean(c));
}

function contractsSection(mission: Mission, dag: DagPlan): PromptSection[] {
  const fromDag = dag.wave0.contracts.map(
    (c) => `- ${c.id} ${c.title}: ${c.description}${c.files?.length ? ` (defined in ${c.files.join(", ")})` : ""}`
  );
  const lines = fromDag.length > 0 ? fromDag : mission.state.frozen_contracts.map((c) => `- ${c}`);
  return lines.length > 0 ? [{ title: "Frozen contracts (read-only)", body: lines.join("\n"), priority: 2, minBytes: 1500 }] : [];
}

function sliceSections(ctx: SliceCtx, role: string, extra: PromptSection[] = [], owned?: string[]): PromptSection[] {
  const { mission, dag, slice } = ctx;
  const gates = gateList(dag.gates);
  const notes = mission.state.steering_notes ?? [];
  return [
    { body: roleTag(role, { mission: mission.missionId, slice: slice.id, squad: slice.squad }) },
    { body: WORKER_RULES },
    { title: `Slice ${slice.id}: ${slice.title}`, body: slice.spec, priority: 3, minBytes: 6000 },
    {
      title: "Acceptance criteria",
      body: slice.acceptance_criteria.map((c) => `- ${c}`).join("\n"),
    },
    { title: "Owned paths (the only files you may write)", body: (owned ?? slice.owned_paths).map((p) => `- ${p}`).join("\n") },
    ...contractsSection(mission, dag),
    { title: "Gate commands (run from the current directory)", body: gates.map((g) => `- ${g}`).join("\n") },
    ...extra,
    {
      title: "Steering notes from the human operator (newest last; these override earlier instructions)",
      body: notes.map((n) => `- ${n}`).join("\n"),
    },
  ];
}

const summarise = (outcome: AgentOutcome): string => truncate(outcome.text.trim() || "(no summary returned)", 600);

function renderRun(result: CommandResult, max = 4000): string {
  const status = result.timedOut ? "TIMED OUT" : `exit ${result.code}`;
  return `$ ${result.command}\n[${status} in ${(result.durationMs / 1000).toFixed(1)}s]\n${tail(result.output, max)}`;
}

// ---------------------------------------------------------------- gate with repair loop

interface Repairer {
  agent: string;
  model: ModelAlias;
}

interface Gated {
  ok: boolean;
  gate: GateResult;
  notes: string[];
}

/**
 * Runs the local gate; on failure the owning agent gets the failure output and
 * a bounded number of repair attempts. Out-of-bounds edits are reverted by the
 * engine first, which costs no tokens.
 */
async function gateAndRepair(
  mission: Mission,
  opts: {
    worktree: Worktree;
    ownedPaths: string[] | null;
    gates: GateCommands;
    repairer: Repairer;
    allowCommands: string[];
    sections: (failure: string) => PromptSection[];
  }
): Promise<Gated> {
  const max = mission.cfg.models.review.max_gate_repair_attempts;
  const notes: string[] = [];
  const check = (): Promise<GateResult> =>
    runLocalGate(mission, { worktree: opts.worktree.path, baseSha: opts.worktree.baseSha, ownedPaths: opts.ownedPaths, gates: opts.gates });

  for (let attempt = 0; ; attempt += 1) {
    let gate = await check();
    let reverted: string[] = [];
    if (!gate.ok && gate.stage === "paths") {
      reverted = gate.violations;
      mission.git.revertPaths(opts.worktree.path, opts.worktree.baseSha, reverted);
      notes.push(`Reverted out-of-bounds edits: ${reverted.join(", ")}`);
      mission.log(`${opts.repairer.agent}: reverted out-of-bounds edits ${reverted.join(", ")}`);
      gate = await check();
    }
    if (gate.ok) return { ok: true, gate, notes };
    if (attempt >= max) return { ok: false, gate, notes };

    mission.members.upsert(opts.repairer.agent, {
      status: "working",
      activity: `Local gate failed (${gate.stage}) · repair ${attempt + 1}/${max}`,
    });
    const failure = [
      reverted.length > 0
        ? `These edits were outside your owned paths and have been reverted. Do not repeat them: ${reverted.join(", ")}`
        : "",
      gate.failure,
    ]
      .filter(Boolean)
      .join("\n\n");
    const outcome = await mission.work({
      agent: opts.repairer.agent,
      model: opts.repairer.model,
      cwd: opts.worktree.path,
      timeoutMs: mission.cfg.models.timeouts.worker_ms,
      allowCommands: opts.allowCommands,
      sections: opts.sections(failure),
    });
    if (!outcome.ok) notes.push(`Repair attempt ${attempt + 1} errored: ${truncate(outcome.error ?? "error", 200)}`);
  }
}

// ---------------------------------------------------------------- squad pipelines

interface PipelineResult {
  ok: boolean;
  error?: string;
  summary: string;
  owners: string[];
  repairer: Repairer;
  /** Evidence appended to the slice's test proof (Red-to-Green runs). */
  proofExtra?: string;
}

async function runWorker(
  ctx: SliceCtx,
  opts: {
    agent: string;
    model: ModelAlias;
    memberRole: string;
    role: string;
    owned?: string[];
    extra?: PromptSection[];
    subagents?: Record<string, SubagentSpec>;
    subagentMember?: string;
  }
): Promise<AgentOutcome> {
  const { mission, worktree } = ctx;
  mission.ensureMember(opts.agent, opts.memberRole, opts.model, "working");
  return mission.work({
    agent: opts.agent,
    model: opts.model,
    cwd: worktree.path,
    timeoutMs: mission.cfg.models.timeouts.worker_ms,
    allowCommands: ctx.allowCommands,
    subagents: opts.subagents,
    subagentMember: opts.subagentMember,
    sections: sliceSections(ctx, opts.role, opts.extra ?? [], opts.owned),
  });
}

async function solo(ctx: SliceCtx, model: ModelAlias, memberRole: string, extra: PromptSection[] = []): Promise<PipelineResult> {
  const agent = memberName(ctx.dag, ctx.slice, model);
  const outcome = await runWorker(ctx, { agent, model, memberRole, role: "worker", extra });
  return { ok: outcome.ok, error: outcome.error, summary: summarise(outcome), owners: [agent], repairer: { agent, model } };
}

/** Squad 1. Fable owns tokens and layout and fans component work out to Opus subagents. */
async function frontend(ctx: SliceCtx): Promise<PipelineResult> {
  const { mission, dag, slice } = ctx;
  const squad = mission.cfg.models.routing.squads.frontend;
  const lead = memberName(dag, slice, squad.lead);
  const sub = memberName(dag, slice, squad.subagent);
  mission.ensureMember(sub, "frontend-subagent", squad.subagent);
  const outcome = await runWorker(ctx, {
    agent: lead,
    model: squad.lead,
    memberRole: "frontend-lead",
    role: "frontend_lead",
    subagentMember: sub,
    subagents: {
      "ui-builder": {
        description:
          "Implements one UI component or view from a tight spec, using the design tokens and file paths it is given. Launch several in parallel for independent components.",
        prompt:
          "You implement exactly the UI component you are asked for, in exactly the files you are told to write, using the design tokens you are given. Icons, logos and illustrations are inline SVG or CSS written as code, never raster placeholders. Do not touch other files and do not run git. Reply with a one-paragraph summary of what you built.",
        model: modelSpec(mission.cfg, squad.subagent).slug,
      },
    },
    extra: [
      {
        title: "How to run this slice",
        body: `You lead the frontend squad. First settle the design tokens (colour, type, spacing, radius, motion) and the layout architecture yourself. Then delegate independent components to \`ui-builder\` subagents, several at once where they do not share files, giving each its files, its spec and the tokens. Integrate and polish their output yourself.
- Vector graphics, icons, logos, charts and illustrations are SVG/CSS code. Never add a placeholder raster image.
- Follow the repository's existing component and styling conventions.
- The UI must be accessible: semantic elements, labelled controls, visible focus, sufficient contrast.`,
      },
    ],
  });
  mission.members.upsert(sub, { status: "waiting", activity: outcome.ok ? "Subagent work integrated by the lead" : "Idle" });
  return { ok: outcome.ok, error: outcome.error, summary: summarise(outcome), owners: [lead, sub], repairer: { agent: lead, model: squad.lead } };
}

/**
 * Squad 2. The two models never co-edit a layer: Astra builds the core from
 * the frozen contracts, then Fable wires the integration paths. The engine
 * enforces the boundary by reverting anything written across it.
 */
async function backend(ctx: SliceCtx): Promise<PipelineResult> {
  const { mission, dag, slice, worktree } = ctx;
  const { git } = mission;
  const squad = mission.cfg.models.routing.squads.backend;
  const core = memberName(dag, slice, squad.core);
  const integrationPaths = slice.integration_paths ?? [];
  const repairer = { agent: core, model: squad.core };

  const coreOutcome = await runWorker(ctx, {
    agent: core,
    model: squad.core,
    memberRole: "backend-core",
    role: "backend_core",
    extra:
      integrationPaths.length > 0
        ? [
            {
              title: "Layer boundary",
              body: `You build the core logic. The integration layer is wired by another engineer after you, so do not write these paths:\n${integrationPaths.map((p) => `- ${p}`).join("\n")}\nExpose what the integration layer needs through the frozen contracts.`,
            },
          ]
        : [],
  });
  if (!coreOutcome.ok || integrationPaths.length === 0) {
    return { ok: coreOutcome.ok, error: coreOutcome.error, summary: summarise(coreOutcome), owners: [core], repairer };
  }

  const crossed = git.changedFiles(worktree.path, worktree.baseSha).filter((f) => matchesAny(f, integrationPaths));
  if (crossed.length > 0) git.revertPaths(worktree.path, worktree.baseSha, crossed);
  const coreSha = git.commitAll(worktree.path, `triad(${slice.id}): core`) ?? git.head(worktree.path);

  const wiring = memberName(dag, slice, squad.integration);
  const wiringOutcome = await runWorker(ctx, {
    agent: wiring,
    model: squad.integration,
    memberRole: "backend-integration",
    role: "backend_integration",
    owned: integrationPaths,
    extra: [
      {
        title: "Layer boundary",
        body: "The core logic for this slice is already written and committed in this worktree. Wire it into the rest of the system through the integration paths only. Do not edit the core; if it is wrong, say so in your summary.",
      },
      { title: "What the core engineer reported", body: summarise(coreOutcome), priority: 4 },
    ],
  });
  const stray = git.changedFiles(worktree.path, coreSha).filter((f) => !matchesAny(f, integrationPaths));
  if (stray.length > 0) git.revertPaths(worktree.path, coreSha, stray);

  return {
    ok: wiringOutcome.ok,
    error: wiringOutcome.error,
    summary: `${summarise(coreOutcome)}\nIntegration: ${summarise(wiringOutcome)}`,
    owners: [core, wiring],
    repairer,
  };
}

/**
 * Squad 3, bug fixes. The reproduction must be seen failing before the fix
 * and passing after it; the engine runs it both times, so the proof does not
 * depend on an agent's account of what happened.
 */
async function redToGreen(ctx: SliceCtx): Promise<PipelineResult> {
  const { mission, dag, slice, worktree } = ctx;
  const cfg = mission.cfg;
  const model = cfg.models.routing.squads.hardest.primary;
  const agent = memberName(dag, slice, model);
  const repairer = { agent, model };
  const repro = slice.repro_cmd as string;
  const owners = [agent];
  mission.ensureMember(agent, "core-engineer", model);

  const run = async (): Promise<CommandResult> => {
    await mission.control.gate();
    const result = await runCommand(repro, worktree.path, cfg.models.timeouts.gate_command_ms);
    mission.control.check();
    return result;
  };
  const fail = (error: string, summary = ""): PipelineResult => ({ ok: false, error, summary, owners, repairer });

  let red = await run();
  if (red.ok) {
    const authored = await runWorker(ctx, {
      agent,
      model,
      memberRole: "core-engineer",
      role: "red",
      extra: [
        {
          title: "Red phase",
          body: `The reproduction command \`${repro}\` currently passes, so the bug is not captured yet. Write or correct the failing reproduction test only. Do not fix the bug in this step. The command must exit non-zero because of the bug itself.`,
        },
      ],
    });
    if (!authored.ok) return fail(authored.error ?? "red phase failed");
    red = await run();
    if (red.ok) return fail(`Red-to-Green: \`${repro}\` passes before any fix, so the bug is not reproduced.`);
  }
  mission.post(agent, `RED proven for slice \`${slice.id}\`: \`${repro}\` fails (${red.timedOut ? "timed out" : `exit ${red.code}`}).`);

  const attempts = cfg.models.review.max_gate_repair_attempts + 1;
  let failing = renderRun(red);
  let last: AgentOutcome | null = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    last = await runWorker(ctx, {
      agent,
      model,
      memberRole: "core-engineer",
      role: "green",
      extra: [
        {
          title: "Green phase",
          body: `The reproduction command \`${repro}\` fails as shown below. Fix the root cause so that it exits 0. Do not weaken, skip or delete the reproduction.`,
        },
        { title: attempt === 0 ? "Failing reproduction" : "Reproduction is still failing", body: failing, priority: 4, keepTail: true, minBytes: 2000 },
      ],
    });
    const green = await run();
    if (green.ok) {
      mission.post(agent, `GREEN for slice \`${slice.id}\`: \`${repro}\` now passes.`);
      mission.writeArtifact(`slices/${slice.id}/red_to_green.json`, {
        repro_cmd: repro,
        red: { code: red.code, timed_out: red.timedOut, output: tail(red.output, 4000) },
        green: { code: green.code, output: tail(green.output, 4000), fix_attempts: attempt + 1 },
      });
      return {
        ok: true,
        summary: summarise(last),
        owners,
        repairer,
        proofExtra: `Red-to-Green (run by the harness)\nBefore the fix:\n${renderRun(red, 1200)}\n\nAfter the fix:\n${renderRun(green, 1200)}`,
      };
    }
    failing = renderRun(green);
  }
  return fail(`Red-to-Green: \`${repro}\` still fails after ${attempts} fix attempt(s).`, last ? summarise(last) : "");
}

/** Squad 3 without a reproduction or an arena: the primary model alone. */
function hardest(ctx: SliceCtx): Promise<PipelineResult> {
  if (ctx.slice.mode === "red_to_green" && ctx.slice.repro_cmd) return redToGreen(ctx);
  return solo(ctx, ctx.mission.cfg.models.routing.squads.hardest.primary, "core-engineer");
}

// ---------------------------------------------------------------- multimodal (squad 6)

function nonEmptyFile(file: string): boolean {
  try {
    return statSync(file).size > 0;
  } catch {
    return false;
  }
}

/** Paths an image reply may carry, in the shapes AGY's image-generator reports them. */
function replyPaths(reply: Record<string, unknown>): string[] {
  const out: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === "string" && value.trim()) out.push(value.trim());
    else if (value && typeof value === "object" && typeof (value as { path?: unknown }).path === "string") out.push((value as { path: string }).path);
  };
  for (const key of ["path", "file", "image_path", "output_path"]) push(reply[key]);
  for (const key of ["paths", "files", "images", "assets"]) if (Array.isArray(reply[key])) (reply[key] as unknown[]).forEach(push);
  return out;
}

async function generateAssets(ctx: SliceCtx, assets: RasterAsset[]): Promise<PipelineResult> {
  const { mission, dag, slice, worktree } = ctx;
  const cfg = mission.cfg;
  const gptModel = cfg.models.routing.squads.multimodal.gpt_image;
  const gptAgent = memberName(dag, slice, gptModel);
  const repairer = { agent: gptAgent, model: gptModel };
  const owners = new Set<string>();
  const produced: string[] = [];

  const viaGpt = async (rel: string, brief: string): Promise<boolean> => {
    owners.add(gptAgent);
    await runWorker(ctx, {
      agent: gptAgent,
      model: gptModel,
      memberRole: "image-generator",
      role: "image_gen",
      owned: [rel],
      extra: [
        {
          title: "Raster asset to generate",
          body: `Generate one raster image with your image generation tool and save it at \`${rel}\` (relative to the current directory). Write nothing else.\nBrief: ${brief}\nDo not substitute an SVG, a gradient or a placeholder. If you cannot generate images in this environment, say so and write no file.`,
        },
      ],
    });
    return nonEmptyFile(join(worktree.path, rel));
  };

  const viaGemini = async (rel: string, brief: string): Promise<boolean> => {
    const dest = join(worktree.path, rel);
    owners.add("gemini-liaison");
    const hostModel = mission.brief.host_model || mission.members.get("gemini-liaison")?.model || "host-liaison";
    mission.ensureMember("gemini-liaison", "liaison", { board_model: hostModel, provider: "antigravity" });
    const event = mission.mailbox.emit("NEED_IMAGE_GEN", {
      slice_id: slice.id,
      brief,
      output_path: dest,
      relative_path: rel,
      worktree: worktree.path,
      instructions: "Generate the raster image for this brief and save it at output_path, or return the generated file's path in `paths`.",
    });
    mission.post("fable-master", `@gemini-liaison Raster asset needed for slice \`${slice.id}\`: ${truncate(brief, 200)} (event \`${event.event_id}\`).`);
    const reply = await mission.mailbox.awaitResponse(event.event_id, {
      timeoutMs: cfg.models.timeouts.event_reply_ms.NEED_IMAGE_GEN,
      check: () => mission.control.check(),
    });
    if (!reply) return false;
    if (nonEmptyFile(dest)) return true;
    for (const candidate of replyPaths(reply)) {
      const source = isAbsolute(candidate) ? candidate : resolve(mission.workspace, candidate);
      if (nonEmptyFile(source)) {
        ensureDir(dirname(dest));
        copyFileSync(source, dest);
        return true;
      }
    }
    return false;
  };

  for (const asset of assets) {
    const rel = asset.path.replace(/^\.\//, "");
    if (!matchesAny(rel, slice.owned_paths)) {
      return { ok: false, error: `Raster asset ${rel} is outside the slice's owned paths.`, summary: "", owners: [...owners], repairer };
    }
    const target = join(worktree.path, rel);
    ensureDir(dirname(target));
    let ok = false;

    if (asset.engine === "gpt") {
      ok = await viaGpt(rel, asset.brief);
    } else if (asset.engine === "gemini") {
      ok = await viaGemini(rel, asset.brief);
    } else {
      // Dual-engine arena: both candidates are produced, then judged without their origin.
      const ext = extname(rel);
      const stem = ext ? rel.slice(0, -ext.length) : rel;
      const swap = createHash("sha1").update(`${mission.missionId}:${rel}`).digest()[0] % 2 === 1;
      const files = { A: `${stem}.cand-a${ext}`, B: `${stem}.cand-b${ext}` };
      const engines = swap ? { A: "gemini", B: "gpt" } : { A: "gpt", B: "gemini" };
      const make = (label: "A" | "B"): Promise<boolean> =>
        engines[label] === "gpt" ? viaGpt(files[label], asset.brief) : viaGemini(files[label], asset.brief);
      const [hasA, hasB] = await Promise.all([make("A"), make("B")]);

      let winner: "A" | "B" | null = hasA ? "A" : hasB ? "B" : null;
      if (hasA && hasB) {
        try {
          const pick = await mission.ask<{ winner: "A" | "B"; reason: string }>({
            agent: "fable-master",
            role: "asset_pick",
            model: cfg.models.routing.judge,
            cwd: worktree.path,
            schemaName: "arena_pick",
            sections: [
              { body: roleTag("asset_pick", { mission: mission.missionId, slice: slice.id }) },
              {
                body: `Two candidate images were generated for the same brief. Open both files, compare them against the brief, and pick the better one. Judge only the images.\nBrief: ${asset.brief}\nCandidate A: ${files.A}\nCandidate B: ${files.B}`,
              },
            ],
            timeoutMs: cfg.models.timeouts.judge_ms,
          });
          winner = pick.winner;
          mission.post("fable-master", `Image arena for \`${rel}\`: the ${engines[pick.winner]} candidate wins. ${truncate(pick.reason, 240)}`);
        } catch (err) {
          if (err instanceof MissionAborted) throw err;
          mission.log(`Image arena judge failed for ${rel}: ${(err as Error).message}`);
        }
      }
      if (winner) {
        renameSync(join(worktree.path, files[winner]), target);
        ok = true;
      }
      for (const label of ["A", "B"] as const) rmSync(join(worktree.path, files[label]), { force: true });
    }

    if (!ok) {
      return { ok: false, error: `No image was produced for ${rel} (engine: ${asset.engine}).`, summary: "", owners: [...owners], repairer };
    }
    produced.push(rel);
  }
  return { ok: true, summary: `Generated ${produced.length} raster asset(s): ${produced.join(", ")}`, owners: [...owners], repairer };
}

function multimodal(ctx: SliceCtx): Promise<PipelineResult> {
  return generateAssets(ctx, ctx.slice.raster_assets ?? []);
}

function pipelineFor(ctx: SliceCtx): Promise<PipelineResult> {
  const routing = ctx.mission.cfg.models.routing.squads;
  if (ctx.override) return solo(ctx, ctx.override, "fast-track");
  switch (ctx.slice.squad) {
    case "frontend":
      return frontend(ctx);
    case "backend":
      return backend(ctx);
    case "hardest":
      return hardest(ctx);
    case "medium":
      return solo(ctx, routing.medium.worker, "engineer");
    case "trivial":
      return solo(ctx, routing.trivial.worker, "engineer");
    case "multimodal":
      return multimodal(ctx);
  }
}

// ---------------------------------------------------------------- slice lifecycle

export interface SliceOutcome {
  slice: DagSlice;
  ok: boolean;
  worktreeId: string;
  branch: string;
  baseSha: string;
  /** Head of the slice branch, or null when the slice needed no change. */
  commit: string | null;
  files: string[];
  owners: string[];
  summary: string;
  proof: string;
  error?: string;
}

function allowedCommands(dag: DagPlan, slice: DagSlice): string[] {
  return [...gateList(dag.gates), slice.repro_cmd, slice.benchmark_cmd].filter((c): c is string => Boolean(c));
}

function failed(ctx: SliceCtx, owners: string[], error: string, summary = ""): SliceOutcome {
  const { mission, slice, worktree } = ctx;
  mission.view.upsertWorkstream({ id: slice.id, status: "failed", summary: truncate(error, 300), owners, owner: owners[0] });
  mission.log(`Slice ${slice.id} failed: ${error}`);
  return {
    slice,
    ok: false,
    worktreeId: worktree.id,
    branch: worktree.branch,
    baseSha: worktree.baseSha,
    commit: null,
    files: [],
    owners,
    summary,
    proof: "",
    error,
  };
}

async function runSetup(ctx: SliceCtx): Promise<string | null> {
  const setup = ctx.dag.gates.setup;
  if (!setup) return null;
  await ctx.mission.control.gate();
  const result = await runCommand(setup, ctx.worktree.path, ctx.mission.cfg.models.timeouts.gate_command_ms);
  ctx.mission.control.check();
  return result.ok ? null : `Setup command failed:\n${renderRun(result, 1500)}`;
}

/** Gate, commit, and describe a slice whose pipeline has finished writing. */
async function finishSlice(ctx: SliceCtx, pipe: PipelineResult): Promise<SliceOutcome> {
  const { mission, dag, slice, worktree } = ctx;
  const { git } = mission;
  mission.view.upsertWorkstream({ id: slice.id, status: "review", summary: "Local anti-cheat gate", owners: pipe.owners, owner: pipe.owners[0] });

  const gated = await gateAndRepair(mission, {
    worktree,
    ownedPaths: slice.owned_paths,
    gates: dag.gates,
    repairer: pipe.repairer,
    allowCommands: ctx.allowCommands,
    sections: (failure) =>
      sliceSections(ctx, "repair", [
        {
          title: "The local gate rejected your change. Fix exactly this",
          body: failure,
          priority: 4,
          keepTail: true,
          minBytes: 3000,
        },
      ]),
  });
  if (!gated.ok) {
    const max = mission.cfg.models.review.max_gate_repair_attempts;
    mission.writeArtifact(`slices/${slice.id}/gate_failure.json`, { stage: gated.gate.stage, failure: gated.gate.failure, notes: gated.notes });
    return failed(ctx, pipe.owners, `Local gate (${gated.gate.stage}) still failing after ${max} repair attempt(s): ${truncate(firstLine(gated.gate.failure), 240)}`, pipe.summary);
  }

  const files = git.changedFiles(worktree.path, worktree.baseSha);
  git.commitAll(worktree.path, `triad(${slice.id}): ${truncate(slice.title, 60)}`);
  const head = git.head(worktree.path);
  const proof = [gated.gate.proof, pipe.proofExtra].filter(Boolean).join("\n\n");
  mission.view.upsertWorkstream({
    id: slice.id,
    status: "review",
    summary: truncate(firstLine(pipe.summary), 300),
    files,
    owners: pipe.owners,
    owner: pipe.owners[0],
    progress: 0.9,
  });
  return {
    slice,
    ok: true,
    worktreeId: worktree.id,
    branch: worktree.branch,
    baseSha: worktree.baseSha,
    commit: head === worktree.baseSha ? null : head,
    files,
    owners: pipe.owners,
    summary: pipe.summary,
    proof,
  };
}

/**
 * Squad 3, hard algorithms and designs: both models implement the slice in
 * their own worktrees and the empirically better result is merged. Passing the
 * gate is required; then the benchmark decides, then the smaller change.
 */
async function arenaSlice(mission: Mission, dag: DagPlan, slice: DagSlice): Promise<SliceOutcome> {
  const { git, cfg } = mission;
  const squad = cfg.models.routing.squads.hardest;
  const contenders = Array.from(new Set([squad.primary, squad.challenger]));
  const allowCommands = allowedCommands(dag, slice);

  interface Entry {
    model: ModelAlias;
    ctx: SliceCtx;
    outcome: SliceOutcome;
    bench: CommandResult | null;
    churn: number;
  }

  const entries = await Promise.all(
    contenders.map(async (model): Promise<Entry> => {
      const id = `${slice.id}--${model}`;
      git.removeWorktree(id);
      const ctx: SliceCtx = { mission, dag, slice, worktree: git.provisionWorktree(id), allowCommands };
      const agent = memberName(dag, slice, model);
      const none = { bench: null, churn: Number.MAX_SAFE_INTEGER };
      try {
        const setupError = await runSetup(ctx);
        if (setupError) return { model, ctx, outcome: failed(ctx, [agent], setupError), ...none };
        const work = await runWorker(ctx, {
          agent,
          model,
          memberRole: "arena-contender",
          role: "arena",
          extra: [
            {
              title: "Arena",
              body: "Another engineer is implementing this same slice independently. The result that passes the gates and measures better is the one that ships, so correctness first, then performance, then simplicity.",
            },
          ],
        });
        if (!work.ok) return { model, ctx, outcome: failed(ctx, [agent], work.error ?? "agent failed", summarise(work)), ...none };
        const outcome = await finishSlice(ctx, { ok: true, summary: summarise(work), owners: [agent], repairer: { agent, model } });
        if (!outcome.ok) return { model, ctx, outcome, ...none };
        let bench: CommandResult | null = null;
        if (slice.benchmark_cmd) {
          await mission.control.gate();
          bench = await runCommand(slice.benchmark_cmd, ctx.worktree.path, cfg.models.timeouts.gate_command_ms);
          mission.control.check();
        }
        const stat = outcome.commit ? git.git(["diff", "--shortstat", `${outcome.baseSha}..${outcome.commit}`]) : "";
        const churn = Array.from(stat.matchAll(/(\d+) (?:insertion|deletion)/g)).reduce((sum, m) => sum + Number(m[1]), 0);
        return { model, ctx, outcome, bench, churn };
      } catch (err) {
        if (err instanceof MissionAborted) throw err;
        return { model, ctx, outcome: failed(ctx, [agent], (err as Error).message), ...none };
      }
    })
  );

  const viable = entries.filter((e) => e.outcome.ok);
  const owners = entries.flatMap((e) => e.outcome.owners);
  if (viable.length === 0) {
    const error = `Arena: no contender passed the gate. ${entries.map((e) => `${e.model}: ${e.outcome.error}`).join(" | ")}`;
    mission.view.upsertWorkstream({ id: slice.id, status: "failed", summary: truncate(error, 300), owners });
    return { ...entries[0].outcome, owners, error };
  }

  const benchOk = (e: Entry): number => (e.bench ? (e.bench.ok ? 0 : 1) : 0);
  const benchMs = (e: Entry): number => (e.bench?.ok ? e.bench.durationMs : 0);
  const ranked = [...viable].sort((a, b) => benchOk(a) - benchOk(b) || benchMs(a) - benchMs(b) || a.churn - b.churn);
  const winner = ranked[0];
  const basis =
    viable.length === 1
      ? "the only contender to pass the local gate"
      : slice.benchmark_cmd && benchOk(ranked[0]) + benchMs(ranked[0]) !== benchOk(ranked[1]) + benchMs(ranked[1])
        ? `benchmark \`${slice.benchmark_cmd}\`: ${ranked.map((e) => `${e.model} ${e.bench?.ok ? `${e.bench.durationMs}ms` : "failed"}`).join(" vs ")}`
        : `both passed; smaller change (${ranked.map((e) => `${e.model} ${e.churn} lines`).join(" vs ")})`;

  mission.writeArtifact(`slices/${slice.id}/arena.json`, {
    winner: winner.model,
    basis,
    contenders: entries.map((e) => ({
      model: e.model,
      passed_gate: e.outcome.ok,
      error: e.outcome.error ?? null,
      benchmark_ms: e.bench?.ok ? e.bench.durationMs : null,
      changed_lines: e.outcome.ok ? e.churn : null,
    })),
  });
  mission.post("fable-master", `Arena result for slice \`${slice.id}\`: **${modelSpec(cfg, winner.model).display_name}** wins (${basis}).`);
  for (const entry of entries) if (entry !== winner) git.removeWorktree(entry.ctx.worktree.id);
  return { ...winner.outcome, owners, proof: `${winner.outcome.proof}\n\nArena: ${basis}` };
}

async function runSlice(mission: Mission, dag: DagPlan, slice: DagSlice, override?: ModelAlias): Promise<SliceOutcome> {
  const { git } = mission;
  mission.view.upsertWorkstream({ id: slice.id, title: slice.title, squad: slice.squad, status: "running", progress: 0.1 });
  if (slice.squad === "hardest" && slice.mode === "arena" && !override) return arenaSlice(mission, dag, slice);

  // A slice that is not in completed_slices starts clean, also after a restart.
  git.removeWorktree(slice.id);
  const ctx: SliceCtx = { mission, dag, slice, worktree: git.provisionWorktree(slice.id), allowCommands: allowedCommands(dag, slice), override };
  mission.view.upsertWorkstream({ id: slice.id, worktree: ctx.worktree.path });
  try {
    const setupError = await runSetup(ctx);
    if (setupError) return failed(ctx, [], setupError);
    let pipe = await pipelineFor(ctx);
    if (pipe.ok && slice.squad !== "multimodal" && slice.raster_assets?.length) {
      const assets = await generateAssets(ctx, slice.raster_assets);
      pipe = { ...pipe, ok: assets.ok, error: assets.error, owners: Array.from(new Set([...pipe.owners, ...assets.owners])), summary: `${pipe.summary}\n${assets.summary}`.trim() };
    }
    if (!pipe.ok) return failed(ctx, pipe.owners, pipe.error ?? "agent failed", pipe.summary);
    return await finishSlice(ctx, pipe);
  } catch (err) {
    if (err instanceof MissionAborted) throw err;
    return failed(ctx, [], (err as Error).message);
  }
}

// ---------------------------------------------------------------- Wave 0

/**
 * Freezes the shared types and interface stubs every parallel slice builds
 * against: Fable writes them in a dedicated worktree, the engine verifies the
 * typecheck, commits, and fast-forwards the integration branch.
 */
export async function freezeWave0(mission: Mission, dag: DagPlan): Promise<{ sha: string; frozen: string[] }> {
  const { git, cfg } = mission;
  const contracts = dag.wave0.contracts;
  const frozen = contracts.length > 0 ? contracts.map((c) => `${c.id} ${c.title}`) : mission.state.frozen_contracts;
  if (contracts.length === 0 && dag.wave0.files.length === 0) {
    mission.post("fable-master", "Wave 0: the slices share no contract, so there is nothing to freeze.");
    return { sha: git.integrationTip(), frozen };
  }

  mission.setPhase(1, "Wave 0 Contract Freeze");
  git.removeWorktree("_wave0");
  const worktree = git.provisionWorktree("_wave0");
  const owned = dag.wave0.files.length > 0 ? dag.wave0.files : ["**"];
  // Stubs have no behaviour to test yet; the freeze is verified by the type checker (or the build).
  const gates: GateCommands = { typecheck: dag.gates.typecheck, build: dag.gates.typecheck ? null : dag.gates.build, lint: null, test: null };
  const allowCommands = gateList(gates);
  const model = cfg.models.routing.wave0;
  const sections = (extra: PromptSection[]): PromptSection[] => [
    { body: roleTag("wave0", { mission: mission.missionId }) },
    {
      body: `Freeze the Wave 0 contracts in this Git worktree (your current directory). Parallel slices will be built against exactly what you write here, by engineers who cannot talk to each other.
- Write only shared type definitions, interface declarations and function or class stubs with their final signatures. Stub bodies throw a clear "not implemented" error or return the simplest valid value.
- No business logic, no tests, no behaviour.
- Write only the files listed. Do not run git; the harness commits.
- The result must pass the gate command(s) below.
- End with a one-paragraph summary.`,
    },
    {
      title: "Contracts to freeze",
      priority: 2,
      minBytes: 3000,
      body: contracts.map((c) => `- ${c.id} ${c.title}: ${c.description}${c.files?.length ? ` (files: ${c.files.join(", ")})` : ""}`).join("\n"),
    },
    { title: "Files you may write", body: owned.map((f) => `- ${f}`).join("\n") },
    { title: "Gate commands", body: allowCommands.map((g) => `- ${g}`).join("\n") },
    ...mission.briefSections(),
    ...extra,
  ];

  mission.post("fable-master", `Wave 0: freezing ${contracts.length} shared contract(s) before parallel work starts.`);
  const outcome = await mission.work({ agent: "fable-master", model, cwd: worktree.path, timeoutMs: cfg.models.timeouts.worker_ms, allowCommands, sections: sections([]) });
  if (!outcome.ok) throw new StepFailure("wave0_freeze", `Wave 0 freeze failed: ${outcome.error}`);

  const gated = await gateAndRepair(mission, {
    worktree,
    ownedPaths: owned,
    gates,
    repairer: { agent: "fable-master", model },
    allowCommands,
    sections: (failure) => sections([{ title: "The gate rejected the stubs. Fix exactly this", body: failure, priority: 4, keepTail: true, minBytes: 3000 }]),
  });
  if (!gated.ok) throw new StepFailure("wave0_freeze", `Wave 0 stubs do not pass the gate: ${truncate(firstLine(gated.gate.failure), 300)}`);

  const sha = git.commitAll(worktree.path, "triad(wave0): freeze shared contracts");
  if (sha) git.fastForwardIntegration(sha);
  git.removeWorktree("_wave0");
  mission.post("fable-master", `Wave 0 frozen${sha ? ` at \`${sha.slice(0, 10)}\`` : " (no file changes were needed)"}: ${frozen.join("; ") || "no contracts"}.`);
  return { sha: git.integrationTip(), frozen };
}

// ---------------------------------------------------------------- wave loop

export interface WaveRunResult {
  ok: boolean;
  failures: string[];
  /** Gate evidence for the tree now at the integration tip. */
  proof: string;
  head: string;
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

/**
 * Lands a wave's slices on the integration branch. Merges are rehearsed in a
 * throwaway reconciliation worktree and the merged tree must pass the gate
 * before the branch moves. Returns the slices that landed.
 */
async function integrateWave(
  mission: Mission,
  dag: DagPlan,
  waveNo: number,
  good: SliceOutcome[],
  failures: string[]
): Promise<{ landed: SliceOutcome[]; proof: string | null }> {
  const { git, cfg } = mission;
  const unchanged = good.filter((o) => !o.commit);
  let candidates = good.filter((o) => o.commit);
  if (candidates.length === 0) return { landed: unchanged, proof: null };

  // One slice cut from the current tip: its tree is already the merged tree.
  if (candidates.length === 1 && candidates[0].baseSha === git.integrationTip()) {
    git.fastForwardIntegration(candidates[0].commit as string);
    return { landed: good, proof: candidates[0].proof };
  }

  for (;;) {
    if (candidates.length === 0) return { landed: unchanged, proof: null };
    const recon = git.reconcile("_recon", candidates.map((o) => ({ id: o.slice.id, branch: o.branch })));
    if (!recon.ok && recon.conflict) {
      const conflict = recon.conflict;
      git.abortMerge(recon.worktree.path);
      const message = `${conflict.sliceId}: merge conflict in ${conflict.files.join(", ") || "unknown files"}`;
      failures.push(message);
      mission.view.upsertWorkstream({ id: conflict.sliceId, status: "failed", summary: message });
      candidates = candidates.filter((o) => o.slice.id !== conflict.sliceId);
      continue;
    }

    const ids = candidates.map((o) => o.slice.id);
    mission.members.upsert("fable-master", { status: "working", activity: `Verifying the merged tree for wave ${waveNo}` });
    const gated = await gateAndRepair(mission, {
      worktree: recon.worktree,
      ownedPaths: null,
      gates: dag.gates,
      repairer: { agent: "fable-master", model: cfg.models.routing.master },
      allowCommands: gateList(dag.gates),
      sections: (failure) => [
        { body: roleTag("reconcile", { mission: mission.missionId, wave: waveNo }) },
        {
          body: `Slices ${ids.join(", ")} each passed the local gate on their own, but the merged tree in this worktree (your current directory) fails it. Fix the integration problem with the smallest change that makes the gate pass. Do not rewrite a slice, do not change a frozen contract, do not skip or delete tests, and do not run git.`,
        },
        ...contractsSection(mission, dag),
        { title: "Gate failure on the merged tree", body: failure, priority: 4, keepTail: true, minBytes: 3000 },
      ],
    });
    if (!gated.ok) {
      failures.push(`wave ${waveNo} reconciliation (${ids.join(", ")}): ${truncate(firstLine(gated.gate.failure), 240)}`);
      for (const id of ids) mission.view.upsertWorkstream({ id, status: "blocked", summary: "Merged tree fails the local gate" });
      return { landed: unchanged, proof: null };
    }
    git.commitAll(recon.worktree.path, `triad: reconcile wave ${waveNo}`);
    git.fastForwardIntegration(git.head(recon.worktree.path));
    git.removeWorktree("_recon");
    return { landed: [...unchanged, ...candidates], proof: gated.gate.proof };
  }
}

/** Runs every wave that still has unfinished slices. Stops at the first wave that cannot fully land. */
export async function runWaves(mission: Mission, dag: DagPlan, override?: ModelAlias): Promise<WaveRunResult> {
  const { git, cfg } = mission;
  const waves = computeWaves(dag.slices);
  const done = new Set(mission.state.completed_slices);
  let proof = mission.readArtifact<{ proof: string }>("gate_proof.json")?.proof ?? "";

  for (const slice of dag.slices) {
    mission.view.upsertWorkstream({ id: slice.id, title: slice.title, squad: slice.squad, ...(done.has(slice.id) ? { status: "done" as const, progress: 1 } : {}) });
  }

  for (let w = 0; w < waves.length; w += 1) {
    const pending = waves[w].filter((s) => !done.has(s.id));
    if (pending.length === 0) continue;
    const waveNo = w + 1;
    if (mission.tier === "S") mission.setPhase(1, "Fast-Track Slice");
    else mission.setPhase(2, `Parallel Worktree Execution · wave ${waveNo}/${waves.length}`);
    mission.post(
      "fable-master",
      `Dispatching wave ${waveNo}/${waves.length}: ${pending.map((s) => `\`${s.id}\` (${override ? "fast-track" : s.squad})`).join(", ")}.`
    );

    const outcomes = await pool(pending, cfg.models.concurrency.max_parallel_slices, (slice) => runSlice(mission, dag, slice, override));
    const failures = outcomes.filter((o) => !o.ok).map((o) => `${o.slice.id}: ${truncate(o.error ?? "failed", 400)}`);
    const { landed, proof: waveProof } = await integrateWave(mission, dag, waveNo, outcomes.filter((o) => o.ok), failures);
    if (waveProof) proof = waveProof;

    const tip = git.syncToIntegration("_scout");
    for (const outcome of landed) {
      done.add(outcome.slice.id);
      git.removeWorktree(outcome.worktreeId);
      mission.view.upsertWorkstream({
        id: outcome.slice.id,
        status: "done",
        progress: 1,
        files: outcome.files,
        owners: outcome.owners,
        owner: outcome.owners[0],
        worktree: tip.path,
        summary: truncate(firstLine(outcome.summary), 300),
      });
      if (outcome.owners[0]) {
        mission.post(outcome.owners[0], `Slice \`${outcome.slice.id}\` landed on \`${git.integrationBranch}\` (${outcome.files.length} file(s)). ${truncate(firstLine(outcome.summary), 300)}`);
      }
    }
    mission.writeArtifact("gate_proof.json", { proof, head: tip.baseSha });
    mission.saveState({ completed_slices: Array.from(done), active_failures: failures }, `wave_${waveNo}`);
    if (failures.length > 0) return { ok: false, failures, proof, head: tip.baseSha };
  }
  return { ok: true, failures: [], proof, head: git.integrationTip() };
}
