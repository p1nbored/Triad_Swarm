// The completed two-person run in the four native pane references. Exercise
// the actual renderers offline, including canvas paint calls, without a browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";

const source = buildSync({
  bundle: true,
  write: false,
  format: "iife",
  globalName: "api",
  stdin: {
    resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    contents: ["swarm_model", "overview", "render_board", "pixel_bee", "render_members", "render_graph"]
      .map((id) => 'export * from "./' + id + '";')
      .join("\n"),
  },
}).outputFiles[0].text;

function renderers(document = {}) {
  const tiles = [];
  function canvas() {
    const pixels = new Map();
    const ctx = {
      clearRect() {
        pixels.clear();
      },
      fillRect(x, y) {
        pixels.set(x + "," + y, this.fillStyle);
      },
    };
    tiles.push(pixels);
    return { getContext: () => ctx, toDataURL: () => "data:image/png;base64," };
  }
  const context = {
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: (f) => f(),
    window: { addEventListener() {}, matchMedia: () => ({ matches: true }) },
    console: { warn(message, error) { throw error ?? Error(message); } },
    document: { createElement: canvas, ...document },
  };
  runInNewContext(source, context);
  return { ...context.api, tiles };
}

function fixture() {
  const post = (seq, agent, text, ...mentions) => ({
    seq,
    agent,
    text,
    mentions,
    ts: Date.UTC(2026, 11, 13, 5, 33) + (seq - 1) * 12000,
  });
  const member = (name) => ({ name, role: "worker", status: "waiting", model: "gemini-4-neon-xhigh" });
  return {
    swarm_dir: "/demo/.swarm/run",
    swarm_id: "run",
    workspace: "/demo",
    has_swarm: true,
    builtin_overview: true,
    graph_tab: true,
    raw_tab: false,
    head_seq: 4,
    members_state: {
      title: "简单命令演示",
      members: [
        { ...member("coordinator"), role: "coordinator" },
        member("runner"),
        { ...member("monitor"), role_worker: true },
      ],
    },
    plan: {
      goal: { title: "运行简单命令展示 Swarm 侧边栏", line: "执行系统信息命令并汇报结果。" },
      tasks: { runner: "运行 date、uname 与 sw_vers 命令" },
      threads: [
        { id: "demo", title: "简单命令演示", goal: "执行只读系统信息命令并返回输出。", tasks: ["runner"] },
      ],
    },
    messages: [
      post(1, "coordinator", "@runner Run `date && uname -a && sw_vers`", "runner"),
      post(2, "coordinator", "@monitor Monitor this swarm.", "monitor"),
      post(3, "runner", "@coordinator [done] Sun Dec 13\nProductName: macOS", "coordinator"),
      post(4, "coordinator", "[done] runner 已完成系统信息命令查询演示。"),
    ],
  };
}

test("Overview renders a plan without narrator files, with progress, thread and team controls", () => {
  const api = renderers();
  const snapshot = api.projectSnapshot(fixture());
  assert.equal(snapshot.view.exists, false);
  const model = api.toModel(snapshot);
  assert.equal(model.finished, true);
  const html = api.overviewView(model);
  assert.match(html, /Goal[\s\S]*运行简单命令展示 Swarm 侧边栏/);
  assert.match(html, /<b>1 of 1<\/b> tasks done/);
  assert.match(html, /data-o2t="demo" aria-expanded="false"[\s\S]*简单命令演示[\s\S]*1\/1/);
  assert.match(html, /The team[\s\S]*Coordinator[\s\S]*data-o2who=""[\s\S]*data-o2who="runner"/);
});

