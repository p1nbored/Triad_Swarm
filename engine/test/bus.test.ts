import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config";
import { ControlChannel, MissionAborted } from "../src/control";
import { Mailbox } from "../src/mailbox";
import { readJsonFile, tempDir } from "./helpers";

const cfg = loadConfig();

test("outbox: requests are numbered files in the event_request shape", () => {
  const dir = tempDir();
  const mailbox = new Mailbox(dir, "m-1", cfg.schemas);
  const first = mailbox.emit("NEED_GEMINI_PROPOSAL", { title: "T" });
  const second = mailbox.emit("NEED_BROWSER_QA", { url: "http://localhost:3000" });
  const done = mailbox.emit("MISSION_COMPLETE", { summary: "ok" }, false);
  assert.deepEqual([first.event_id, second.event_id, done.event_id], ["0001-need-gemini-proposal", "0002-need-browser-qa", "0003-mission-complete"]);
  const onDisk = readJsonFile(join(dir, "events", "outbox", "0001-need-gemini-proposal.req.json"));
  assert.deepEqual(Object.keys(onDisk).sort(), ["event_id", "expects_reply", "mission_id", "payload", "ts", "type"]);
  assert.equal(onDisk.mission_id, "m-1");
  assert.equal(onDisk.expects_reply, true);
  assert.equal(done.expects_reply, false);
  assert.deepEqual(mailbox.list().map((e) => [e.event_id, e.type, e.answered]), [
    ["0001-need-gemini-proposal", "NEED_GEMINI_PROPOSAL", false],
    ["0002-need-browser-qa", "NEED_BROWSER_QA", false],
    ["0003-mission-complete", "MISSION_COMPLETE", false],
  ]);
  assert.throws(() => mailbox.emit("NOT_AN_EVENT" as never, {}), /event_request/);
});

test("inbox: reply-event accepts AGY's envelope in place and wraps a bare result", () => {
  const dir = tempDir();
  const mailbox = new Mailbox(dir, "m-1", cfg.schemas);
  const a = mailbox.emit("NEED_SECURITY_AUDIT", {});
  const b = mailbox.emit("USER_ESCALATION", {});

  // agy-server writes the inbox file itself, then passes that same path to reply-event.
  const inboxA = mailbox.responseFile(a.event_id);
  const envelope = { event_id: a.event_id, submitted_at: "2026-01-01T00:00:00.000Z", result: { verdict: "APPROVED_WITH_NOTES", findings: [] } };
  writeFileSync(inboxA, JSON.stringify(envelope));
  const delivered = mailbox.deliver(a.event_id, inboxA);
  assert.deepEqual([delivered.request?.type, delivered.wrapped, delivered.inboxFile], ["NEED_SECURITY_AUDIT", false, inboxA]);
  assert.deepEqual(readJsonFile(inboxA), envelope);
  assert.deepEqual(mailbox.response(a.event_id), envelope.result);

  // A hand-written reply file holding just the result.
  const bare = join(dir, "decision.json");
  writeFileSync(bare, JSON.stringify({ decision: "approve", note: "ship it" }));
  assert.equal(mailbox.deliver(b.event_id, bare).wrapped, true);
  const stored = readJsonFile(mailbox.responseFile(b.event_id));
  assert.equal(stored.event_id, b.event_id);
  assert.deepEqual(stored.result, { decision: "approve", note: "ship it" });
  assert.deepEqual(mailbox.response(b.event_id), { decision: "approve", note: "ship it" });
  assert.deepEqual(mailbox.list().map((e) => e.answered), [true, true]);
});

test("inbox: bad ids and unreadable files are refused; an unrequested reply is filed and flagged", () => {
  const dir = tempDir();
  const mailbox = new Mailbox(dir, "m-1", cfg.schemas);
  const event = mailbox.emit("NEED_IMAGE_GEN", {});
  const good = join(dir, "res.json");
  writeFileSync(good, JSON.stringify({ files: ["hero.png"] }));
  assert.throws(() => mailbox.deliver("../../etc/passwd", good), /Invalid event id/);
  const stray = mailbox.deliver("ev-prop-1", good);
  assert.equal(stray.request, null, "no outbox request matches");
  assert.deepEqual(readJsonFile(stray.inboxFile).result, { files: ["hero.png"] });
  assert.throws(() => mailbox.deliver(event.event_id, join(dir, "missing.json")), /missing or is not a JSON object/);
  writeFileSync(join(dir, "list.json"), "[1,2]");
  assert.throws(() => mailbox.deliver(event.event_id, join(dir, "list.json")), /not a JSON object/);
  assert.ok(!existsSync(mailbox.responseFile(event.event_id)));
  assert.equal(mailbox.response(event.event_id), null);
});

test("awaitResponse polls without a model call, times out to null, and stops on abort", async () => {
  const dir = tempDir();
  const mailbox = new Mailbox(dir, "m-1", cfg.schemas);
  const event = mailbox.emit("NEED_GEMINI_PROPOSAL", {});
  assert.equal(await mailbox.awaitResponse(event.event_id, { timeoutMs: 120, pollMs: 20 }), null);

  setTimeout(() => writeFileSync(mailbox.responseFile(event.event_id), JSON.stringify({ event_id: event.event_id, result: { summary: "S" } })), 80);
  assert.deepEqual(await mailbox.awaitResponse(event.event_id, { timeoutMs: 5000, pollMs: 20 }), { summary: "S" });

  const other = mailbox.emit("NEED_BROWSER_QA", {});
  let polls = 0;
  await assert.rejects(
    mailbox.awaitResponse(other.event_id, {
      pollMs: 10,
      check: () => {
        polls += 1;
        if (polls > 3) throw new MissionAborted();
      },
    }),
    MissionAborted
  );
});

test("control.json: status changes written by another process are picked up", async () => {
  const dir = tempDir();
  const supervisor = new ControlChannel(dir);
  assert.equal(supervisor.status(), "running");
  const changes: string[] = [];
  let aborted = 0;
  supervisor.onChange((s) => changes.push(s));
  supervisor.onAbort(() => (aborted += 1));

  const cli = new ControlChannel(dir);
  cli.write({ status: "paused", last_action: "pause", last_note: "hold on" });
  // agy-server then rewrites the file with its own mirror fields.
  writeFileSync(join(dir, "control.json"), JSON.stringify({ ...readJsonFile(join(dir, "control.json")), status: "paused", mirrored_by: "agy" }));

  let released = false;
  const gate = supervisor.gate().then(() => (released = true));
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(released, false, "the gate holds while paused");
  cli.write({ status: "running", last_action: "resume" });
  await gate;
  assert.deepEqual(changes, ["paused", "running"]);
  assert.equal((cli.read() as Record<string, unknown>).mirrored_by, "agy", "fields written by agy-server survive an engine write");
  assert.doesNotThrow(() => supervisor.check());

  cli.write({ status: "aborted", last_action: "abort" });
  await assert.rejects(supervisor.gate(), MissionAborted);
  assert.throws(() => supervisor.check(), MissionAborted);
  assert.equal(aborted, 1);
  supervisor.refresh();
  assert.equal(aborted, 1, "the abort handler fires once");
});
