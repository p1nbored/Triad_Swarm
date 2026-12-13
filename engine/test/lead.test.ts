import assert from "node:assert/strict";
import { existsSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  appendTranscript,
  BoardStore,
  mutateMembersDoc,
  readMembersDoc,
  readTranscript,
} from "../src/board_store";
import {
  APPOINTMENT_BOUNDARY,
  canCoordinate,
  externalLead,
  EXTERNAL_COORDINATOR as leadName,
} from "../src/lead";
import { boardPost, boardRead, boardWait, waitForRetirement } from "../src/swarm_ops";
import { sandbox } from "./fixture";

const appoint = {
  action: "add",
  role: "lead",
  model: "astra-xhigh",
  brief: "Coordinate the team",
} as const;

test("one fixed lead retains its runtime identity until host handback", (t) => {
  const { manage, dir, roster } = sandbox(t);
  const doc = () => readMembersDoc(dir);
  assert.equal(externalLead(doc()), undefined);
  assert(canCoordinate(doc(), "coordinator"));
  assert(!canCoordinate(doc(), leadName));
  const result = manage(appoint);
  assert(result.action === "add");
  assert.deepEqual(result.added, [leadName]);
  assert.equal(result.role, "lead");
  assert.equal(roster().coordinator.role, "coordinator");
  const { coordinator, [leadName]: pilot } = roster();
  assert.equal(coordinator.provider, "antigravity");
  assert.equal(coordinator.activity, "Relaying user requests");
  assert.equal(pilot.provider, "codex");
  assert.equal(pilot.model, "gpt-6.3-astra-xhigh");
  assert.equal(pilot.added_by, "coordinator");
  assert.equal(pilot.pending_run, "assignment");
  assert.deepEqual(pilot.channels, ["*"]);
  assert.equal(externalLead(doc()), leadName);
  assert(canCoordinate(doc(), leadName));
  assert(!canCoordinate(doc(), "coordinator"));
  const status = manage({ action: "status" });
  assert(status.action === "status");
  assert.equal(status.lead, leadName);
  assert.equal(status.external_coordinator, leadName);
  mutateMembersDoc(dir, (d) => {
    d.members[leadName].status = "stopped";
    d.members[leadName].quota_paused_at = 1;
  });
  assert.throws(() => manage({ ...appoint, name: leadName, model: "opus" }), /already/);
  manage({ action: "kill", name: leadName });
  assert.equal(roster()[leadName].role, "lead");
  assert(roster()[leadName].killed);
  assert(!canCoordinate(doc(), leadName));
  assert.equal(roster().coordinator.activity, "Coordinating");
  assert.equal(externalLead(doc()), undefined);
  assert.throws(() => manage({ action: "title", title: "Old", caller: leadName }), /killed/);
  manage({ action: "title", title: "Handback" });
  manage({ ...appoint, model: "opus" });
  assert.equal(roster()[leadName].provider, "claude");
  assert.notEqual(roster()[leadName].conversation_id, pilot.conversation_id);
  assert.equal(roster()[leadName].quota_paused_at, undefined);
  assert(canCoordinate(doc(), leadName));
  assert.equal(roster().coordinator.conversation_id, coordinator.conversation_id);
  assert.equal(new BoardStore(dir).readAll().length, 2);
});

test("relay and lead retain separate wake addresses and read cursors", async (t) => {
  const { manage, dir, roster } = sandbox(t);
  manage(appoint);
  const host = { swarmDir: dir, agent: "coordinator" };
  const lead = { swarmDir: dir, agent: leadName };
  assert((await boardWait({ ...host, park: true })).parked);
  assert.deepEqual(boardPost({ ...host, text: `@${leadName} new goal` }).woke_members, [leadName]);
  assert((await boardWait({ ...lead, park: true })).woke);
  boardRead(lead);
  assert((await boardWait({ ...host, park: true })).parked);
  const reply = boardPost({ ...lead, text: "@coordinator need a decision" });
  assert.equal(reply.message.role, "lead");
  assert.equal(reply.message.agent, leadName);
  assert.deepEqual(reply.woke_members, ["coordinator"]);
  assert.equal(roster().coordinator.status, "working");
  assert((await boardWait({ ...host, park: true })).woke);
  assert((await boardWait({ ...lead, park: true })).parked);
});

