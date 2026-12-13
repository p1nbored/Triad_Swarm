import test from "node:test";
import assert from "node:assert/strict";
import {
  isNamedInText,
  mentionsOfRoster,
  mentionsMember,
  extractChannelMentions,
  effectiveChannels,
  validateChannelName,
  messageWakesMember,
  computeMemberBoardView,
} from "../src/channels";
import { BoardStore } from "../src/board_store";
import { boardPost, inbox } from "../src/swarm_ops";
import { sandbox } from "./fixture";

test("mentions match whole names and numbered shards, respecting Unicode token boundaries", () => {
  const names = ["worker-1", "worker-2", "worker-3", "workers", "work"];
  assert.deepEqual(mentionsOfRoster("Try @WORKER, @all.", names), { mentions: names.slice(0, 3), all: true });
  assert.deepEqual(mentionsOfRoster("@worker-2 check", names).mentions, ["worker-2"]);
  for (const text of ["me@worker", "猫@worker", "@worker-extra", "@workers", "@worker猫"])
    assert.equal(isNamedInText(text, "worker-1"), false);
  assert(mentionsMember("@ALL", "jack"));
});
test("channel tokens are unique and reserved names are rejected", () => {
  assert.deepEqual(extractChannelMentions("@#Api @#api @#main @#all x@#dev @#here @#bad_name"), [
    "api",
    "main",
  ]);
  for (const name of ["all", "here", "main", "a_b", "1a"]) assert.throws(() => validateChannelName(name));
  assert.throws(() => validateChannelName("#API"));
  for (const role of ["coordinator", "lead", "narrator", "monitor"])
    assert.deepEqual(effectiveChannels(role, null, "x"), ["*"]);
  assert.deepEqual(effectiveChannels("helper", null, "x"), []);
});
test("control records replay historical visibility, channel addressing and both wake modes", (t) => {
  const { dir, manage, roster } = sandbox(t);
  manage({ action: "add", name: "dev", brief: "Build" });
  const p = (text: string, channel = "main") =>
    boardPost({ swarmDir: dir, agent: "coordinator", text, channel });
  manage({ action: "channel", op: "create", channel: "other" });
  const early = p("@#api before creation", "other").message;
  manage({ action: "channel", channel: "api", op: "create" });
  const hidden = p("before subscription", "api").message;
  manage({ action: "channel", channel: "api", op: "subscribe", name: "dev" });
  const plain = p("visible", "api").message;
  const addressed = p("@#api during subscription", "other").message;
  manage({ action: "channel", channel: "api", op: "unsubscribe", name: "dev" });
  const late = p("hidden again", "api").message;
  const direct = p("@dev direct", "other").message;
  manage({ action: "channel", channel: "api", op: "archive" });
  const after = p("@#api after archive", "other").message;
  assert.throws(() => p("blocked", "api"), /archived/);
  const msgs = new BoardStore(dir).readAll();
  const member = roster().dev;
  const view = computeMemberBoardView("dev", member, msgs);
  for (const m of [plain, addressed, direct]) assert(view.visible.some((v) => v.seq === m.seq));
  for (const m of [early, hidden, late, after]) assert(!view.visible.some((v) => v.seq === m.seq));
  assert(view.unread.every((m) => !m.control));
  assert.deepEqual(
    inbox("dev", member, msgs)
      .waking.slice(-2)
      .map((m) => m.seq),
    [addressed.seq, direct.seq],
  );
  assert(inbox("dev", { ...member, wake_mode: "anything" }, msgs).waking.some((m) => m.seq === plain.seq));
  assert(!messageWakesMember("dev", member, { ...direct, kind: "system" }, view.registry));
  assert(!messageWakesMember("dev", member, { ...direct, agent: "dev" }, view.registry));
  assert(!messageWakesMember("dev", { ...member, status: "killed" }, direct, view.registry));
  assert.deepEqual(
    msgs.filter((m) => m.control).map((m) => m.control!.op),
    ["create", "create", "subscribe", "unsubscribe", "archive"],
  );
});

test("channels wake only from explicit creation, main cannot be addressed and shards have no phantom recipients", (t) => {
  const { manage, dir, roster } = sandbox(t);
  manage({ action: "add", name: "fix", n: 2, brief: "Check" });
  const post = (text: string, channel = "main") => boardPost({ swarmDir: dir, agent: "user", text, channel });
  assert.throws(() => post("invalid", "##bad"));
  post("@#implicit early");
  assert.throws(() => post("now", "implicit"));
  manage({ action: "channel", op: "create", channel: "implicit" });
  post("@#implicit later");
  assert.deepEqual(
    inbox("coordinator", roster().coordinator, new BoardStore(dir).readAll()).waking.map((m) => m.text),
    ["@#implicit later"],
  );
  assert.throws(() => post("@#main hello"), /@#main/);
  assert.deepEqual(post("@FIX @fix-1 @fix猫 #10000000 #0").message.mentions, ["fix-1", "fix-2"]);
  assert.deepEqual(new BoardStore(dir).readAll().at(-1)?.refs, [10000000]);
});
