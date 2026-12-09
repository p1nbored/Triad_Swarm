import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { EngineConfig } from "./config";
import { atomicWriteJson, ensureDir, nowIso, readJson } from "./fsx";
import type { SchemaRegistry } from "./schema";
import type { LockedIssue, MissionState, ModelAlias } from "./types";

/**
 * Stateless Ralph Loop support.
 *
 * `BeadsStore` persists the mission as handoff cards under beads/. Nothing the
 * Master needs lives only in memory: after every step the supervisor writes
 * mission_state.json plus an immutable handoff_<step>.json, and the next
 * orchestration call boots a fresh model instance from those cards.
 *
 * `ContextBudget` keeps every prompt the engine sends under 15% of the target
 * model's context window by trimming the least important sections first.
 */

export function initialMissionState(objective: string): MissionState {
  return {
    schema_version: 1,
    status: "running",
    objective,
    frozen_contracts: [],
    completed_slices: [],
    active_failures: [],
    review_round: 0,
    repair_rounds_used: 0,
    locked_r1_issues: [],
    next_decision_required: "triage_and_dispatch",
    steering_notes: [],
    artifacts: {},
  };
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v) => v !== null && v !== undefined).map(String) : [];
}

function lockedIssues(value: unknown): LockedIssue[] {
  if (!Array.isArray(value)) return [];
  const out: LockedIssue[] = [];
  value.forEach((raw, i) => {
    if (!raw || typeof raw !== "object") return;
    const issue = raw as Partial<LockedIssue>;
    if (typeof issue.title !== "string") return;
    out.push({
      id: typeof issue.id === "string" ? issue.id : `R1-${i + 1}`,
      severity: issue.severity === "P0_CRITICAL" ? "P0_CRITICAL" : "P1_BLOCKING",
      title: issue.title,
      file: issue.file ?? null,
      line: typeof issue.line === "number" ? issue.line : null,
      repro_scenario: issue.repro_scenario ?? null,
      suggestion: issue.suggestion ?? null,
      reviewer: issue.reviewer,
      status: issue.status ?? "open",
      locked_r1: true,
    });
  });
  return out;
}

export class BeadsStore {
  readonly dir: string;
  private readonly stateFile: string;

  constructor(
    runDir: string,
    private readonly schemas: SchemaRegistry
  ) {
    this.dir = ensureDir(join(runDir, "beads"));
    this.stateFile = join(this.dir, "mission_state.json");
  }

  /**
   * Reads mission_state.json, tolerating the minimal card agy-server
   * bootstraps (seven fields, no status) as well as a card left by an earlier
   * supervisor process.
   */
  load(fallbackObjective = ""): MissionState {
    const raw = readJson<Partial<MissionState>>(this.stateFile);
    const base = initialMissionState(fallbackObjective);
    if (!raw || typeof raw !== "object") return base;
    // Copy only fields the card schema knows, so a foreign key cannot make
    // every later save fail validation.
    const known: Partial<MissionState> = {};
    const allowed = Object.keys((this.schemas.get("bead_handoff").properties ?? {}) as object);
    for (const key of allowed) {
      if (key in raw) (known as Record<string, unknown>)[key] = (raw as Record<string, unknown>)[key];
    }
    return {
      ...base,
      ...known,
      schema_version: 1,
      objective: typeof raw.objective === "string" && raw.objective ? raw.objective : fallbackObjective,
      frozen_contracts: strings(raw.frozen_contracts),
      completed_slices: strings(raw.completed_slices),
      active_failures: strings(raw.active_failures),
      review_round: typeof raw.review_round === "number" ? raw.review_round : 0,
      repair_rounds_used: typeof raw.repair_rounds_used === "number" ? raw.repair_rounds_used : 0,
      locked_r1_issues: lockedIssues(raw.locked_r1_issues),
      next_decision_required:
        typeof raw.next_decision_required === "string" && raw.next_decision_required
          ? raw.next_decision_required
          : "triage_and_dispatch",
      steering_notes: strings(raw.steering_notes),
      artifacts: raw.artifacts && typeof raw.artifacts === "object" ? { ...raw.artifacts } : {},
    };
  }

  exists(): boolean {
    return readJson(this.stateFile) !== null;
  }

  save(state: MissionState): MissionState {
    const next: MissionState = { ...state, schema_version: 1, updated_at: nowIso() };
    this.schemas.assert("bead_handoff", next);
    atomicWriteJson(this.stateFile, next);
    return next;
  }

