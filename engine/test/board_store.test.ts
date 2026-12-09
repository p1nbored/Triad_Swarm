import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { BoardStore, CursorTracker, MembersEmitter, QUOTA_RE, QuotaWatchdog, ViewEmitter, emptyView, extractMentions, extractRefs, fitView, parseResumeAt } from "../src/board_store";
import type { PhaseInfo, ViewDoc } from "../src/types";
import { readJsonFile, tempDir } from "./helpers";

// When re-run as a child (see the concurrency test) this file is only a writer.
if (process.env.TRIAD_BOARD_WRITER) {
  const board = new BoardStore(process.env.TRIAD_BOARD_WRITER);
  for (let i = 0; i < 40; i += 1) board.append({ agent: `writer-${process.pid}`, text: `post ${i}` });
  process.exit(0);
}

const phase: PhaseInfo = { index: 1, total: 4, label: "Adaptive Triage" };

test("board.jsonl: one object per line in the Section 4.2 shape", () => {
  const dir = tempDir();
  const board = new BoardStore(dir);
  const first = board.append({ agent: "fable-master", role: "coordinator", model: "claude-fable", text: "@be-astra implement frozen contract #1" });
  assert.deepEqual(
    { ...first, ts: "T" },
    { seq: 1, ts: "T", agent: "fable-master", role: "coordinator", model: "claude-fable", text: "@be-astra implement frozen contract #1", mentions: ["be-astra"], refs: [1], channel: "main", kind: "post" }
  );
  assert.match(first.ts, /^\d{4}-\d\d-\d\dT/);
  board.append({ agent: "be-astra", text: "done" });
  const lines = readFileSync(join(dir, "board.jsonl"), "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((l) => JSON.parse(l).seq), [1, 2]);
});

test("board.jsonl: sequence continues after a foreign writer, even one that left no trailing newline", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "board.jsonl"), '{"seq":1,"ts":"2026-01-01T00:00:00Z","agent":"gemini-liaison","text":"bootstrap","mentions":[],"refs":[],"channel":"main"}');
  const board = new BoardStore(dir);
  assert.equal(board.append({ agent: "system", text: "next" }).seq, 2);
  assert.equal(board.readAll().length, 2);
  assert.equal(board.headSeq(), 2);
});

test("board.jsonl: concurrent writer processes never duplicate or skip a sequence number", async () => {
  const dir = tempDir();
  const writers = Array.from(
    { length: 4 },
    () =>
      new Promise<number | null>((resolve, reject) => {
        const child = spawn(process.execPath, [__filename], { env: { ...process.env, TRIAD_BOARD_WRITER: dir }, stdio: "ignore" });
        child.on("error", reject);
        child.on("close", resolve);
      })
  );
  assert.deepEqual(await Promise.all(writers), [0, 0, 0, 0]);
  const seqs = new BoardStore(dir).readAll().map((m) => m.seq);
  assert.equal(seqs.length, 160);
  assert.deepEqual(seqs, Array.from({ length: 160 }, (_, i) => i + 1));
});

test("mentions and refs are extracted without matching e-mail addresses or entities", () => {
  assert.deepEqual(extractMentions("@fable-master ping @be-astra, not dev@example.com or a/@x"), ["fable-master", "be-astra"]);
  assert.deepEqual(extractRefs("see #12 and #3, not &#39; or abc#4"), [12, 3]);
});

test("4-cursor tracker: write, ingest, view and per-member read cursors persist", () => {
  const dir = tempDir();
  const board = new BoardStore(dir);
  const cursors = new CursorTracker(dir);
  board.append({ agent: "user", text: "@fable-master use tabs" });
  assert.deepEqual(cursors.ingest(board).map((m) => m.text), ["@fable-master use tabs"]);
  assert.deepEqual(cursors.ingest(board), []);

  // A half-written line is left for the next read.
  appendFileSync(join(dir, "board.jsonl"), '{"seq":2,"ts":"x","agent":"user","text":"partial');
  assert.deepEqual(cursors.ingest(board), []);
  appendFileSync(join(dir, "board.jsonl"), ' line","mentions":[],"refs":[],"channel":"main"}\n');
  assert.deepEqual(cursors.ingest(board).map((m) => m.seq), [2]);

  cursors.noteWrite(2);
  cursors.noteView(2);
  cursors.markRead("fable-master", 2);
  cursors.markRead("fable-master", 1);
  cursors.save();
  const restored = new CursorTracker(dir).get();
  assert.equal(restored.write_seq, 2);
  assert.equal(restored.ingest_seq, 2);
  assert.equal(restored.view_seq, 2);
  assert.deepEqual(restored.member_read, { "fable-master": 2 });
  assert.deepEqual(new CursorTracker(dir).ingest(board), [], "a restarted supervisor does not re-ingest");
});