test("lead appointment and role changes reject invalid requests without partial writes", (t) => {
  const { manage, dir, roster } = sandbox(t);
  manage({ action: "add", name: "crew", n: 2, brief: "Build" });
  const before = readMembersDoc(dir);
  for (const role of [null, 0, "", "Coordinator", "observer", "monitor", ["coordinator"], {}])
    assert.throws(() => manage({ ...appoint, role: role as never }), /Invalid role/);
  for (const name of ["coordinator", "coordinator-2", "monitor", "narrator-2", "crew", `${leadName}-1`])
    assert.throws(() => manage({ ...appoint, name }));
  assert.throws(() => manage({ ...appoint, caller: "crew-1" }), /host/);
  assert.throws(() => manage({ ...appoint, brief: "" }), /brief/);
  assert.throws(() => manage({ ...appoint, tasks: ["Single"] }), /single brief/);
  assert.throws(() => manage({ ...appoint, n: 2 }), /single brief/);
  assert.throws(() => manage({ ...appoint, name: "crew-1" }));
  assert.throws(() => manage({ ...appoint, action: "model", name: "crew-1" }), /Invalid role/);
  assert.deepEqual(readMembersDoc(dir), before);
  manage({ ...appoint, name: leadName });
  assert.throws(() => manage({ ...appoint, name: "replacement", caller: leadName }), /host/);
  assert.throws(() => manage({ ...appoint, action: "model", role: "worker" }), /Invalid role/);
  for (const name of [leadName, `${leadName}-1`])
    assert.throws(() => manage({ action: "add", caller: leadName, name, n: 2, brief: "Copies" }), /Invalid worker name/);
  assert.equal(new BoardStore(dir).readAll().length, 2);
  assert.deepEqual(Object.keys(roster()), ["coordinator", "crew-1", "crew-2", leadName]);
});

test("lead manages unrelated workers, groups, titles, subscriptions and channels", (t) => {
  const { manage, dir, roster } = sandbox(t);
  manage({ action: "add", name: "engineer", brief: "Build" });
  manage({ action: "add", name: "qa", caller: "engineer", n: 2, brief: "Test" });
  manage({ action: "channel", op: "create", channel: "ops", caller: "engineer" });
  manage(appoint);
  const caller = leadName;
  manage({ caller, action: "title", title: "  Launch  " });
  assert.equal(readMembersDoc(dir).title, "Launch");
  manage({ caller, action: "channel", op: "create", channel: "reviews" });
  manage({ caller, action: "channel", op: "subscribe", channel: "ops", name: "qa-1" });
  assert.deepEqual(roster()["qa-1"].channels, ["ops"]);
  boardPost({ swarmDir: dir, agent: "qa-1", text: "Passed" });
  const messages = boardRead({ swarmDir: dir, agent: caller, unreadOnly: true }).messages;
  assert(messages.some((m) => m.text === "Passed" && m.channel === "ops"));
  manage({ caller, action: "channel", op: "unsubscribe", channel: "ops", name: "qa-1" });
  assert.deepEqual(roster()["qa-1"].channels, []);
  manage({ caller, action: "channel", op: "archive", channel: "ops" });
  assert(readMembersDoc(dir).channels.find((c) => c.name === "ops")?.archived);
  manage({ caller, action: "add", name: "helper", brief: "Review" });
  assert.deepEqual(roster().helper.channels, []);
  assert.equal(roster().helper.model_alias, "astra-xhigh");
  assert.equal(roster().helper.added_by, caller);
  manage({ caller, action: "model", name: "qa-2", model: "astra-medium" });
  assert.equal(roster()["qa-2"].model_alias, "astra-medium");
  manage({ caller, action: "kill", name: "qa" });
  assert(roster()["qa-1"].killed && roster()["qa-2"].killed);
  manage({ caller, action: "kill", name: "engineer" });
  assert(roster().engineer.killed);
  manage({ action: "kill", name: caller });
  assert(!roster().helper.killed);
  manage({ action: "kill", name: "helper" });
  assert(roster().helper.killed);
});