  /** Immutable per-step card: beads/handoff_<nnn>_<step>.json. */
  writeHandoff(state: MissionState, step: string): string {
    const index = this.handoffs().length + 1;
    const card: MissionState = { ...state, schema_version: 1, step, step_index: index, updated_at: nowIso() };
    this.schemas.assert("bead_handoff", card);
    const file = join(this.dir, `handoff_${String(index).padStart(3, "0")}_${step}.json`);
    atomicWriteJson(file, card);
    return file;
  }

  handoffs(): string[] {
    return readdirSync(this.dir)
      .filter((f) => /^handoff_.+\.json$/.test(f))
      .sort();
  }
}

// ---------------------------------------------------------------- context budget

export interface PromptSection {
  title?: string;
  body: string;
  /** Lower is more important. Sections with the highest number are trimmed first. */
  priority?: number;
  /** Trim from the front instead of the back (logs, where the end matters). */
  keepTail?: boolean;
  /** Never trim below this many bytes. */
  minBytes?: number;
}

export interface FittedPrompt {
  prompt: string;
  bytes: number;
  estimatedTokens: number;
  utilization: number;
  trimmed: string[];
}

export class ContextBudget {
  private readonly maxUtilization: number;
  private readonly bytesPerToken: number;

  constructor(private readonly cfg: EngineConfig) {
    // models.json may tighten the limit but never loosen it past the plan's 15%.
    this.maxUtilization = Math.min(cfg.models.context_budget.max_utilization, 0.15);
    this.bytesPerToken = cfg.models.context_budget.bytes_per_token;
  }

  estimateTokens(text: string): number {
    return Math.ceil(Buffer.byteLength(text, "utf8") / this.bytesPerToken);
  }

  maxPromptBytes(model: ModelAlias): number {
    const window = this.cfg.models.models[model].context_window_tokens;
    return Math.floor(window * this.maxUtilization * this.bytesPerToken);
  }

  utilization(model: ModelAlias, text: string): number {
    return this.estimateTokens(text) / this.cfg.models.models[model].context_window_tokens;
  }

  /**
   * Joins sections into one prompt that fits the model's budget. Throws if the
   * untrimmable remainder alone is too large, because silently overrunning the
   * budget would defeat the point of the Ralph Loop.
   */
  fit(model: ModelAlias, sections: PromptSection[]): FittedPrompt {
    const limit = this.maxPromptBytes(model);
    const parts = sections.filter((s) => s.body.trim().length > 0).map((s) => ({ ...s }));
    const render = (): string =>
      parts.map((s) => (s.title ? `## ${s.title}\n${s.body.trim()}` : s.body.trim())).join("\n\n") + "\n";

    const trimmed: string[] = [];
    let prompt = render();
    const order = parts
      .map((section, index) => ({ section, index }))
      .filter(({ section }) => (section.priority ?? 0) > 0)
      .sort((a, b) => (b.section.priority ?? 0) - (a.section.priority ?? 0));

    for (const { section } of order) {
      const over = Buffer.byteLength(prompt, "utf8") - limit;
      if (over <= 0) break;
      const size = Buffer.byteLength(section.body, "utf8");
      const floor = Math.min(size, section.minBytes ?? 600);
      const target = Math.max(floor, size - over - 200);
      if (target >= size) continue;
      section.body = trimBytes(section.body, target, Boolean(section.keepTail));
      trimmed.push(section.title ?? "(untitled)");
      prompt = render();
    }

    const bytes = Buffer.byteLength(prompt, "utf8");
    if (bytes > limit) {
      throw new Error(
        `Prompt for ${model} needs ${bytes} bytes but the 15% context budget allows ${limit}; shrink the handoff card.`
      );
    }
    return {
      prompt,
      bytes,
      estimatedTokens: this.estimateTokens(prompt),
      utilization: this.utilization(model, prompt),
      trimmed,
    };
  }
}

function trimBytes(text: string, targetBytes: number, keepTail: boolean): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= targetBytes) return text;
  const dropped = buf.length - targetBytes;
  const note = `[… ${dropped} bytes omitted to stay under the 15% context budget …]`;
  // toString() repairs a multi-byte character split at the cut with U+FFFD.
  return keepTail
    ? `${note}\n${buf.subarray(buf.length - targetBytes).toString("utf8")}`
    : `${buf.subarray(0, targetBytes).toString("utf8")}\n${note}`;
}