test("members.json: atomic emitter keeps agy-server's seed and the Section 4.2 shape", () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, "members.json"),
    JSON.stringify({ title: "Seeded", tier: "L", phase, members: { "gemini-liaison": { role: "liaison", model: "gemini-4-carbon", provider: "gemini-5x", status: "working", activity: "Dispatching", steps: 2, last_read_seq: 1, updated_at: "2026-01-01T00:00:00Z" } } })
  );
  const members = new MembersEmitter(dir, { title: "Mission", tier: "M", phase });
  members.upsert("fable-master", { role: "coordinator", model: "claude-fable", provider: "claude-20x", status: "working", activity: "Compiling   Wave 1\nDAG" });
  members.step("fable-master", "Read src/a.ts");
  members.step("fable-master", "Edit src/a.ts");
  members.flushNow();
  const doc = readJsonFile(join(dir, "members.json"));
  assert.equal(doc.title, "Seeded");
  assert.equal(doc.tier, "M");
  assert.equal(doc.members["gemini-liaison"].steps, 2);
  assert.deepEqual(Object.keys(doc.members["fable-master"]).sort(), ["activity", "last_read_seq", "model", "provider", "role", "status", "steps", "updated_at"]);
  assert.equal(doc.members["fable-master"].steps, 2);
  assert.equal(doc.members["fable-master"].activity, "Edit src/a.ts");
  members.settleAll("killed", "Aborted");
  assert.equal(members.get("gemini-liaison")?.status, "killed");
});

test("view.json: stays under the 64KB cap and keeps its shape", () => {
  const huge: ViewDoc = emptyView({ headline: "H", tier: "L", phase });
  for (let i = 0; i < 60; i += 1) {
    huge.workstreams.push({ id: `s${i}`, title: "t".repeat(400), status: "running", summary: "x".repeat(4000), files: Array.from({ length: 80 }, (_, f) => `src/dir/file-${f}.ts`), refs: [] });
    huge.attention.push({ id: `a${i}`, kind: "warning", title: "w".repeat(300), detail: "d".repeat(3000), ts: "t" });
  }
  const { doc, json } = fitView(huge, 65536);
  assert.ok(Buffer.byteLength(json) <= 65536, `view is ${Buffer.byteLength(json)} bytes`);
  assert.deepEqual(Object.keys(doc).sort(), Object.keys(huge).sort());
  assert.ok(doc.workstreams.length > 0);

  const small = emptyView({ headline: "H", tier: "S", phase });
  assert.equal(fitView(small, 65536).doc, small, "a view that fits is not touched");
});