test("host and lead are protected, self model switches keep authority and worker limits hold", (t) => {
  const { manage, roster, dir } = sandbox(t);
  manage(appoint);
  manage({ caller: leadName, action: "add", name: "dev", brief: "Check" });
  manage({ caller: leadName, action: "channel", op: "create", channel: "ops" });
  for (const caller of [leadName, "dev"]) {
    for (const name of ["coordinator", leadName])
      assert.throws(() => manage({ caller, action: "kill", name }), /Permission/);
    assert.throws(() => manage({ caller, action: "model", name: "coordinator", model: "opus" }));
    assert.throws(() =>
      manage({ caller, action: "channel", op: "subscribe", channel: "ops", name: "coordinator" }),
    );
  }
  const caller = "dev";
  assert.throws(() => manage({ caller, action: "title", title: "Denied" }), /coordinator/);
  assert.throws(() => manage({ caller, action: "channel", op: "archive", channel: "ops" }), /Permission/);
  assert.throws(() => manage({ caller, action: "model", model: "opus", name: leadName }), /Permission/);
  manage({ action: "model", name: leadName, model: "sonnet" });
  assert.equal(roster()[leadName].provider, "claude");
  mutateMembersDoc(dir, (d) => {
    d.members[leadName].status = "working";
    d.members.dev.claimed_seq = 2;
  });
  assert.throws(() => manage({ action: "model", name: leadName, model: "astra" }), /working/);
  assert.throws(() => manage({ caller: leadName, action: "model", name: "dev", model: "astra" }), /working/);
  manage({ caller: leadName, action: "model", model: "astra" });
  assert.equal(roster()[leadName].provider, "codex");
  assert(canCoordinate(readMembersDoc(dir), leadName));
  assert.equal(roster().coordinator.model, "antigravity");
});

test("the active commander alone manages singleton observers and observers cannot gain authority", (t) => {
  const { manage, roster } = sandbox(t);
  manage({ action: "add", name: "monitor", brief: "Observe" });
  manage(appoint);
  const caller = leadName;
  manage({ caller, action: "add", role: "worker", name: "narrator", brief: "Narrate" });
  assert.equal(roster().narrator.role, "narrator");
  assert.deepEqual(roster().narrator.channels, ["*"]);
  assert.throws(() => manage({ caller, action: "add", name: "monitor-2", brief: "Duplicate" }), /observer/);
  assert.throws(() => manage({ caller: "monitor", action: "title", title: "Denied" }), /Observer/);
  assert.throws(() => manage({ caller: "narrator", action: "kill", name: leadName }), /Observer/);
  manage({ caller, action: "model", name: "monitor", model: "sonnet" });
  assert.equal(roster().monitor.role, "monitor");
  manage({ caller, action: "kill", name: "monitor" });
  manage({ caller, action: "add", name: "dev", brief: "Read" });
  assert.throws(
    () => manage({ caller: "dev", action: "add", name: "monitor-2", brief: "Observe" }),
    /observer/,
  );
  manage({ caller, action: "add", name: "monitor-2", brief: "Observe" });
  assert.equal(roster()["monitor-2"].role, "monitor");
});

test("forks of the host or an active or retired lead get public history only", (t) => {
  const { manage, roster, dir } = sandbox(t);
  manage(appoint);
  manage({ caller: leadName, action: "add", name: "dev", brief: "Test" });
  boardPost({ swarmDir: dir, agent: leadName, text: "Shared context" });
  for (const agent of [leadName, "coordinator"]) {
    appendTranscript(dir, agent, { kind: "text", text: "Private context" });
    mutateMembersDoc(dir, (d) => {
      d.members[agent].session_id = "secret";
      d.members[agent].session_runtime = "codex";
    });
  }
  const check = (name: string, fork: string) => {
    manage({ action: "add", caller: "dev", model: "astra", name, fork, brief: "Review" });
    assert.equal(roster()[name].pending_fork_session, null);
    const text = readTranscript(dir, name).map((e) => e.text).join("\n");
    assert.match(text, /Shared context/);
    assert.doesNotMatch(text, /Private context/);
  };
  check("hostcopy", "coordinator");
  check("leadcopy", leadName);
  manage({ action: "kill", name: leadName });
  check("retiredcopy", leadName);
});