test("Board keeps the monitor brief, strips the leading recipient and paints distinct crowned and worker bees", () => {
  const api = renderers();
  const snapshot = api.projectSnapshot(fixture());
  assert.equal(snapshot.messages.length, 4);
  const first = api.stripLeadingMentions(snapshot.messages[0].text);
  const identity = (v) => v;
  assert.equal(
    api.markdown(first, identity, identity),
    "<p>Run <code>date &amp;&amp; uname -a &amp;&amp; sw_vers</code></p>",
  );
  assert.match(api.Hive.avatarHtml("coordinator"), /background:#1C1B22 url/);
  assert.match(api.Hive.avatarHtml("runner"), /color-mix\(in srgb, #e9e949 22%/);
  assert.equal(api.tiles[0].get("7,5"), "#E4566A");
  assert.notEqual(api.tiles[1].get("7,5"), "#E4566A");
});

test("Members excludes role workers from Team and shows models, post numbers and clean previews", () => {
  const api = renderers();
  const html = api.membersView(api.toModel(api.projectSnapshot(fixture())));
  assert.match(html, /Search members[\s\S]*@coordinator[\s\S]*gemini-4-neon-xhigh · #4/);
  assert.match(html, /Team<\/span><em>1<\/em>[\s\S]*@runner[\s\S]*运行 date、uname 与 sw_vers 命令/);
  assert.match(html, /gemini-4-neon-xhigh · #3[\s\S]*Sun Dec 13 ProductName: macOS/);
  assert.doesNotMatch(html, /@monitor|\[done\]/);
});

test("Hive replay places the thread above the coordinator and completes the worker on post three", () => {
  const api = renderers();
  const model = api.toModel(api.projectSnapshot(fixture()));
  const before = api.hiveStates(model, 2);
  const after = api.hiveStates(model, 3);
  assert.equal(before.st.runner.st, "working");
  assert.equal(after.st.runner.st, "done");
  assert.equal(after.beam.a, "runner");
  assert.equal(after.beam.to[0], "coordinator");
  const cells = api.hiveCells(model, after);
  assert.deepEqual(Array.from(api.hiveSlots(cells.length)[0]), [0, -1]);
  assert.deepEqual([cells.length, cells[0].done, cells[0].total], [1, 1, 1]);
});

test("A result-only opener pins polling to its run, stale results cannot override an explicit selection", () => {
  const { openerTarget } = renderers();
  const snapshot = fixture();
  assert.equal(openerTarget({}, snapshot).swarm_dir, snapshot.swarm_dir);
  assert.equal(openerTarget({ swarm_dir: "/elsewhere" }, snapshot), null);
  assert.equal(openerTarget({ swarm_id: "other" }, snapshot), null);
  assert.equal(openerTarget({ workspace_dir: "/other" }, snapshot), null);
  assert.equal(openerTarget({ tab: "board", swarm_id: "run" }).tab, undefined);
});

test("Narrator freshness uses transcript time and supports roster diagnostics", () => {
  const api = renderers();
  const dto = fixture();
  dto.members_state.members.push({ name: "narrator", failure: { kind: "quota", text: "Paused" } });
  dto.narrator = { name: "narrator", transcript_mtime: 123456, state: "paused", conversation_id: "c" };
  const { narrator } = api.projectSnapshot(dto);
  assert.equal(narrator.transcriptMtime, 123456);
  assert.equal(narrator.conversation_id, "c");
  assert.equal(narrator.reason, "quota");
  assert.equal(narrator.detail, "Paused");
});

function delegated() {
  const dto = fixture();
  const [host] = dto.members_state.members;
  host.status = "working";
  host.activity = "Relay activity";
  dto.members_state.members.push({
    name: "lead", role: "lead", status: "waiting", model: "gpt-6.3-astra-xhigh",
    provider: "codex", can_switch_model: true, conversation_id: "external",
  });
  dto.messages[2].mentions = ["lead"];
  dto.messages[2].text = "@lead [done] Checked";
  Object.assign(dto.messages[3], { agent: "lead", text: "@coordinator [done] Complete", mentions: ["coordinator"] });
  return dto;
}

test("Delegation keeps one crown, the lead's status and model, and original Board identities", () => {
  const api = renderers();
  const dto = delegated();
  const snap = api.projectSnapshot(dto);
  const model = api.toModel(snap);
  assert.equal(model.finished, true);
  assert.equal(model.members.coordinator.rawName, "lead");
  assert.equal(model.members.coordinator.now, "Complete");
  assert.equal(model.latest.agent, "lead");
  assert.deepEqual(Object.keys(model.members).sort(), ["coordinator", "runner", "~monitor", "~relay"]);
  const html = api.membersView(model);
  assert.match(html, /data-open-member="lead"[\s\S]*@lead[\s\S]*Lead · Waiting[\s\S]*gpt-6.3-astra-xhigh · #4/);
  assert.doesNotMatch(html, /@coordinator|Relay activity/);
  assert.match(api.overviewView(model), /The team[\s\S]*Lead · @lead[\s\S]*Complete/);
  assert.equal(api.hiveStates(model, 3).beam.to[0], "coordinator");
  assert.equal(api.hiveStates(model, 4).beam.to[0], "~relay");
  const cells = api.hiveCells(model, api.hiveStates(model, 4));
  assert.equal(cells.some((c) => c.id === "_relay" && c.title === "Coordinator" && c.count === "Relay"), true);
  assert.equal(cells.reduce((a, c) => a + c.total, 0), 1);
  assert.equal(snap.messages[3].agent, "lead");
  assert.deepEqual(snap.messages[3].mentions, ["coordinator"]);
  assert.equal(snap.messages[0].agent, "coordinator");
  assert.match(api.Hive.avatarHtml("lead"), /background:#1C1B22 url/);
  assert.doesNotMatch(api.Hive.avatarHtml("coordinator"), /background:#1C1B22 url/);
});

test("Only the current commander closes idle work, with or without the relay mention", () => {
  const api = renderers();
  const dto = delegated();
  const render = () => api.toModel(api.projectSnapshot(dto));
  dto.messages[3].text = "[done] Complete";
  assert.equal(render().finished, true);
  dto.members_state.members[1].status = "working";
  assert.equal(render().finished, false);
  dto.members_state.members[1].status = "waiting";
  dto.messages[3].agent = "coordinator";
  assert.equal(render().finished, false);
  dto.members_state.members.at(-1).killed = true;
  dto.members_state.members[0].status = "waiting";
  assert.equal(render().finished, true);
  assert.equal(render().members.coordinator.rawName, "coordinator");
  assert.match(api.Hive.avatarHtml("coordinator"), /background:#1C1B22 url/);
  assert.doesNotMatch(api.Hive.avatarHtml("lead"), /background:#1C1B22 url/);
});

test("A legacy worker called lead stays a worker and a solo delegated plan shows its goal", () => {
  const api = renderers();
  const dto = delegated();
  const team = dto.members_state.members;
  team.at(-1).role = "worker";
  const legacy = api.toModel(api.projectSnapshot(dto));
  assert.equal(legacy.members.coordinator.rawName, "coordinator");
  assert.equal(legacy.members.lead.role, "worker");
  dto.members_state.members = [{ ...team.at(-1), role: "coordinator" }, team[0]];
  dto.plan.tasks = {};
  dto.plan.threads = [];
  dto.messages = [];
  const solo = api.toModel(api.projectSnapshot(dto));
  assert.equal(solo.members.coordinator.rawName, "lead");
  assert.equal(solo.total, 0);
  assert.match(api.overviewView(solo), /运行简单命令展示 Swarm 侧边栏/);
  assert.doesNotMatch(api.overviewView(solo), /tasks done|o2-threads|swarm-onboarding/);
});

// Drive the production drawer handlers against the actual control ids. The
// offscreen renderer covers layout and browser-native form validation.
function drawer(dto, selected = "") {
  const html = readFileSync(new URL("../board.html", import.meta.url), "utf8");
  const fields = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, {
    value: "", addEventListener() {}, replaceChildren() {}, querySelectorAll() { return []; },
    focus() {}, showModal() { this.open = true; }, close() { this.open = false; },
  }]));
  const $ = (id) => fields[id];
  $("worker-form").reset = () => {
    for (const key of Object.keys(fields)) if (key.startsWith("add-")) fields[key].value = "";
    $("add-role").value = "worker";
    $("add-workspace").value = "inherit";
  };
  $("worker-form").reset();
  const { WorkerPanel } = renderers({ getElementById: $ });
  const calls = [], logs = [];
  const panel = new WorkerPanel(async (args) => {
    calls.push(structuredClone(args));
    return { ok: true };
  }, async (args) => {
    logs.push(args.member);
    return { ok: true, member: args.member, total: 0, offset: 0, events: [] };
  });
  dto.member ??= "coordinator";
  dto.status ??= "active";
  dto.configured_models = [{ alias: "astra", runtime: "codex" }, { alias: "opus", runtime: "claude" }];
  panel.update(dto);
  panel.open(selected);
  function role(value) {
    $("add-role").value = value;
    $("add-role").onchange();
  }
  const submit = () => $("worker-form").onsubmit({ preventDefault() {} });
  return { $, panel, calls, logs, role, submit };
}

test("Role selector locks the address, preserves worker drafts and sends only a single appointment", async () => {
  const dto = fixture();
  const { $, calls, role, submit } = drawer(dto);
  $("add-name").value = "doc";
  $("add-n").value = "2";
  $("add-tasks").value = "Review\nWrite";
  role("lead");
  assert.equal($("add-name").value, "lead");
  assert.equal($("add-submit").textContent, "Add lead");
  assert.equal($("role-note").textContent, "@lead directs workers and maintains the plan. @coordinator reports to you and relays your input to @lead.");
  assert.equal($("add-name").readOnly, true);
  assert.equal($("add-n").disabled, true);
  assert.equal($("add-tasks").disabled, true);
  role("worker");
  assert.equal($("add-name").value, "doc");
  assert.equal($("add-n").disabled, false);
  role("lead");
  $("add-name").value = "someone";
  $("add-model").value = "astra";
  $("add-effort").value = "xhigh";
  $("add-brief").value = "Coordinate";
  submit();
  submit();
  await new Promise(setImmediate);
  assert.equal($("lead-option").disabled, true);
  assert.equal($("add-submit").disabled, true);
  submit();
  role("lead");
  submit();
  assert.deepEqual(calls, [{
    swarm_dir: dto.swarm_dir, action: "add", role: "lead", name: "lead",
    model: "astra", effort: "xhigh", brief: "Coordinate", workspace_mode: "inherit",
  }]);
});

test("Duplicate, stopped, legacy and non-host appointment attempts are blocked, worker shards still work", () => {
  for (const member of [
    { name: "lead", role: "coordinator", status: "stopped" },
    { name: "lead", role: "worker", status: "waiting" },
    { name: "lead-1", role: "worker", status: "killed" },
    null,
  ]) {
    const dto = fixture();
    if (member) dto.members_state.members.push(member);
    else dto.member = "runner";
    const { $, role, calls, submit } = drawer(dto);
    assert.equal($("lead-option").disabled, true);
    role("lead");
    submit();
    assert.equal(calls.length, 0);
  }
  const { $, calls, submit } = drawer(fixture());
  $("add-name").value = "lead-2";
  submit();
  assert.equal(calls.length, 0);
  $("add-name").value = "doc";
  $("add-brief").value = "Review";
  $("add-tasks").value = "Read\nWrite";
  submit();
  assert.equal(calls[0].role, "worker");
  assert.equal(calls[0].n, 2);
  assert.deepEqual(calls[0].tasks, ["Read", "Write"]);
});

test("Lead transcript and waiting-only switch target the named agent, never the relay", () => {
  const dto = delegated();
  const { $, calls, logs, panel } = drawer(dto, "lead");
  assert.deepEqual(logs, ["lead"]);
  assert.match($("worker-meta").textContent, /Lead · waiting · Codex CLI · gpt-6.3-astra-xhigh/);
  assert.doesNotMatch($("worker-select").innerHTML, /@coordinator/);
  assert.match($("worker-select").innerHTML, /@lead · Lead/);
  assert.equal($("worker-kill").textContent, "Retire lead");
  assert.equal($("lead-option").disabled, true);
  const lead = dto.members_state.members.at(-1);
  lead.status = "working";
  panel.update(dto);
  assert.equal($("worker-change").hidden, true);
  $("worker-switch").onclick();
  assert.equal(calls.length, 0);
  lead.status = "waiting";
  panel.update(dto);
  assert.equal($("worker-change").hidden, false);
  $("switch-model").value = "opus";
  $("switch-effort").value = "high";
  $("worker-switch").onclick();
  assert.deepEqual(calls, [{ action: "model", name: "lead", model: "opus", effort: "high", swarm_dir: dto.swarm_dir }]);
});

test("Retirement is confirmed, disarmed on reappointment, and enables handback even when stopped", () => {
  const dto = delegated();
  const { $, panel, calls } = drawer(dto, "lead");
  const lead = dto.members_state.members.at(-1);
  $("worker-kill").onclick();
  assert.equal($("kill-confirm").hidden, false);
  assert.equal($("retire-note").hidden, false);
  assert.equal(calls.length, 0);
  lead.conversation_id = "another";
  panel.update(dto);
  $("kill-yes").onclick();
  assert.equal(calls.length, 0);
  lead.status = "stopped";
  panel.update(dto);
  assert.equal($("worker-stop").hidden, false);
  $("worker-kill").onclick();
  $("kill-yes").onclick();
  assert.deepEqual(calls, [{ action: "kill", name: "lead", swarm_dir: dto.swarm_dir }]);
  Object.assign(lead, { killed: true, status: "killed" });
  panel.update(dto);
  assert.equal($("worker-stop").hidden, true);
  assert.equal($("lead-option").disabled, false);
  assert.match($("worker-select").innerHTML, /@lead · Retired lead/);
  assert.equal($("worker-add").hidden, false);
});

test("Read-only and closed panes retain transcript access and block all mutations", async () => {
  for (const access of [{ read_only: true }, { status: "closed" }]) {
    const dto = delegated();
    const { $, panel, calls, logs, submit } = drawer(dto, "lead");
    $("worker-kill").onclick();
    await panel.tick({ swarm_id: dto.swarm_id, ...access });
    for (const id of ["worker-change", "worker-stop", "worker-add", "worker-fork", "kill-confirm"])
      assert.equal($(id).hidden, true, id);
    $("worker-switch").onclick();
    $("worker-kill").onclick();
    $("kill-yes").onclick();
    submit();
    assert.equal(calls.length, 0);
    assert.equal(logs[0], "lead");
  }
});

test("Wait labels, wake previews and quota notices point at the current lead", () => {
  const api = renderers();
  const dto = delegated();
  dto.messages.pop();
  dto.messages[2].text = "@lead Can you review?";
  dto.members_state.members.at(-1).status = "working";
  let model = api.toModel(api.projectSnapshot(dto));
  assert.match(api.membersView(model), /Waiting on @lead/);
  assert.match(model.members.coordinator.now, /#3 from @runner/);
  dto.members_state.members.at(-1).status = "waiting";
  dto.system_attention = [{ member: "lead", kind: "quota", text: "Paused" }];
  model = api.toModel(api.projectSnapshot(dto));
  assert.equal(model.members.coordinator.status, "needs_you");
  assert.match(api.overviewView(model), /data-open-member="lead"[\s\S]*@lead ran out of quota/);
});

test("Role projection handles legacy slots, stale observer flags and retirement", () => {
  const api = renderers();
  for (const role of ["lead", "coordinator"]) {
    const dto = delegated();
    const entry = dto.members_state.members.at(-1);
    Object.assign(entry, { role, role_worker: true, status: "stopped" });
    const { members } = api.projectSnapshot(dto);
    assert.equal(api.coordinator(members).name, "coordinator");
    assert.equal(api.commander(members).name, "lead");
    assert.equal(api.lead(members).role, "lead");
    assert.equal(api.lead(members).roleWorker, false);
    assert.equal(api.isObserver(api.lead(members)), false);
    assert.equal(api.isObserver(members.find((m) => m.name === "monitor")), true);
    assert.equal(api.roleBadge("lead", "lead"), "Lead");
    assert.equal(api.roleBadge("coordinator", "lead"), "Relay");
    assert.equal(entry.role, role);
    entry.status = "killed";
    const retired = api.projectSnapshot(dto).members;
    assert.equal(api.lead(retired), undefined);
    assert.equal(api.commander(retired).name, "coordinator");
    assert.equal(api.roleBadge("lead", "coordinator"), "");
    assert.equal(api.roleBadge("coordinator", "coordinator"), "");
  }
});

test("Relay inspects workers but only manages the lead until handback", () => {
  for (const role of ["lead", "coordinator"]) {
    const dto = delegated();
    const entry = dto.members_state.members.at(-1);
    entry.role = role;
    dto.members_state.members[1].can_switch_model = true;
    const { $, panel, calls, logs, submit } = drawer(dto, "runner");
    assert.deepEqual(logs, ["runner"]);
    assert.equal($("relay-note").hidden, false);
    for (const id of ["worker-change", "worker-stop", "worker-add", "worker-fork"])
      assert.equal($(id).hidden, true, id);
    assert.equal($("add-submit").disabled, true);
    $("worker-switch").onclick();
    $("worker-kill").onclick();
    $("kill-yes").onclick();
    submit();
    assert.deepEqual(calls, []);
    panel.open("lead");
    assert.equal($("worker-change").hidden, false);
    assert.equal($("worker-stop").hidden, false);
    panel.open("runner");
    entry.status = "killed";
    panel.update(dto);
    assert.equal($("relay-note").hidden, true);
    assert.equal($("worker-change").hidden, false);
    assert.equal($("worker-stop").hidden, false);
    assert.equal($("worker-add").hidden, false);
    assert.equal($("add-submit").disabled, false);
  }
});

test("Mentions keeps the commander above a distinct relay, with stable board addresses", () => {
  const api = renderers();
  for (const role of ["lead", "coordinator", "worker"]) {
    const dto = delegated();
    dto.members_state.members.at(-1).role = role;
    const { members } = api.projectSnapshot(dto);
    const commander = api.commander(members).name;
    const nodes = api.mentionNodes(members, commander);
    assert.equal(nodes.length, 3);
    assert.equal(nodes[0].id, commander);
    assert.equal(nodes[0].row, 0);
    assert.equal(nodes.filter((n) => n.row === 0).length, 1);
    assert.equal(nodes.some((n) => n.id === "monitor"), false);
    if (role === "worker") {
      assert.equal(nodes[0].label, "coordinator");
      assert.ok(nodes.every((n) => !n.badge));
      assert.equal(nodes.find((n) => n.id === "lead").row, 1);
      continue;
    }
    assert.equal(api.nodeLabel(nodes[0], 6), "@lead");
    assert.equal(nodes[0].badge, "Lead");
    assert.equal(nodes[1].id, "coordinator");
    assert.equal(nodes[1].badge, "Relay");
    assert.equal(api.nodeLabel(nodes[1], 14), "@coordinator");
    assert.ok(nodes[1].row < nodes[2].row);
    for (const count of [0, 16]) {
      const extra = Array.from({ length: count }, (_, i) => ({ id: "other-" + i, row: 2 }));
      const { pos } = api.layout([...nodes, ...extra], 440);
      assert.ok(pos.get("lead").y < pos.get("coordinator").y);
      assert.ok(pos.get("lead").y < pos.get("runner").y);
    }
  }
});

test("Crowned Members row keeps the current Lead model and status outside the worker count", () => {
  const api = renderers();
  const dto = delegated();
  const lead = dto.members_state.members.at(-1);
  Object.assign(lead, { activity: "Reviewing the final report", model: "astra-high" });
  dto.members_state.members.push({ name: "reviewer", role: "worker", status: "working" });
  for (const status of ["Working", "Waiting", "Stopped"]) {
    lead.status = status.toLowerCase();
    const model = api.toModel(api.projectSnapshot(dto));
    const html = api.membersView(model);
    assert.match(html, new RegExp("Lead · " + status));
    assert.match(html, /astra-high · #4/);
    assert.match(html, /Team<\/span><em>2<\/em>/);
    assert.doesNotMatch(html, /@coordinator|Coordinator ·|Relay activity/);
    assert.equal(model.total, 2);
    const overview = api.overviewView(model);
    assert.match(overview, /Lead · @lead/);
    assert.match(overview, status === "Working" ? /Reviewing the final report/ : /Complete/);
    assert.doesNotMatch(overview, /Coordinator · @lead|Relay activity/);
  }
});

test("Hive reuses its crown through legacy appointment, handback and reappointment", () => {
  // Minimal map surface for the real SVG and hover text. Layout is checked
  // separately in the offscreen host.
  const element = () => ({
    children: [], dataset: {}, style: {}, isConnected: true, clientWidth: 480,
    addEventListener() {}, setAttribute() {},
    appendChild(el) {
      this.children.push(el);
      el.remove = () => this.children.splice(this.children.indexOf(el), 1);
    },
    classList: { toggle() {}, add() {}, remove() {} },
    querySelector: () => ({}),
    querySelectorAll: (sel) => sel === "button" ? [{}, {}, {}] : [],
  });
  const parts = {};
  const host = { firstElementChild: { ...element(), querySelector: (key) => parts[key] ??= element() } };
  const api = renderers({ createElement: element, addEventListener() {} });
  const dto = delegated();
  const entry = dto.members_state.members.at(-1);
  for (const [i, role] of ["coordinator", "killed", "lead", "lead", "lead"].entries()) {
    if (i === 3) parts[".hv"].clientWidth = 130;
    if (i === 4) parts[".hv"].clientWidth = 50;
    entry.role = role === "killed" ? "lead" : role;
    entry.status = role === "killed" ? "killed" : "waiting";
    dto.etag = String(i);
    api.Hive.map(api.projectSnapshot(dto), host);
    const svg = parts[".hv-svg"].innerHTML;
    const queens = parts[".hv-bees"].children.filter((b) => b.className.endsWith(" q"));
    assert.equal(queens.length, 1);
    if (role === "killed") {
      assert.match(svg, /<path class="hv-cell[^"]*" data-c="-1"[^>]*><title>Coordinator · @coordinator · /);
      assert.match(svg, /class="hv-t"[^>]*>Coordinator<\/text>/);
      assert.match(queens[0].title, /^@coordinator · /);
      assert.doesNotMatch(svg, /Lead · @lead|Coordinator · Relay/);
      assert.equal(parts[".hv-bees"].children.some((b) => b.dataset.n === "~relay"), false);
    } else {
      assert.match(svg, /<path class="hv-cell[^"]*" data-c="-1"[^>]*><title>Lead · @lead · /);
      assert.match(svg, /class="hv-t(?: sm)?"[^>]*>Lead<\/text>/);
      assert.match(queens[0].title, /^Lead · @lead · /);
      assert.match(svg, /<path class="hv-cell[^"]*" data-c="(?!-1)\d+"[^>]*><title>Coordinator · Relay · @coordinator<\/title>/);
      const relayBee = parts[".hv-bees"].children.find((b) => b.dataset.n === "~relay");
      if (i < 4) {
        assert.ok(relayBee);
        assert.equal(relayBee.className.endsWith(" q"), false);
        assert.match(relayBee.title, /^@coordinator · Relay · /);
        assert.notEqual(relayBee.style.transform, queens[0].style.transform);
      }
      assert.doesNotMatch(svg, /~relay/);
    }
  }
});

test("A narrator's stale summary never replaces a delegated commander's latest post", () => {
  const api = renderers();
  const dto = delegated();
  dto.view = { exists: true, json: { now: { coordinator: "Relay summary", lead: "Stale summary" } } };
  const model = api.toModel(api.projectSnapshot(dto));
  assert.match(api.overviewView(model), /Lead · @lead<\/b><p>Complete<\/p>/);
});

test("Drawer offers the canonical add role and explicitly identifies retirement", () => {
  const html = readFileSync(new URL("../board.html", import.meta.url), "utf8");
  assert.match(html, /<option value="worker">Worker<\/option>\s*<option id="lead-option" value="lead">Lead<\/option>/);
  assert.match(html, /Return coordination to @coordinator\? Retiring @lead deletes its isolated checkout\./);
  assert.doesNotMatch(html, /<option[^>]*value="coordinator"/);
});

test("Wake previews use the raw sender for both the lead and its relay", () => {
  const api = renderers();
  const dto = delegated();
  dto.messages = [
    { seq: 1, agent: "lead", text: "@runner Inspect files", mentions: ["runner"] },
    { seq: 2, agent: "coordinator", text: "@lead User approved", mentions: ["lead"] },
  ];
  dto.members_state.members[1].status = dto.members_state.members.at(-1).status = "working";
  dto.head_seq = 2;
  const model = api.toModel(api.projectSnapshot(dto));
  assert.equal(model.members.runner.now, "#1 from @lead: Inspect files");
  assert.equal(model.members.coordinator.now, "#2 from @coordinator: User approved");
  assert.doesNotMatch(api.membersView(model), /@~relay/);
});