test("view.json: attention alerts, workstreams, and the ratchet adoption flag set by the Aux Pane", () => {
  const dir = tempDir();
  const view = new ViewEmitter(dir, { headline: "Mission", tier: "M", phase }, 65536);
  view.raise({ id: "quota-claude-20x", kind: "429", title: "rate-limited" });
  view.raise({ id: "quota-claude-20x", kind: "429", title: "rate-limited again" });
  view.upsertWorkstream({ id: "sub", title: "Subtract", status: "running" });
  view.upsertWorkstream({ id: "sub", status: "done", files: ["src/sub.js"] });
  view.mutate((v) => {
    v.ratchet = { title: "T", rule: "Always validate arity.", target_file: "AGENTS.md" };
  });
  view.setSeq(7);
  view.flushNow();
  let doc = readJsonFile<ViewDoc>(join(dir, "view.json")) as ViewDoc;
  assert.deepEqual(
    Object.keys(doc).sort(),
    ["as_of_seq", "attention", "headline", "phase", "proposals", "ratchet", "reviews", "screenshots", "tier", "version", "workstreams"]
  );
  assert.equal(doc.attention.length, 1);
  assert.equal(doc.attention[0].title, "rate-limited again");
  assert.deepEqual(doc.workstreams, [{ title: "Subtract", status: "done", files: ["src/sub.js"], refs: [], id: "sub" }]);
  assert.equal(doc.as_of_seq, 7);

  // agy-server flips `adopted` in place; the next engine write must not undo it.
  writeFileSync(join(dir, "view.json"), JSON.stringify({ ...doc, ratchet: { ...doc.ratchet, adopted: true, adopted_at: "2026-01-02T00:00:00Z" } }));
  view.clear("quota-claude-20x");
  view.flushNow();
  doc = readJsonFile<ViewDoc>(join(dir, "view.json")) as ViewDoc;
  assert.equal(doc.ratchet?.adopted, true);
  assert.deepEqual(doc.attention, []);
});

test("QUOTA_RE matches real throttling messages and not ordinary output", () => {
  for (const hit of [
    "API Error: 429 Too Many Requests",
    "rate_limit_error: This request would exceed your rate limit",
    "You've hit your session limit · resets 3pm",
    "You've hit your limit",
    "Server is temporarily limiting requests",
    "Request rejected (429)",
    "You've reached your usage limit. Try again in 2 hours",
    "insufficient_quota",
    "RESOURCE_EXHAUSTED",
  ]) {
    assert.match(hit, QUOTA_RE);
  }
  for (const miss of ["Edited 4290 lines", "All 12 tests passed", "limiter.ts updated", "exit code 1"]) {
    assert.doesNotMatch(miss, QUOTA_RE);
  }
});

test("parseResumeAt reads relative, retry-after, clock and epoch forms", () => {
  const now = new Date(2026, 0, 5, 10, 0, 0);
  assert.equal(parseResumeAt("try again in 5 minutes", now)?.getTime(), now.getTime() + 300000);
  assert.equal(parseResumeAt("Try again in 1 hour and 30 minutes.", now)?.getTime(), now.getTime() + 5400000);
  assert.equal(parseResumeAt("retry-after: 120", now)?.getTime(), now.getTime() + 120000);
  assert.equal(parseResumeAt("limit reached|1767610800", now)?.getTime(), 1767610800000);
  const clock = parseResumeAt("resets 3:30pm", now) as Date;
  assert.deepEqual([clock.getHours(), clock.getMinutes(), clock.getDate()], [15, 30, 5]);
  assert.equal((parseResumeAt("resets at 9am", now) as Date).getDate(), 6, "a time already past means tomorrow");
  assert.equal(parseResumeAt("something else broke", now), null);
});

test("quota watchdog: a hit closes the whole provider, reopens, and gives up after max retries", async () => {
  const events: string[] = [];
  const dog = new QuotaWatchdog({ backoffMs: [40, 80], maxRetries: 2, onPause: (h) => events.push(`pause:${h.provider}`), onResume: (h) => events.push(`resume:${h.provider}`) });
  assert.ok(dog.matches("HTTP 429"));
  assert.ok(!dog.matches("fine"));
  const started = Date.now();
  const hit = dog.trip("claude-20x", "fe-fable", "429 rate limit", 0);
  assert.ok(hit);
  assert.ok(dog.resumeTime("claude-20x") > Date.now());
  assert.equal(dog.resumeTime("codex-5x"), 0, "the other provider keeps running");
  await dog.pauseFor(hit);
  assert.ok(Date.now() - started >= 35);
  assert.deepEqual(events, ["pause:claude-20x", "resume:claude-20x"]);
  assert.equal(dog.trip("claude-20x", "fe-fable", "429", 2), null);
  // An abort cuts the wait short.
  dog.trip("claude-20x", "fe-fable", "429 try again in 60 seconds", 0);
  await assert.rejects(dog.waitUntilClear("claude-20x", () => {
    throw new Error("aborted");
  }), /aborted/);
});
