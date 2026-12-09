import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config";
import { anonymise, classifyTier, coerceProposal, countTouchedFiles } from "../src/triage_arena";
import type { MissionBrief } from "../src/types";

const tiers = loadConfig().models.tiers;
const brief = (patch: Partial<MissionBrief>): MissionBrief => ({ title: "Task", objective: "Do the thing", ...patch });
const pack = (n: number): string => `# Context pack\n## Blast radius\n${Array.from({ length: n }, (_, i) => `- \`src/mod/file${i}.ts\` does a thing`).join("\n")}\n`;

test("context pack: only real file paths in bullets are counted", () => {
  assert.equal(countTouchedFiles(pack(3)), 3);
  assert.equal(countTouchedFiles("- `src/a.ts` and `src/a.ts` again, plus `<path>` and `npm test`\nprose with `src/b.ts`"), 1);
});

test("triage: Carbon's hint is a floor that file count can raise but never lower", () => {
  assert.equal(classifyTier(brief({ tier: "S" }), pack(1), tiers).tier, "S");
  assert.equal(classifyTier(brief({ tier: "S" }), pack(4), tiers).tier, "M");
  assert.equal(classifyTier(brief({ tier: "M" }), pack(12), tiers).tier, "L");
  assert.equal(classifyTier(brief({ tier: "M" }), pack(40), tiers).tier, "XL");
  assert.equal(classifyTier(brief({ tier: "L" }), pack(1), tiers).tier, "L");
  assert.equal(classifyTier(brief({ tier: "XL", title: "fix typo" }), "", tiers).tier, "XL");
  const raised = classifyTier(brief({ tier: "S" }), pack(4), tiers);
  assert.equal(raised.hint, "S");
  assert.match(raised.reasons.join(" "), /raised to M/);
});

test("triage: without a hint, only an obviously small edit is fast-tracked", () => {
  assert.equal(classifyTier(brief({ title: "Fix typo in README" }), pack(1), tiers).tier, "S");
  assert.equal(classifyTier(brief({ title: "Add pagination to the list endpoint" }), pack(1), tiers).tier, "M");
  assert.equal(classifyTier(brief({ title: "Add pagination" }), pack(3), tiers).tier, "M");
  assert.equal(classifyTier(brief({ title: "Greenfield billing service" }), pack(2), tiers).tier, "L");
  assert.equal(classifyTier(brief({ objective: "Migrate the cross-stack auth flow" }), "", tiers).tier, "L");
  assert.equal(classifyTier(brief({ title: "Rename things" }), pack(30), tiers).tier, "XL");
});

test("triage routes each tier to the pipeline the plan names", () => {
  assert.equal(tiers.S.pipeline, "fast_track");
  assert.equal(tiers.M.pipeline, "wave0_dag");
  assert.equal(tiers.L.pipeline, "rfc_arena");
  assert.equal(tiers.XL.pipeline, "rfc_arena");
});

test("arena labels are anonymous, stable per mission, and cover exactly the submitted proposals", () => {
  const first = anonymise("mission-1", ["gemini", "claude", "gpt"]);
  assert.deepEqual(Object.keys(first), ["X", "Y", "Z"]);
  assert.deepEqual(Object.values(first).sort(), ["claude", "gemini", "gpt"]);
  assert.deepEqual(anonymise("mission-1", ["gpt", "gemini", "claude"]), first);
  const orders = new Set(Array.from({ length: 12 }, (_, i) => Object.values(anonymise(`mission-${i}`, ["gemini", "claude", "gpt"])).join()));
  assert.ok(orders.size > 1, "the mapping must not always put the same author first");
  assert.deepEqual(Object.keys(anonymise("m", ["claude", "gpt"])), ["X", "Y"]);
});

test("Gemini's proposal is coerced to the schema's fields or rejected", () => {
  const cfg = loadConfig();
  const coerced = coerceProposal({ author: "Gemini 4 Carbon", model: "gemini-4-carbon", summary: "S", architecture: "A", key_decisions: ["d1", "d2"], touched_files: ["src/a.ts"], risks: ["r"], estimated_slices: 3, extra: "ignored" });
  assert.deepEqual(coerced, { summary: "S", architecture: "A", key_decisions: ["d1", "d2"], touched_files: ["src/a.ts"], risks: ["r"], estimated_slices: 3 });
  assert.deepEqual(cfg.schemas.issues("proposal", coerced), []);
  const sparse = coerceProposal({ overview: "S", decisions: ["d"], files: ["a"] });
  assert.equal(sparse?.estimated_slices, 1);
  assert.deepEqual(cfg.schemas.issues("proposal", sparse), []);
  assert.equal(coerceProposal({ summary: "no decisions" }), null);
  assert.equal(coerceProposal("text"), null);
});
