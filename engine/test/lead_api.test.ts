import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { mutateMembersDoc, readMembersDoc } from "../src/board_store";
import { loadConfig } from "../src/config";
import { externalLead, LEAD as leadName } from "../src/lead";
import { readPlan, writePlan } from "../src/plan";
import { nativeCall, toolsFor } from "../src/protocol";
import { sandbox } from "./fixture";

const plan = {
  goal: { title: "Release", line: "Verify the API" },
  tasks: { dev: "Test CLI" },
  threads: [{ id: "checks", title: "Checks", goal: "Verify", tasks: ["dev"] }],
};

async function api(t: TestContext) {
  const { dir, roster } = sandbox(t);
  const cfg = loadConfig();
  const call = (agent: string, args: Record<string, unknown>, tool = "swarm") =>
    nativeCall({ swarmDir: dir, agent, host: agent === "coordinator", cfg }, tool, args);
  const host = (args: Record<string, unknown>) => call("coordinator", args);
  const lead = (args: Record<string, unknown>) => call(leadName, args);
  const named = await host({
    action: "add",
    role: "lead",
    model: "astra-xhigh",
    brief: "Lead the team",
  });
  assert(typeof named !== "string" && "role" in named && named.role === "lead");
  return { dir, roster, call, host, lead };
}

test("only host exposes appointment and run selection, named lead gets title and nested plan", () => {
  for (const [host, lead] of [[true, false], [false, true], [false, false]]) {
    const tools = toolsFor(host, lead);
    assert.equal(tools.length, 4);
    for (const tool of tools) assert.equal("swarm_dir" in tool.inputSchema.properties, host);
    const p = tools.find((x) => x.name === "swarm")!.inputSchema.properties;
    assert.equal("workspace_dir" in p, host);
    assert.equal("role" in p, host);
    if (host) assert.deepEqual(p.role.enum, ["worker", "lead", "coordinator"]);
    for (const action of ["new", "doctor", "close"]) assert.equal(p.action.enum!.includes(action), host);
    for (const k of ["title", "plan"]) {
      assert.equal(k in p, host || lead);
      assert.equal(p.action.enum!.includes(k), host || lead);
    }
    if (host || lead) {
      assert.deepEqual(p.plan.required, ["goal", "tasks", "threads"]);
      assert.deepEqual(p.plan.properties!.threads.items!.required, ["id", "title", "goal", "tasks"]);
    }
  }
});

test("named status distinguishes the relay and retirement revokes authority", async (t) => {
  const { dir, call, host, lead } = await api(t);
  await lead({ action: "add", name: "dev", brief: "Test CLI" });
  const status = await call("dev", { action: "status" });
  assert(typeof status !== "string" && "external_coordinator" in status);
  assert.equal(status.external_coordinator, leadName);
  const member = status.members.find((m) => m.name === leadName)!;
  assert.equal(status.lead, leadName);
  assert.equal(member.role, "lead");
  assert.equal(status.members[0], member);
  assert.equal(status.members.find((m) => m.name === "coordinator")!.role, "coordinator");
  assert.equal(member.provider, "codex");
  assert.equal(member.model, "gpt-6.3-astra-xhigh");
  assert.equal(member.model_alias, "astra-xhigh");
  assert.equal(member.reasoning_effort, "xhigh");
  const summary = await call("dev", { status: true }, "read_board");
  assert(String(summary).includes("Lead: @lead · User relay: @coordinator"));
  assert.match(String(summary), /\| lead \| lead \|/);
  assert.match(String(summary), /\| coordinator \| relay \|/);
  assert.deepEqual(await lead({ action: "title", title: "Launch" }), { status: "titled", title: "Launch" });
  assert.equal(readMembersDoc(dir).title, "Launch");
  assert.deepEqual(await lead({ action: "plan", plan }), { status: "planned" });
  assert.deepEqual(readPlan(dir), plan);
  await host({ action: "kill", name: leadName });
  await assert.rejects(lead({ action: "title", title: "Wrong" }), /killed/);
  await assert.rejects(lead({ action: "plan", plan }), /killed/);
  assert.throws(() => writePlan(dir, plan, leadName), /coordinator/);
  const next = await host({ action: "status" });
  assert(typeof next !== "string" && "external_coordinator" in next);
  assert.equal(next.external_coordinator, null);
  assert.equal(next.lead, null);
  const handback = await call("dev", { status: true }, "read_board");
  assert.match(String(handback), /Coordinator: @coordinator/);
  assert.doesNotMatch(String(handback), /Lead:|relay|\| lead \|/);
  assert(next.members.some((m) => m.name === leadName && m.killed));
  const updated = { ...plan, goal: { title: "Finish", line: "Close out" } };
  await host({ action: "plan", plan: updated });
  assert.deepEqual(readPlan(dir), updated);
});

