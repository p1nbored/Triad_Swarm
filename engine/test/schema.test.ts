import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config";
import { SchemaRegistry, pruneNulls, stripNulls, validateAgainst } from "../src/schema";
import { PLUGIN_ROOT, tempDir } from "./helpers";

const cfg = loadConfig();

test("every schema in schemas/ loads and uses only supported keywords", () => {
  const names = cfg.schemas.names();
  for (const required of ["mission_brief", "proposal", "master_plan", "dag_plan", "bead_handoff", "blind_verdict", "ratchet_rule"]) {
    assert.ok(names.includes(required), `${required} schema is missing`);
  }
  for (const name of names) assert.doesNotThrow(() => cfg.schemas.get(name), name);
});

test("a schema with an unsupported keyword is rejected at load time", () => {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "bad.schema.json"), JSON.stringify({ type: "object", patternProperties: { "^x": {} } }));
  assert.throws(() => new SchemaRegistry(dir).get("bad"), /Unsupported JSON Schema keyword "patternProperties"/);
});

test("models.json satisfies models_config and keeps the plan's hard limits", () => {
  const models = JSON.parse(readFileSync(join(PLUGIN_ROOT, "models.json"), "utf8"));
  assert.deepEqual(cfg.schemas.issues("models_config", models), []);
  assert.ok(models.context_budget.max_utilization <= 0.15);
  assert.equal(models.review.max_repair_rounds, 2);
  assert.ok(models.auth_isolation.strip_env.includes("ANTHROPIC_API_KEY"));
  assert.ok(models.auth_isolation.strip_env.includes("OPENAI_API_KEY"));
  assert.deepEqual(models.runtimes.claude.forbidden_args, ["--bare"]);

  const loose = structuredClone(models);
  loose.context_budget.max_utilization = 0.4;
  assert.notDeepEqual(cfg.schemas.issues("models_config", loose), []);
  const leaky = structuredClone(models);
  leaky.auth_isolation.strip_env = ["OPENAI_API_KEY"];
  assert.notDeepEqual(cfg.schemas.issues("models_config", leaky), []);
});

test("validator: types, enums, lengths, patterns, required and additionalProperties", () => {
  const schema = {
    type: "object",
    required: ["id", "kind"],
    additionalProperties: false,
    properties: {
      id: { type: "string", pattern: "^[a-z]+$", minLength: 2, maxLength: 4 },
      kind: { enum: ["a", "b"] },
      n: { type: "integer", minimum: 1, maximum: 3 },
      tags: { type: "array", minItems: 1, maxItems: 2, items: { type: "string" } },
    },
  };
  assert.deepEqual(validateAgainst(schema, { id: "ab", kind: "a", n: 2, tags: ["x"] }), []);
  const paths = (value: unknown): string[] => validateAgainst(schema, value).map((i) => i.path);
  assert.deepEqual(paths({ id: "ab" }), ["/kind"]);
  assert.deepEqual(paths({ id: "A1", kind: "a" }), ["/id"]);
  assert.deepEqual(paths({ id: "abcde", kind: "c" }), ["/id", "/kind"]);
  assert.deepEqual(paths({ id: "ab", kind: "a", n: 1.5 }), ["/n"]);
  assert.deepEqual(paths({ id: "ab", kind: "a", n: 9 }), ["/n"]);
  assert.deepEqual(paths({ id: "ab", kind: "a", tags: [] }), ["/tags"]);
  assert.deepEqual(paths({ id: "ab", kind: "a", tags: ["x", 1] }), ["/tags/1"]);
  assert.deepEqual(paths({ id: "ab", kind: "a", extra: 1 }), ["/extra"]);
});

test("validator: $ref, if/then, contains, anyOf, oneOf, not", () => {
  const schema = {
    type: "object",
    properties: { items: { type: "array", contains: { $ref: "#/$defs/big" } }, mode: { type: "string" }, value: {} },
    allOf: [{ if: { properties: { mode: { const: "strict" } }, required: ["mode"] }, then: { required: ["value"] } }],
    $defs: { big: { type: "integer", minimum: 10 } },
  };
  assert.deepEqual(validateAgainst(schema, { items: [1, 12] }), []);
  assert.equal(validateAgainst(schema, { items: [1, 2] }).length, 1);
  assert.equal(validateAgainst(schema, { mode: "strict" }).length, 1);
  assert.deepEqual(validateAgainst(schema, { mode: "strict", value: 0 }), []);
  assert.deepEqual(validateAgainst({ anyOf: [{ type: "string" }, { type: "null" }] }, null), []);
  assert.equal(validateAgainst({ oneOf: [{ type: "number" }, { type: "integer" }] }, 3).length, 1);
  assert.equal(validateAgainst({ not: { type: "string" } }, "x").length, 1);
});