test("reserved lead address and shards never promote legacy workers or retire them by accident", (t) => {
  const { manage, roster, dir } = sandbox(t);
  for (const name of [leadName, `${leadName}-1`])
    assert.throws(() => manage({ action: "add", name, brief: "Worker" }), /Invalid worker name/);
  manage({ action: "add", name: "existing", brief: "Check" });
  for (const name of [leadName, `${leadName}-1`]) {
    mutateMembersDoc(dir, (d) => {
      delete d.members[leadName];
      d.members[name] = { ...d.members.existing };
    });
    const doc = readMembersDoc(dir);
    assert(!canCoordinate(doc, name));
    assert.equal(externalLead(doc), undefined);
    assert.throws(() => manage({ caller: name, action: "title", title: "Denied" }), /coordinator/);
    assert.throws(() => manage(appoint), /already exists|worker group/);
    assert.equal(roster()[name].role, "worker");
    assert(!roster()[name].killed);
    manage({ action: "kill", name });
    assert.throws(() => manage(appoint), /already exists|worker group/);
  }
});

test("reappointment waits for old claims, PIDs and inherited workspaces to clear", async (t) => {
  const { manage, roster, dir } = sandbox(t);
  manage({ ...appoint, workspace: "share" });
  const path = roster()[leadName].worktree_path!;
  manage({ caller: leadName, action: "add", name: "helper", brief: "Check" });
  manage({ action: "kill", name: leadName });
  assert(roster()[leadName].cleanup_pending);
  assert.throws(() => manage(appoint), /retirement/);
  assert(existsSync(path));
  manage({ action: "kill", name: "helper" });
  assert(!existsSync(path));
  for (const flag of ["claimed_seq", "active_pid"] as const) {
    mutateMembersDoc(dir, (d) => {
      d.members[leadName][flag] = 1;
    });
    assert.throws(() => manage(appoint), /retirement/);
    mutateMembersDoc(dir, (d) => {
      delete d.members[leadName][flag];
    });
  }
  manage(appoint);
  mutateMembersDoc(dir, (d) => {
    d.members[leadName].claimed_seq = 3;
  });
  await waitForRetirement(dir, [leadName]);
});

test("failed and successful reappointment forks preserve the old transcript and board", (t) => {
  const { manage, roster, dir } = sandbox(t);
  manage(appoint);
  manage({ caller: leadName, action: "add", name: "dev", brief: "Build" });
  appendTranscript(dir, leadName, { kind: "text", text: "Original context" });
  appendTranscript(dir, "dev", { kind: "text", text: "New context" });
  mutateMembersDoc(dir, (d) => {
    d.members[leadName].session_id = "original";
    d.members[leadName].session_runtime = "codex";
  });
  manage({ action: "kill", name: leadName });
  const old = readTranscript(dir, leadName);
  const rows = new BoardStore(dir).readAll();
  const fork = { ...appoint, fork: "dev" };
  const source = join(dir, "transcripts", "dev.jsonl");
  renameSync(source, source + ".bak");
  symlinkSync(source + ".bak", source);
  assert.throws(() => manage(fork), /symlink/);
  assert.deepEqual(readTranscript(dir, leadName), old);
  assert.deepEqual(new BoardStore(dir).readAll(), rows);
  assert(roster()[leadName].killed);
  unlinkSync(source);
  renameSync(source + ".bak", source);
  manage(fork);
  const after = readTranscript(dir, leadName);
  assert.deepEqual(after.slice(0, old.length), old);
  assert.equal(after[old.length].title, APPOINTMENT_BOUNDARY);
  assert.match(after[old.length + 1].text!, /New context/);
  assert.equal(roster()[leadName].session_id, undefined);
  assert.equal(roster()[leadName].pending_fork_session, null);
  assert.deepEqual(new BoardStore(dir).readAll().slice(0, rows.length), rows);
});