test("worker transport cannot impersonate host, normal workers and observers cannot coordinate", async (t) => {
  const { dir, roster, call, host, lead } = await api(t);
  await lead({ action: "add", name: "dev", brief: "Verify" });
  await lead({ action: "add", name: "monitor", brief: "Observe" });
  await assert.rejects(
    nativeCall({ swarmDir: dir, agent: "coordinator", cfg: loadConfig() }, "swarm", {
      action: "kill",
      name: "dev",
    }),
    /host/,
  );
  for (const member of ["dev", "monitor", leadName]) {
    if (member !== leadName) {
      await assert.rejects(call(member, { action: "title", title: "no" }));
      await assert.rejects(call(member, { action: "plan", plan }));
      assert.throws(() => writePlan(dir, plan, member), /coordinator/);
    }
    for (const args of [
      { action: "add", role: "coordinator", name: "other", brief: "Lead" },
      { action: "add", role: "lead", brief: "Lead" },
      { action: "kill", name: leadName },
      { action: "close" },
      { action: "new" },
      { action: "doctor" },
      { action: "status", swarm_dir: dir },
      { action: "plan", plan, workspace_dir: dir },
    ])
      await assert.rejects(call(member, args));
    await assert.rejects(call(member, { swarm_dir: dir }, "read_board"));
  }
  await assert.rejects(host({ action: "model", name: "dev", role: "coordinator" }));
  await assert.rejects(host({ action: "add", role: "coordinator", name: "other", brief: "Bad name" }));
  await assert.rejects(host({ action: "add", role: "admin", name: "other", brief: "no" }));
  assert.equal(roster().dev.role, "worker");
  assert.equal(roster().other, undefined);
  mutateMembersDoc(dir, (d) => {
    d.members[leadName].parked_turn = true;
  });
  await assert.rejects(lead({ action: "plan", plan }), /Turn ended/);
  assert.equal(readPlan(dir), null);
});

test("a goal alone works before task workers join but cannot bypass worker coverage", async (t) => {
  const { dir, lead } = await api(t);
  const solo = { goal: plan.goal, tasks: {}, threads: [] };
  await lead({ action: "plan", plan: solo });
  assert.deepEqual(readPlan(dir), solo);
  await lead({ action: "add", name: "dev", brief: "Verify" });
  await assert.rejects(lead({ action: "plan", plan: solo }), /Missing plan worker/);
  await assert.rejects(lead({ action: "plan", plan: { ...plan, threads: [] } }), /Unassigned/);
  assert.deepEqual(readPlan(dir), solo);
});

test("plan validation preserves last valid Overview across malformed or mismatched writes", async (t) => {
  const { dir, lead } = await api(t);
  await lead({ action: "add", name: "dev", brief: "Verify" });
  await lead({ action: "plan", plan });
  for (const args of [
    { action: "plan" },
    { action: "plan", plan: null },
    { action: "title", title: "wrong action", plan },
    { action: "plan", plan: { ...plan, goal: { ...plan.goal, extra: true } } },
    { action: "plan", plan: { ...plan, tasks: { dev: 123 } } },
    { action: "plan", plan: { ...plan, tasks: { dev: "字".repeat(30000) } } },
    { action: "plan", plan: { ...plan, threads: [...plan.threads, ...plan.threads] } },
    { action: "plan", plan: { ...plan, threads: [{ ...plan.threads[0], tasks: ["dev", "dev"] }] } },
  ])
    await assert.rejects(lead(args));
  for (const name of [leadName, "coordinator", "missing"]) {
    const invalid = { ...plan, tasks: { [name]: "Verify" }, threads: [{ ...plan.threads[0], tasks: [name] }] };
    await assert.rejects(lead({ action: "plan", plan: invalid }), /Unknown task worker/);
  }
  await lead({ action: "add", name: "ops", brief: "Deploy" });
  await assert.rejects(lead({ action: "plan", plan }), /Missing plan worker/);
  mutateMembersDoc(dir, (d) => {
    d.status = "closed";
  });
  await assert.rejects(lead({ action: "plan", plan }), /active run/);
  assert.throws(() => writePlan(dir, plan, "coordinator"), /active run/);
  assert.deepEqual(readPlan(dir), plan);
});