test("blind_verdict: Layer 1 repro threshold is part of the schema", () => {
  const ok = { verdict: "APPROVED_WITH_NOTES", summary: "fine", findings: [{ severity: "P3_NIT", title: "naming" }] };
  assert.deepEqual(cfg.schemas.issues("blind_verdict", ok), []);

  const noRepro = { verdict: "CHANGES_REQUESTED", summary: "bad", findings: [{ severity: "P1_BLOCKING", title: "crash" }] };
  assert.ok(cfg.schemas.issues("blind_verdict", noRepro).some((i) => i.path.endsWith("/repro_scenario")));

  const thinRepro = { ...noRepro, findings: [{ severity: "P0_CRITICAL", title: "crash", repro_scenario: "it breaks" }] };
  assert.notDeepEqual(cfg.schemas.issues("blind_verdict", thinRepro), []);

  const withRepro = { ...noRepro, findings: [{ severity: "P1_BLOCKING", title: "crash", repro_scenario: "call sub(1) with one argument and it returns NaN" }] };
  assert.deepEqual(cfg.schemas.issues("blind_verdict", withRepro), []);

  // CHANGES_REQUESTED needs a blocking finding or an unresolved locked issue.
  const nitpickBlock = { verdict: "CHANGES_REQUESTED", summary: "style", findings: [{ severity: "P2_ADVISORY", title: "rename" }] };
  assert.notDeepEqual(cfg.schemas.issues("blind_verdict", nitpickBlock), []);
  const unresolved = { verdict: "CHANGES_REQUESTED", summary: "still broken", findings: [], r1_resolutions: [{ issue_id: "R1-1", status: "UNRESOLVED" }] };
  assert.deepEqual(cfg.schemas.issues("blind_verdict", unresolved), []);
});

test("master_judgment: an overrule must carry its reason", () => {
  const base = { summary: "s", rulings: [{ issue_id: "R1-1", ruling: "OVERRULED", reason: "out of scope" }] };
  assert.notDeepEqual(cfg.schemas.issues("master_judgment", { ...base, decision: "OVERRULE_AND_APPROVE" }), []);
  assert.deepEqual(cfg.schemas.issues("master_judgment", { ...base, decision: "OVERRULE_AND_APPROVE", overrule_reason: "The contract does not ask for retries." }), []);
  assert.notDeepEqual(cfg.schemas.issues("master_judgment", { ...base, decision: "USER_ESCALATION" }), []);
});

test("ratchet_rule: at most three lines and a relative target file", () => {
  const rule = { title: "Guard arity", rule: "Validate argument count at every public entry point.", target_file: "AGENTS.md" };
  assert.deepEqual(cfg.schemas.issues("ratchet_rule", rule), []);
  assert.notDeepEqual(cfg.schemas.issues("ratchet_rule", { ...rule, rule: "line one is long enough\ntwo\nthree\nfour" }), []);
  assert.notDeepEqual(cfg.schemas.issues("ratchet_rule", { ...rule, target_file: "/etc/passwd" }), []);
  assert.notDeepEqual(cfg.schemas.issues("ratchet_rule", { ...rule, target_file: "../outside.md" }), []);
});

test("provider dialect: strict objects, every property required, optional ones nullable, no conditionals", () => {
  const walk = (node: unknown, visit: (n: Record<string, unknown>) => void): void => {
    if (Array.isArray(node)) node.forEach((n) => walk(n, visit));
    else if (node && typeof node === "object") {
      visit(node as Record<string, unknown>);
      Object.values(node).forEach((n) => walk(n, visit));
    }
  };
  for (const name of ["proposal", "stress_test", "master_plan", "dag_plan", "blind_verdict", "master_judgment", "ratchet_rule", "arena_pick"]) {
    const provider = cfg.schemas.providerSchema(name);
    walk(provider, (node) => {
      for (const banned of ["if", "then", "else", "allOf", "contains", "pattern", "minLength", "$ref", "$defs", "$schema"]) {
        assert.ok(!(banned in node) || (node.properties as Record<string, unknown> | undefined)?.[banned] === node[banned], `${name} provider schema still has ${banned}`);
      }
      if (node.properties && typeof node.properties === "object" && !Array.isArray(node.properties) && Array.isArray(node.required)) {
        assert.deepEqual([...(node.required as string[])].sort(), Object.keys(node.properties).sort(), `${name}: all properties must be required`);
        assert.equal(node.additionalProperties, false);
      }
    });
  }
  const verdict = cfg.schemas.providerSchema("blind_verdict", ["reviewer", "model", "role", "round", "ts", "id", "r1_resolutions"]);
  const props = verdict.properties as Record<string, any>;
  assert.deepEqual(Object.keys(props).sort(), ["findings", "summary", "verdict"]);
  assert.ok(!("id" in props.findings.items.properties));
  assert.deepEqual(props.findings.items.properties.suggestion.type, ["string", "null"]);
});

test("pruneNulls drops nulls that mean absent and keeps nulls the schema allows", () => {
  const dag = {
    summary: "s",
    gates: { setup: null, typecheck: null, build: null, lint: null, test: "node test/run.js" },
    wave0: { contracts: [], files: [] },
    slices: [{ id: "a", title: "A", squad: "medium", mode: null, depends_on: [], owned_paths: ["src/a.js"], integration_paths: null, spec: "do", acceptance_criteria: [], repro_cmd: null, benchmark_cmd: null, raster_assets: null }],
    browser_qa: null,
  };
  const pruned = cfg.schemas.prune("dag_plan", dag) as any;
  assert.deepEqual(pruned.gates, dag.gates, "a null gate means the repository has no such command");
  assert.equal(pruned.browser_qa, null);
  assert.ok(!("mode" in pruned.slices[0]) && !("integration_paths" in pruned.slices[0]) && !("raster_assets" in pruned.slices[0]));
  assert.deepEqual(cfg.schemas.issues("dag_plan", pruned), []);
  // The blanket stripper would have broken the required gate keys.
  assert.notDeepEqual(cfg.schemas.issues("dag_plan", stripNulls(dag)), []);
  assert.deepEqual(pruneNulls({ type: "object", properties: {} }, { unknown: null, kept: 1 }, {}), { kept: 1 });
});
