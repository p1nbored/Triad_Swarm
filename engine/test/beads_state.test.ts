import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { BeadsStore, ContextBudget, initialMissionState } from "../src/beads_state";
import { loadConfig } from "../src/config";
import { SchemaValidationError } from "../src/schema";
import { readJsonFile, tempDir } from "./helpers";

const cfg = loadConfig();

test("beads: boots from the seven-field card agy-server writes", () => {
  const dir = tempDir();
  mkdirSync(join(dir, "beads"), { recursive: true });
  writeFileSync(
    join(dir, "beads", "mission_state.json"),
    JSON.stringify({ objective: "Ship it", frozen_contracts: [], completed_slices: [], active_failures: [], review_round: 0, locked_r1_issues: [], next_decision_required: "triage_and_dispatch", foreign_key: 1 })
  );
  const beads = new BeadsStore(dir, cfg.schemas);
  const state = beads.load("fallback");
  assert.equal(state.objective, "Ship it");
  assert.equal(state.next_decision_required, "triage_and_dispatch");
  assert.equal(state.repair_rounds_used, 0);
  assert.ok(!("foreign_key" in state), "unknown keys must not poison later saves");
  assert.doesNotThrow(() => beads.save(state));
});

test("beads: every save keeps the Section 4.2 fields and is schema-checked", () => {
  const dir = tempDir();
  const beads = new BeadsStore(dir, cfg.schemas);
  assert.equal(beads.exists(), false);
  const saved = beads.save({ ...initialMissionState("Objective"), completed_slices: ["a"], review_round: 1 });
  const disk = readJsonFile(join(dir, "beads", "mission_state.json"));
  for (const key of ["objective", "frozen_contracts", "completed_slices", "active_failures", "review_round", "locked_r1_issues", "next_decision_required"]) {
    assert.ok(key in disk, `${key} missing from the card`);
  }
  assert.equal(disk.updated_at, saved.updated_at);
  assert.throws(() => beads.save({ ...saved, review_round: -1 }), SchemaValidationError);
  assert.throws(() => beads.save({ ...saved, next_decision_required: "" }), SchemaValidationError);
});

test("beads: handoff cards are numbered, immutable, and name their step", () => {
  const dir = tempDir();
  const beads = new BeadsStore(dir, cfg.schemas);
  const state = initialMissionState("Objective");
  beads.writeHandoff(state, "triage");
  beads.writeHandoff({ ...state, completed_slices: ["a"] }, "wave_1");
  assert.deepEqual(beads.handoffs(), ["handoff_001_triage.json", "handoff_002_wave_1.json"]);
  const first = readJsonFile(join(dir, "beads", "handoff_001_triage.json"));
  assert.equal(first.step, "triage");
  assert.equal(first.step_index, 1);
  assert.deepEqual(first.completed_slices, []);
});

test("context budget: a fitted prompt never exceeds 15% of the model's window", () => {
  const budget = new ContextBudget(cfg);
  for (const model of ["fable", "opus", "sonnet", "astra"] as const) {
    const limit = budget.maxPromptBytes(model);
    const window = cfg.models.models[model].context_window_tokens;
    assert.equal(limit, Math.floor(window * 0.15 * cfg.models.context_budget.bytes_per_token));
    const fitted = budget.fit(model, [
      { body: "[triad role=worker]" },
      { title: "Spec", body: "must keep ".repeat(200) },
      { title: "Diff", body: "d".repeat(limit * 3), priority: 5 },
      { title: "Log", body: "start " + "l".repeat(limit) + " THE-END", priority: 4, keepTail: true },
    ]);
    assert.ok(fitted.bytes <= limit, `${model}: ${fitted.bytes} > ${limit}`);
    assert.ok(fitted.utilization <= 0.15 + 1e-9, `${model}: utilization ${fitted.utilization}`);
    assert.deepEqual(fitted.trimmed, ["Diff", "Log"], "least important sections are trimmed first");
    assert.ok(fitted.prompt.includes("must keep must keep"), "unprioritised sections are never trimmed");
    assert.ok(fitted.prompt.includes("THE-END"), "keepTail keeps the end of a log");
    assert.match(fitted.prompt, /bytes omitted to stay under the 15% context budget/);
  }
});

test("context budget: small prompts pass through untouched and an unfittable one is refused", () => {
  const budget = new ContextBudget(cfg);
  const small = budget.fit("sonnet", [{ title: "A", body: "alpha" }, { body: "   " }, { title: "B", body: "beta", priority: 3 }]);
  assert.equal(small.prompt, "## A\nalpha\n\n## B\nbeta\n");
  assert.deepEqual(small.trimmed, []);
  const limit = budget.maxPromptBytes("sonnet");
  assert.throws(() => budget.fit("sonnet", [{ title: "Fixed", body: "x".repeat(limit + 10) }]), /15% context budget/);
});

test("context budget: models.json can tighten the limit but never loosen it", () => {
  const loose = { ...cfg, models: { ...cfg.models, context_budget: { ...cfg.models.context_budget, max_utilization: 0.9 } } };
  assert.equal(new ContextBudget(loose).maxPromptBytes("fable"), new ContextBudget(cfg).maxPromptBytes("fable"));
  const tight = { ...cfg, models: { ...cfg.models, context_budget: { ...cfg.models.context_budget, max_utilization: 0.05 } } };
  assert.ok(new ContextBudget(tight).maxPromptBytes("fable") < new ContextBudget(cfg).maxPromptBytes("fable"));
});