test("legacy add and on-disk appointments normalize without writes during reads", async (t) => {
  const { dir, manage } = sandbox(t);
  const cfg = loadConfig();
  const host = { swarmDir: dir, agent: "coordinator", host: true, cfg };
  const path = join(dir, "members.json");
  const saved = () => JSON.parse(readFileSync(path, "utf8"));
  const before = manage({ action: "status" });
  assert(before.action === "status");
  assert.equal(before.lead, null);
  assert.equal(before.external_coordinator, null);
  assert.deepEqual(Object.keys(saved().members), ["coordinator"]);
  const added = await nativeCall(host, "swarm", { action: "add", role: "coordinator", brief: "Direct" });
  assert(typeof added !== "string" && "role" in added && added.role === "lead");
  const raw = saved();
  assert.equal(raw.members.lead.role, "lead");
  assert.equal(raw.members.coordinator.role, "coordinator");
  raw.members.lead.role = "coordinator";
  delete raw.members.lead.channels;
  writeFileSync(path, JSON.stringify(raw));
  assert.equal(externalLead(raw), "lead");
  assert.equal(readMembersDoc(dir).members.lead.role, "lead");
  const status = manage({ action: "status" });
  assert(status.action === "status");
  assert.equal(status.lead, "lead");
  assert.equal(status.members[0].role, "lead");
  assert.deepEqual(status.members[0].channels, ["*"]);
  const table = await nativeCall(host, "read_board", { status: true });
  assert.match(String(table), /Lead: @lead · User relay: @coordinator/);
  assert.deepEqual(saved(), raw);
  manage({ action: "title", title: "Legacy resume", caller: "lead" });
  assert.equal(saved().members.lead.role, "lead");
  assert.equal(saved().members.lead.conversation_id, raw.members.lead.conversation_id);
  manage({ action: "kill", name: "lead" });
  const retired = saved();
  retired.members.lead.role = "coordinator";
  delete retired.members.lead.killed;
  writeFileSync(path, JSON.stringify(retired));
  assert.equal(externalLead(readMembersDoc(dir)), undefined);
  const inactive = await nativeCall(host, "read_board", { status: true });
  assert.doesNotMatch(String(inactive), /Lead:|relay|\| lead \|/);
  manage({ action: "add", role: "lead", brief: "Direct again" });
  assert.equal(saved().members.lead.role, "lead");
  assert.notEqual(saved().members.lead.conversation_id, raw.members.lead.conversation_id);
});

test("relay can report and manage the lead, never direct the team until handback", async (t) => {
  const { dir, manage, roster } = sandbox(t);
  const cfg = loadConfig();
  const host = { swarmDir: dir, agent: "coordinator", host: true, cfg };
  const call = (args: Record<string, unknown>) => nativeCall(host, "swarm", args);
  await call({ action: "add", name: "dev", brief: "Test CLI" });
  await call({ action: "channel", op: "create", channel: "ops" });
  await call({ action: "add", role: "lead", name: "lead", brief: "Direct" });
  const before = readMembersDoc(dir);
  for (const args of [
    { action: "title", title: "Override" },
    { action: "plan", plan },
    { action: "add", name: "monitor", brief: "Observe" },
    { action: "add", name: "other", brief: "Verify" },
    { action: "model", name: "dev", model: "astra" },
    { action: "kill", name: "dev" },
    { action: "channel", op: "create", channel: "other" },
    { action: "channel", op: "subscribe", channel: "ops", name: "dev" },
    { action: "channel", op: "archive", channel: "ops" },
  ]) await assert.rejects(call(args), /@lead/);
  assert.throws(() => writePlan(dir, plan, "coordinator"), /@lead/);
  assert.equal(readPlan(dir), null);
  assert.deepEqual(readMembersDoc(dir), before);
  await call({ action: "channel", op: "list" });
  await call({ action: "models" });
  await nativeCall(host, "post_message", { text: "@lead change of scope" });
  await call({ action: "model", name: "lead", model: "astra" });
  assert.equal(roster().lead.role, "lead");
  mutateMembersDoc(dir, (d) => {
    d.members.lead.status = "stopped";
    d.members.lead.quota_paused_at = 4;
  });
  await assert.rejects(call({ action: "kill", name: "dev" }), /@lead/);
  await call({ action: "kill", name: "lead" });
  await call({ action: "plan", plan });
  await call({ action: "channel", op: "archive", channel: "ops" });
  manage({ action: "kill", name: "dev" });
  assert(roster().dev.killed);
});
