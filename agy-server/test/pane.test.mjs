import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { encode, quantize } from "../../ui/src/gif_encoder.js";

// A browser visible in a worker sandbox can still fail during macOS app
// registration. Even a preflight launch can show the user a crash dialog.
// CHROME_BIN is shared by many tools and is not consent to start a browser.
function paneBrowser(env) {
  if (env.SWARM_PANE_BROWSER !== "1" && env.SWARM_PANE_REQUIRE_FONTS !== "1") return;
  assert.ok(env.CHROME_BIN?.trim(), "Set CHROME_BIN to run the browser fixture");
  return env.CHROME_BIN;
}
const requireFonts = process.env.SWARM_PANE_REQUIRE_FONTS === "1";

test("only explicit pane browser checks can launch a browser", () => {
  const binary = { CHROME_BIN: "/custom path/chrome" };
  assert.equal(paneBrowser({}), undefined);
  assert.equal(paneBrowser(binary), undefined);
  assert.equal(paneBrowser({ ...binary, SWARM_PANE_BROWSER: "0" }), undefined);
  for (const optIn of ["SWARM_PANE_BROWSER", "SWARM_PANE_REQUIRE_FONTS"]) {
    assert.throws(() => paneBrowser({ [optIn]: "1" }), /CHROME_BIN/);
    assert.equal(paneBrowser({ ...binary, [optIn]: "1" }), binary.CHROME_BIN);
  }
});

const resource = readFileSync(new URL("../../ui/dist/board.html", import.meta.url), "utf8");
const models = JSON.parse(readFileSync(new URL("../../models.json", import.meta.url))).models;

test("single-file native shell, typography, local rendering and app contract", () => {
  for (const id of ["loading", "empty", "board", "gif-modal", "toast"])
    assert.ok(resource.includes('id="' + id + '"'), id);
  for (const token of [
    "Google+Sans+Flex:ROND,opsz,slnt,wdth,wght",
    "Google+Sans+Code:ital,wght",
    "--sw-font:",
    "--sw-mono:",
    "--text-2xs: 11px",
    "--text-xs: 12px",
    "--text-sm: 13px",
    "--text-base: 14px",
    "font-variant-ligatures: no-contextual",
    '"ROND" 0, "slnt" 0, "wdth" 92',
    '"ROND" 20, "slnt" 0, "wdth" 100',
    "font-variation-settings: normal",
    "7.75em",
    "prefers-reduced-motion: reduce",
    "app_manage_swarm",
    "app_get_transcript",
    "app_poll_swarm",
    "app_load_media",
  ]) {
    assert.ok(resource.includes(token), token);
  }
  assert.doesNotMatch(
    resource,
    /app_board_post|postBoardMessage|composer-box|steer-bar|graph-export-svg|\/api\/swarm|<script[^>]* src=/,
  );
});

// FontFaceSet.check() alone can succeed for an unknown family. Require the
// matching CSS-connected faces returned by load(), including our Latin glyphs.
async function verifyWebFonts(fonts) {
  const probes = [
    ["Google Sans Flex", '400 14px "Google Sans Flex"', "Swarm Board"],
    ["Google Sans Flex", '600 14px "Google Sans Flex"', "Overview"],
    ["Google Sans Code", '400 12px "Google Sans Code"', "#123 10:30 AM"],
  ];
  const results = await Promise.all(
    probes.map(async ([family, spec, sample]) => {
      try {
        const faces = await fonts.load(spec, sample);
        return (
          faces.length > 0 &&
          faces.every((face) => face.status === "loaded" && face.family.replace(/["']/g, "") === family) &&
          fonts.check(spec, sample)
        );
      } catch {
        return false;
      }
    }),
  );
  return probes.filter((_, i) => !results[i]).map(([, spec]) => spec);
}

test("font verification distinguishes downloaded faces from browser fallback", async () => {
  const sans = { family: '"Google Sans Flex"', status: "loaded" };
  const code = { family: "Google Sans Code", status: "loaded" };
  const load = async (spec) => [spec.includes("Code") ? code : sans];
  assert.deepEqual(await verifyWebFonts({ load, check: () => true }), []);
  assert.equal((await verifyWebFonts({ load: async () => [], check: () => true })).length, 3);
  assert.equal((await verifyWebFonts({ load: async () => [sans], check: () => true })).length, 1);
  assert.equal(
    (
      await verifyWebFonts({
        load: async () => {
          throw Error("offline");
        },
        check: () => true,
      })
    ).length,
    3,
  );
});

test("worker controls leave native member input padding and width alone", () => {
  const css = readFileSync(new URL("../../ui/src/external.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /\.o2-msin\b/);
  assert.match(css, /#manage-workers\s*\{\s*position:\s*absolute/);
  assert.match(resource, /\.o2-msin\s*\{\s*all:\s*unset/);
});

function fixture(models) {
  const worker = {
    name: "dev",
    role: "worker",
    model: "claude-opus-5.5-high",
    model_alias: "opus-high",
    status: "waiting",
    provider: "claude",
    runtime: "claude",
    reasoning_effort: "high",
    can_switch_model: true,
    last_read_seq: 1,
    unread_count: 2,
    posts: 2,
    steps: 4,
    activity: "",
  };
  const stamp = Date.UTC(2026, 2, 3, 12);
  const post = (seq, text, agent = "dev") => ({
    seq,
    text,
    agent,
    ts: stamp + seq * 1000,
    channel: "main",
    mentions: [],
    refs: [],
  });
  const posts = [
    post(2, "**Hello**"),
    post(4, "A long line for the clamp. ".repeat(120)),
    { ...post(7, "@dev see #2", "coordinator"), mentions: ["dev"], channel: "team" },
  ];
  const snapshot = {
    has_swarm: true,
    swarm_dir: "/run",
    swarm_id: "run",
    member: "dev",
    etag: "v1",
    roster_key: "key",
    view_key: "view",
    status: "active",
    not_modified: false,
    is_delta: false,
    head_seq: 7,
    total_messages: 3,
    messages_offset: 0,
    messages: posts,
    builtin_overview: true,
    graph_tab: true,
    raw_tab: true,
    first_unread_seq: 7,
    channels: [{ name: "team", topic: "Testing" }],
    members_state: {
      title: "Fixture",
      members: [
        { ...worker, name: "coordinator", role: "coordinator", status: "working", model: "AGY" },
        worker,
        {
          ...worker,
          name: "qa",
          status: "working",
          can_switch_model: false,
          runtime: "codex",
          model_alias: "astra-high",
          activity: "Verifying",
        },
        { ...worker, name: "old", status: "killed", killed: true, can_switch_model: false },
      ],
    },
    configured_models: Object.entries(models).map(([alias, spec]) => ({ alias, ...spec })),
    default_model: "opus-high",
    plan: {
      goal: { title: "Ship", line: "Verify a release" },
      tasks: { dev: "Build", qa: "Test" },
      threads: [
        { id: "dev", title: "Build", goal: "Package", tasks: ["dev"] },
        { id: "qa", title: "Test", goal: "Verify", tasks: ["qa"] },
      ],
    },
    system_attention: [],
    frames: [
      { seq: 2, path: "/before.png", caption: "Before" },
      { seq: 7, path: "/after.png", caption: "After" },
    ],
  };
  return { snapshot, post, stamp };
}

// Run the actual single-file app in a browser. The host speaks only JSON-RPC.
async function host(models) {
  const calls = [],
    errors = [];
  const frame = document.createElement("iframe");
  frame.width = "380";
  frame.height = "720";
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (predicate, label) => {
    for (let i = 0; i < 180; i++) {
      if (predicate()) return;
      await wait(20);
    }
    throw Error("Timeout " + label);
  };
  const check = (ok, label) => {
    if (!ok) throw Error(label);
  };
  const doc = () => frame.contentDocument;
  const get = (s) => doc().querySelector(s);
  const all = (s) => Array.from(doc().querySelectorAll(s));
  const visible = (s) => !!get(s)?.getClientRects().length;
  const click = (s) => {
    const el = get(s);
    check(el, "Missing " + s);
    el.click();
  };
  const style = (s) => frame.contentWindow.getComputedStyle(get(s));
  const box = (s) => get(s).getBoundingClientRect();
  const key = (s, k) =>
    get(s).dispatchEvent(
      new frame.contentWindow.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }),
    );
  const input = (s, v) => {
    get(s).value = v;
    get(s).dispatchEvent(new frame.contentWindow.Event("input", { bubbles: true }));
  };
  const notify = (method, params) =>
    frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/" + method, params }, "*");
  const { snapshot, post, stamp } = fixture(models);
  let state = snapshot;
  let failure = false;
  const media = document.createElement("canvas").toDataURL("image/png");
  const events = [{ kind: "tool_use", ts: new Date(stamp).toISOString(), title: "Test", text: "first" }];
  const reply = (id, result) => frame.contentWindow.postMessage({ jsonrpc: "2.0", id, result }, "*");
  window.addEventListener("message", (e) => {
    if (e.source !== frame.contentWindow) return;
    const { id, method, params } = e.data;
    if (id === undefined) return;
    if (method === "ui/initialize")
      return reply(id, {
        protocolVersion: params.protocolVersion,
        hostInfo: { name: "Test", version: "1" },
        hostCapabilities: { serverTools: {} },
        hostContext: { theme: "light" },
      });
    if (method !== "tools/call") return reply(id, {});
    calls.push(params);
    const a = params.arguments;
    const send = (data) => reply(id, { structuredContent: data, content: [{ type: "text", text: "ok" }] });
    const reject = (message) => reply(id, { isError: true, content: [{ type: "text", text: message }] });
    switch (params.name) {
      case "app_poll_swarm":
        if (failure) return reject("Offline");
        if (a.mode === "history")
          return send({
            swarm_id: "run",
            roster_key: "key",
            before: 1,
            offset: 0,
            total_messages: 4,
            messages: [post(1, "Historical")],
          });
        if (a.mode === "raw")
          return send({ swarm_id: "run", raw: { members: "{}", board: "one\ntwo\n", view: "{}" } });
        if (a.etag === state.etag)
          return send({
            not_modified: true,
            member: state.member,
            swarm_id: state.swarm_id,
            etag: state.etag,
          });
        return send(state);
      case "app_load_media":
        return send({ ok: true, mime_type: "image/png", data_url: media });
      case "app_manage_swarm":
        if (a.action === "model") return reject("Only waiting workers");
        if (a.action === "doctor")
          return send({
            ok: true,
            engine_version: "test",
            checks: [{ id: "OAuth", ok: true, detail: "ready" }],
          });
        return send({ ok: true });
      case "app_get_transcript":
        return send({
          ok: true,
          member: a.member,
          total: events.length,
          offset: a.since_index,
          events: events.slice(a.since_index),
        });
      default:
        return reject("Unknown tool");
    }
  });
  const source = document.querySelector("textarea").value;
  frame.srcdoc = source.replace(
    "<head>",
    `<head><script>
    window.onerror=(m,f,l,c)=>parent.report([m,l,c]);
    addEventListener("error", e=>{
      if (e.target instanceof HTMLLinkElement && e.target.rel === "stylesheet") window.fontSheetFailed=true;
    }, true);
    console.warn=(...a)=>parent.report(a.map(String));
    addEventListener("unhandledrejection", e=>parent.report([String(e.reason)]));
    <\/script>`,
  );
  window.report = (e) => errors.push(e);
  document.body.replaceChildren(frame);
  try {
    await until(() => visible(".o2-rstage"), "overview");

    check(visible("#board") && !visible("#loading") && !visible("#empty"), "shell");
    check(
      all(".tabs .tab")
        .map((t) => t.dataset.tab)
        .join() === "overview,feed,members,graph,raw",
      "dynamic tabs",
    );
    check(doc().documentElement.dataset.theme === "light", "light host");
    check(frame.contentWindow.matchMedia("(prefers-reduced-motion: reduce)").matches, "reduced motion");
    check(style("body").fontSize === "14px" && style("body").fontFamily.includes("Google Sans Flex"), "font");
    check(style("body").fontVariationSettings.includes('"wdth" 92'), "body axes");
    const stylesheet = get('link[rel="stylesheet"][href^="https://fonts.googleapis.com/"]');
    check(!!stylesheet && !!get('link[rel="preconnect"][href="https://fonts.gstatic.com"]'), "font links");
    // The native print stylesheet changes to all on load. Wait for the link
    // before asking the frame's own FontFaceSet about the requested weights.
    const missingFonts = await Promise.race([
      (async () => {
        // A non-blocking stylesheet can finish after document.readyState is complete.
        if (stylesheet.media !== "all" && !frame.contentWindow.fontSheetFailed) {
          await new Promise((done) => {
            stylesheet.addEventListener("load", done, { once: true });
            stylesheet.addEventListener("error", done, { once: true });
          });
        }
        if (stylesheet.media !== "all" || !stylesheet.sheet) return ["Google Fonts stylesheet"];
        const missing = await verifyWebFonts(doc().fonts);
        await doc().fonts.ready;
        return missing;
      })(),
      wait(15000).then(() => ["Google Fonts timeout"]),
    ]);
    await until(() => visible(".o2-rstage"), "layout after font resolution");
    check(get("#ov-plain").innerText.includes("Ship"), "goal");
    check(box(".o2-lead .o2-tile").width === 72 && box(".o2-crew .o2-tile").width === 44, "team");
    await until(() => get(".o2-rimg").naturalWidth > 0, "registered media");
    check(!calls.some((c) => c.name === "app_manage_swarm"), "doctor must be on demand");
    // Main column and flat-top hexagon across both sides of the mobile breakpoint.
    for (const [width, inner] of [
      [380, 352],
      [420, 392],
      [421, 389],
      [760, 728],
      [1000, 760],
    ]) {
      frame.width = String(width);
      await until(() => frame.contentWindow.innerWidth === width, "iframe size");
      const calculated = box(".main").width - 2 * parseFloat(style(".main").paddingLeft);
      check(calculated === inner, "gutter " + width + " got " + calculated);
      const stage = box(".o2-rstage");
      check(
        Math.abs(stage.width - stage.height * 1.6) < 0.1 && style(".o2-rimg").objectFit === "cover",
        "reel",
      );
      click("#tabbtn-graph");
      const path = get(".hv-cell[data-c='-1']");
      const W = get(".hv").clientWidth;
      const fit = (W - 8) / 5;
      const radius = Math.max(12, Math.min(108, fit - (fit < 44 ? 3 : 7) / 2));
      check(Math.abs(path.getBBox().width / 2 - radius) < 0.11, "hex radius " + width);
      click("#tabbtn-overview");
    }
    frame.width = "380";
    await until(() => frame.contentWindow.innerWidth === 380, "narrow");
    click(".o2-progh");
    check(get(".o2-progh").getAttribute("aria-expanded") === "true", "expand progress");
    input(".o2-rscrub", "0");
    check(get(".o2-rcap").textContent === "Before", "caption");
    click(".o2-rcmp");
    check(get(".o2-rswipe").value === "50", "initial compare");
    input(".o2-rswipe", "30");
    check(get(".o2-rimg").style.clipPath.includes("70%"), "clip");
    get(".o2-rexp").focus();
    click(".o2-rexp");
    check(visible(".o2-tv") && all(".o2-tvth").length === 2, "timeline");
    check(box(".o2-tvth").width === 96 && box(".o2-tvth").height === 60, "thumbnail geometry");
    click(".o2-tvimg");
    check(get(".o2-tvscroll.zoom"), "timeline zoom");
    key(".o2-tv", "ArrowRight");
    check(get(".o2-tvcap").textContent === "After", "timeline navigation");
    key(".o2-tv", "Escape");
    check(!get(".o2-tv") && doc().activeElement === get(".o2-rexp"), "timeline focus return");
    key("#tabbtn-overview", "ArrowRight");
    check(visible("#tab-feed") && get("#tabbtn-feed").tabIndex === 0, "roving focus");
    check(all("article.msg").length === 3 && all(".msg-head .msg-author").length === 3, "separate rows");
    check(box(".msg-av.bee").width === 32 && box(".msg-av.bee").height === 28, "landed bee");
    check(
      get(".msg-body strong").textContent === "Hello" && get("time.ts").textContent.startsWith("#2 · "),
      "markup and time",
    );
    check(
      visible("#channel-tabs") && box(".search").height === 32 && box("#f-toggle").height === 28,
      "filters",
    );
    check(visible('[data-seq="4"] .msg-more') && get('[data-seq="4"] .clamped'), "measured clamp");
    click('[data-seq="4"] .msg-more');
    check(get('[data-seq="4"] .open'), "expanded");
    click('[data-seq-ref="2"]');
    check(get('[data-seq="2"]'), "citation jump");
    check(!get(".composer-box,.steer-bar,[data-wake]"), "read-only");
    click("#tabbtn-members");
    check(visible(".o2-msin") && !get("#worker-drawer").open, "native resting state");
    const search = box(".o2-msearch");
    const field = box(".o2-msin");
    check(frame.contentWindow.innerWidth === 380 && search.height === 32, "narrow member search");
    // Native search has a 1px border and 10px padding on each side, an 8px gap and the shared icon width.
    check(
      style(".o2-msin").paddingRight === "0px" &&
        field.width === search.width - 30 - box(".o2-msearch svg").width,
      "full input width",
    );
    input(".o2-msin", "a long search query ".repeat(8));
    const filled = box(".o2-msin");
    check(
      filled.width === field.width && filled.x === field.x && style(".o2-msin").paddingRight === "0px",
      "typing preserves the native input geometry",
    );
    check(box("#manage-workers").right <= filled.left, "worker action clear of query text");
    input(".o2-msin", "");
    check(box(".o2-mav.bee").width === 50 && box(".o2-mav.bee").height === 44, "member tile");
    check(all(".o2-mav.bee .beewrap canvas").length >= 2, "dual canvas");
    check(style(".o2-mav.bee canvas:nth-child(2)").animationName === "none", "reduced flap");
    click("#manage-workers");
    check(get("#worker-drawer").open && get("#add-model").options.length === 12, "model presets");
    click("#worker-doctor");
    await until(() => get("#doctor-results").innerText.includes("OAuth"), "OAuth readiness");
    check(calls.find((c) => c.arguments.action === "doctor")?.arguments.probe === false, "no probes");
    click("#worker-close");
    click('#members [data-open-member="dev"]');
    await until(() => get("#worker-log details"), "transcript");
    const entry = get("#worker-log details");
    entry.open = true;
    events.push({ ...events[0], text: "second" });
    await until(() => all("#worker-log details").length === 2, "live append");
    check(get("#worker-log details") === entry && entry.open, "open state preserved");
    get("#switch-model").value = "astra-medium";
    get("#switch-effort").value = "max";
    click("#worker-switch");
    await until(() => get("#worker-status").textContent.includes("waiting"), "model rejection");
    check(get("#switch-model").value === "opus-high" && get("#switch-effort").value === "high", "rollback");
    click("#worker-fork");
    get("#add-name").value = "copy";
    get("#add-brief").value = "Test";
    get("#add-workspace").value = "branch";
    get("#add-n").value = "2";
    get("#add-tasks").value = "one\ntwo";
    click("#worker-form button");
    await until(() => calls.some((c) => c.arguments.action === "add"), "add");
    const add = calls.find((c) => c.arguments.action === "add").arguments;
    check(
      add.n === 2 && add.fork === "dev" && add.workspace_mode === "branch" && add.tasks.length === 2,
      "fork contract",
    );
    await until(() => !get("#worker-kill").matches(":disabled"), "add completed");
    click("#worker-kill");
    check(visible("#kill-yes") && !calls.some((c) => c.arguments.action === "kill"), "kill confirmation");
    click("#kill-cancel");
    click("#worker-filter");
    check(get("#f-agent").value === "dev" && visible("#tab-feed"), "Filter on Board");
    click("#tabbtn-members");
    click('#members [data-open-member="qa"]');
    check(!visible("#worker-switch") && get("#worker-meta").innerText.includes("Codex CLI"), "busy worker");
    click("#worker-close");
    click("#tabbtn-graph");
    click("[data-hvz=in]");
    check(visible(".hv-view") && get(".hv-view").scrollWidth > get(".hv-view").clientWidth, "zoom");
    click("[data-hvz=fit]");
    get(".hv-cell[data-c='0']").dispatchEvent(new frame.contentWindow.MouseEvent("click", { bubbles: true }));
    check(visible(".hv-card"), "thread detail");
    click("#replay-start");
    check(get("#replay-slider").value === "0", "zero index");
    click("#replay-fwd");
    check(get("#replay-label").textContent.includes("#2"), "index differs from seq");
    click("#gview-mentions");
    check(!get("#graph path.edge"), "replay snapshot");
    get("#replay-speed").value = "8";
    click("#replay-play");
    await until(() => get("#replay-slider").value === "3", "replay reaches N");
    check(
      get("#replay-label").textContent.includes("#7") &&
        get("#replay-live").getAttribute("aria-pressed") === "false",
      "stopped",
    );
    click("#replay-live");
    check(
      get("#replay-live").getAttribute("aria-pressed") === "true" && get("#graph path.edge"),
      "live mentions",
    );
    let gif;
    const create = frame.contentWindow.URL.createObjectURL.bind(frame.contentWindow.URL);
    frame.contentWindow.URL.createObjectURL = (b) => {
      gif = b;
      return create(b);
    };
    click("#graph-export-gif");
    await until(() => visible("#gif-modal") && get("#gif-modal-img").naturalWidth > 0, "decoded GIF");
    check((await gif.slice(0, 6).text()) === "GIF89a", "GIF89a");
    click("#gif-modal-close");
    key("#tabbtn-graph", "End");
    await until(() => get("#raw").textContent === "{}", "Raw");
    click('[data-raw="board"]');
    check(get("#raw-meta").textContent.includes("2 lines") && !visible("#raw-btn-view"), "raw metadata");
    notify("host-context-changed", { theme: "dark" });
    await until(() => doc().documentElement.dataset.theme === "dark", "dark host");
    state = {
      ...snapshot,
      etag: "v2",
      is_delta: true,
      head_seq: 9,
      total_messages: 4,
      messages: [post(9, "Delta")],
    };
    click("#tabbtn-feed");
    input("#f-agent", "");
    await until(() => get('[data-seq="9"]'), "delta append");
    check(
      !!get('[data-seq="2"]') &&
        calls.some((c) => c.arguments.known === 3 && c.arguments.roster_key === "key"),
      "prefix",
    );
    function open(data) {
      state = data;
      notify("tool-result", { structuredContent: data, content: [] });
    }
    open({ ...snapshot, etag: "tail", messages_offset: 1, total_messages: 4, initial_tab: "feed" });
    await until(() => visible("[data-load-earlier]"), "paging");
    click("[data-load-earlier]");
    await until(() => get('[data-seq="1"]'), "history prepend");
    open({ ...snapshot, etag: "graph", initial_tab: "graph", initial_replay: 0 });
    await until(() => visible("#tab-graph") && get("#replay-slider").value === "0", "initial replay");
    open({
      ...snapshot,
      etag: "starting",
      messages: [],
      head_seq: 0,
      total_messages: 0,
      frames: [],
      graph_tab: false,
      raw_tab: false,
    });
    await until(() => visible(".o2-onb-h"), "onboarding");
    check(!visible("#tabbtn-raw") && !visible("#tabbtn-graph"), "conditional tabs");
    open({
      ...snapshot,
      etag: "empty",
      has_swarm: false,
      swarm_id: null,
      swarm_dir: null,
      member: null,
      members_state: null,
    });
    await until(() => visible("#empty"), "empty state");
    click("#empty-doctor");
    await until(() => get("#doctor-results").innerText.includes("OAuth"), "empty readiness");
    click("#worker-close");
    failure = true;
    notify("tool-input", { arguments: { workspace_dir: "/other" } });
    await until(
      () => visible("#loading") && get(".loading-caption").textContent.includes("Reconnecting"),
      "disconnect",
    );
    check(!visible("#empty") && !visible("#board"), "disconnected state");

    document.body.textContent =
      "PANE_PASS " + (missingFonts.length ? "fallback " + missingFonts.join(", ") : "fonts loaded");
  } catch (e) {
    document.body.textContent =
      "PANE_FAIL " +
      e.stack +
      " " +
      JSON.stringify(errors.slice(0, 3)) +
      " " +
      JSON.stringify(calls.slice(-3)) +
      " " +
      doc()?.body.innerText.slice(0, 400);
  }
}

// Chrome's private DevTools pipe uses NUL-delimited JSON on child fds 3 and 4.
// A read can split a UTF-8 character or contain several messages, including events.
async function* devToolsReplies(stream) {
  let buffer = "";
  for await (const chunk of stream.setEncoding("utf8")) {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\0")) >= 0) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.id !== undefined) yield message;
    }
  }
}

// Drive one foreground page in real time. Virtual time can exhaust every font
// timeout while the HTTPS request is still in flight and stall Chrome teardown.
async function runPaneBrowser(binary, args, env, url) {
  const child = spawn(binary, args, { env, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  const closed = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
  const [, , stderr, input, output] = child.stdio;
  let diagnostics = "";
  const log = (chunk) => (diagnostics = (diagnostics + chunk).slice(-2000));
  stderr.setEncoding("utf8").on("data", log);
  child.on("error", log);
  input.on("error", log);
  output.on("error", log);
  const replies = devToolsReplies(output);
  let id = 0;
  const send = (method, params, sessionId) => {
    input.write(JSON.stringify({ id: ++id, method, params, sessionId }) + "\0");
  };
  // Only one command is outstanding at a time.
  const call = async (method, params, sessionId) => {
    send(method, params, sessionId);
    const { value: reply } = await replies.next();
    assert.equal(reply?.id, id, "Missing DevTools reply to " + method);
    if (reply.error) throw Error(method + " failed: " + reply.error.message);
    return reply.result;
  };
  let timeout;
  const watchdog = (phase, ms) =>
    setTimeout(() => {
      timeout = phase;
      child.kill("SIGKILL");
    }, ms);
  const timer = watchdog("waiting for PANE_PASS or PANE_FAIL", 60000);
  try {
    const { targetId } = await call("Target.createTarget", { url });
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    await call("Target.activateTarget", { targetId });
    // At startup the host's script and hidden textarea also contain the
    // marker strings. Only read a result after the host replaces its body.
    const expression = 'document.body?.firstChild?.nodeType === 3 ? document.body.textContent : ""';
    for (;;) {
      try {
        const { result, exceptionDetails } = await call(
          "Runtime.evaluate",
          { expression, returnByValue: true },
          sessionId,
        );
        if (exceptionDetails) throw Error(exceptionDetails.text);
        if (/^PANE_(PASS|FAIL) /.test(result.value)) return result.value;
      } catch (error) {
        // Target creation can return before the initial about:blank navigates.
        if (!/Execution context was destroyed|Cannot find context/.test(error.message)) throw error;
      }
      await delay(75);
    }
  } finally {
    clearTimeout(timer);
    // Chrome may exit before acknowledging Browser.close. Its actual exit
    // status must still be clean, even when the page reported success.
    if (input.writable) send("Browser.close");
    const shutdown = watchdog("closing Chrome", 10000);
    // Drain the optional acknowledgement and any final detach events. Unread
    // bytes in the pipe can otherwise hold the child 'close' event open.
    try {
      for await (const reply of replies) {
        if (reply.error) log(reply.error.message);
      }
    } catch (error) {
      log(error);
    }
    const { code, signal } = await closed;
    clearTimeout(shutdown);
    if (timeout || code !== 0)
      throw Error(
        (timeout ? "Timed out " + timeout : "Chrome exited with " + (signal || code)) + "\n" + diagnostics,
      );
  }
}

// Exercise the same pipes and shutdown path even on sandboxed builders. The
// stand-in deliberately sends an event, a split reply and a pending first poll.
test("DevTools pipe waits for the pane and requires a clean browser exit", async () => {
  const standIn = `
    const { readSync, writeSync } = require("node:fs");
    const assert = require("node:assert/strict");
    const next = () => {
      const data = Buffer.alloc(4096);
      let length = 0;
      while (!length || data[length - 1] !== 0) {
        const n = readSync(3, data, length, data.length - length);
        assert.ok(n);
        length += n;
      }
      return JSON.parse(data.toString("utf8", 0, length - 1));
    };
    const reply = (method, result) => {
      const request = next();
      assert.equal(request.method, method);
      if (method === "Runtime.evaluate") assert.equal(request.sessionId, "pane");
      const json = JSON.stringify({ id: request.id, result });
      writeSync(4, '{"method":"Target.event"}\\0' + json.slice(0, 5));
      writeSync(4, json.slice(5) + "\\0");
    };
    reply("Target.createTarget", { targetId: "tab" });
    reply("Target.attachToTarget", { sessionId: "pane" });
    reply("Target.activateTarget", {});
    reply("Runtime.evaluate", { result: { value: "" } });
    reply("Runtime.evaluate", { result: { value: process.argv[1] } });
    if (process.argv[2] === "0") reply("Browser.close", {});
    else assert.equal(next().method, "Browser.close");
    process.exitCode = Number(process.argv[2]);
  `;
  const run = (marker, code) =>
    runPaneBrowser(
      process.execPath,
      ["--input-type=commonjs", "-e", standIn, marker, String(code)],
      process.env,
      "about:blank",
    );
  assert.equal(await run("PANE_PASS fonts loaded", 0), "PANE_PASS fonts loaded");
  assert.equal(await run("PANE_FAIL fixture", 0), "PANE_FAIL fixture");
  await assert.rejects(run("PANE_PASS fonts loaded", 2), /Chrome exited with 2/);
});

test(
  "MCP host and native interactions in headless Chromium",
  async (t) => {
    const chrome = paneBrowser(process.env);
    if (!chrome) return t.skip("Opt in with SWARM_PANE_BROWSER=1 and CHROME_BIN");
    const dir = mkdtempSync(join(fileURLToPath(new URL("../../ui/node_modules/", import.meta.url)), "pane-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const page = join(dir, "host.html");
    writeFileSync(
      page,
      `<!doctype html><body><textarea hidden>${resource.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</textarea>
  <script>${fixture}\n${verifyWebFonts}\n(${host})(${JSON.stringify(models)})</script></body>`,
    );
    const env = { ...process.env, HOME: dir, TMPDIR: dir + "/", XDG_CACHE_HOME: dir, XDG_CONFIG_HOME: dir };
    const flags = [
      "--headless",
      "--disable-gpu",
      "--disable-background-networking",
      "--no-default-browser-check",
      "--no-first-run",
      "--disable-crash-reporter",
      "--hide-scrollbars",
      "--user-data-dir=" + join(dir, "profile"),
      "--disk-cache-dir=" + join(dir, "cache"),
      "--force-prefers-reduced-motion",
    ];
    const output = await runPaneBrowser(
      chrome,
      [...flags, "--remote-debugging-pipe", "about:blank"],
      env,
      pathToFileURL(page).href,
    );
    const result = output.match(/^PANE_PASS (.+)$/);
    assert.ok(result, output.slice(-1400));
    t.diagnostic("FontFaceSet result: " + result[1]);
    if (requireFonts) assert.equal(result[1], "fonts loaded", "Google Sans webfonts must load");
  },
);
// Exercise the renderer even on builders that do not provide a browser.
// Use the UI build's esbuild without writing a second copy of the pane to disk.
function renderModules() {
  const pkg = new URL("../../ui/package.json", import.meta.url);
  const { buildSync } = createRequire(pkg)("esbuild");
  const result = buildSync({
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    globalName: "api",
    stdin: {
      resolveDir: fileURLToPath(new URL("./src/", pkg)),
      contents: [
        "pane",
        "swarm_model",
        "render_board",
        "render_graph",
        "render_hive",
        "replay",
        "gif",
        "overview",
        "reel",
        "render_members",
        "narrator",
      ]
        .map((m) => 'export * from "./' + m + '";')
        .join("\n"),
    },
  });
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id))
      elements.set(id, {
        id,
        innerHTML: "",
        textContent: "",
        value: "",
        hidden: false,
        open: false,
        disabled: false,
        scrollTop: 0,
        scrollHeight: 0,
        clientHeight: 0,
        listeners: {},
        addEventListener(type, handler) {
          this.listeners[type] = handler;
        },
        focus() {},
        setAttribute() {},
        querySelectorAll() {
          return [];
        },
        reset() {},
        replaceChildren() {
          this.children = [];
          this.innerHTML = "";
        },
        append(...items) {
          (this.children ??= []).push(...items);
        },
        getContext() {
          return { fillRect() {}, clearRect() {}, drawImage() {} };
        },
        toDataURL() {
          return "data:image/png;base64,";
        },
        showModal() {
          this.open = true;
        },
        close() {
          this.open = false;
        },
      });
    return elements.get(id);
  };
  const document = { getElementById: el, querySelector: () => null, createElement: (tag) => el(Symbol(tag)) };
  const warnings = [];
  const timers = new Map();
  let next = 1;
  const win = { addEventListener() {}, scrollTo() {}, scrollY: 0, innerWidth: 380, innerHeight: 720 };
  const observe = class {
    disconnect() {}
    observe() {}
  };
  const context = {
    AbortController,
    TextEncoder,
    window: win,
    document,
    ResizeObserver: observe,
    MutationObserver: observe,
    history: {},
    getComputedStyle: () => ({ color: "rgb(250, 250, 250)" }),
    setTimeout(fn, ms) {
      timers.set(next, { fn, ms });
      return next++;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    requestAnimationFrame() {},
    setInterval() {},
    console: {
      warn(...a) {
        warnings.push(a.join(" "));
      },
    },
  };
  const attributes = new Map();
  const dom = (id) => {
    const node = el(id);
    if (node.classList) return node;
    const names = new Set();
    Object.assign(node, {
      dataset: {},
      style: { setProperty() {} },
      children: [],
      isConnected: true,
      classList: {
        add: (n) => names.add(n),
        remove: (n) => names.delete(n),
        contains: (n) => names.has(n),
        toggle(n, force) {
          if (force) names.add(n);
          else names.delete(n);
        },
      },
      getAttribute: (n) => attributes.get(id + n),
      setAttribute: (n, v) => attributes.set(id + n, String(v)),
      querySelector: (s) => (s.startsWith(".msg") ? null : dom(s)),
      closest() {
        return null;
      },
      appendChild(n) {
        this.children.push(n);
        return n;
      },
      remove() {},
      removeAttribute() {},
      insertAdjacentHTML(where, html) {
        this.innerHTML += html;
      },
    });
    return node;
  };
  Object.assign(document, {
    body: dom("body"),
    documentElement: dom("html"),
    querySelector: dom,
    getElementById: dom,
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: (t) => dom(t + "-" + next++),
  });
  runInNewContext(result.outputFiles[0].text, context);
  return { ...context.api, el, dom, warnings, timers, win, context };
}

test("projection, native templates, attention, member groups, timeline allowlist and historical states", () => {
  const api = renderModules(),
    { snapshot, post } = fixture(models);
  const s = api.projectSnapshot({
    ...snapshot,
    system_attention: [{ member: "qa", kind: "quota", text: "Quota" }],
  });
  const sc = api.toModel(s);
  assert.equal(sc.goal.title, "Ship");
  assert.equal(sc.attention[0].from, "qa");
  assert.equal(sc.attention[0].kind, "quota");
  assert.equal(sc.threads.length, 2);
  assert.equal(api.hiveStates(sc, 0).st.dev.st, "unborn");
  assert.equal(api.hiveStates(sc, null).st.qa.st, "wait");
  const overview = api.overviewView(sc);
  assert.match(overview, /o2-prog[\s\S]*o2-rstage[\s\S]*o2-threads[\s\S]*o2-team/);
  assert.match(overview, /o2-rswipe[^>]+value="50"/);
  assert.match(overview, /o2-rimg" alt="After"/);
  assert.doesNotMatch(overview, /src="\/after/);
  const members = api.membersView(sc);
  assert.match(members, /Search members/);
  assert.match(members, /Retired/);
  assert.match(members, /data-open-member="dev"/);
  assert.match(members, /manage-workers/);
  const started = api.toModel({ ...s, systemAttention: [], head: 0, messages: [] });
  assert.match(api.overviewView(started), /Your swarm is starting/);
  const legacy = api.projectSnapshot({
    ...snapshot,
    plan: null,
    overview: { goal: "Legacy", groups: [{ id: "g", title: "Queued", owners: ["dev"], status: "running" }] },
  });
  assert.equal(api.toModel(legacy).goal.title, "Legacy");
  assert.equal(api.framesOf(s, { reel: { frames: [...s.frames, { path: "/unknown" }] } }).length, 2);
  assert.equal(api.framesOf(s, { reel: { frames: [{ path: "/unknown" }, s.frames[0]] } }), null);
  const gap = api.projectHistory({ swarm_id: "other", messages: [post(1, "old")] }, "run");
  assert.equal(gap.stale, true);
  assert.equal(api.projectSnapshot({ ...snapshot, not_modified: true }).unchanged, true);
  assert.equal(api.projectSnapshot({ ...snapshot, is_delta: true }).pinnedMessages, undefined);
  assert.equal(
    api.markdown(
      "**Title** <em>",
      (s) => s,
      (s) => s,
    ),
    "<p><strong>Title</strong> &lt;em&gt;</p>",
  );
});

test("width thresholds, flat-top radii, graph wrapping and even/real replay", () => {
  const api = renderModules();
  for (const [width, inner] of [
    [380, 352],
    [420, 392],
    [421, 389],
    [760, 728],
    [1000, 760],
  ]) {
    assert.equal(width - 2 * Math.max(width <= 420 ? 14 : 16, (width - 760) / 2), inner);
    const fit = api.fitHive(inner, api.hiveSlots(2), Math.sqrt(3) / 2, 1);
    assert.equal(fit.R, Math.min(108, (inner - 8) / 5 - 3.5));
    assert.equal(fit.mode, fit.R >= 76 ? "full" : "mid");
    const zoom = api.fitHive(inner, api.hiveSlots(2), Math.sqrt(3) / 2, 1.6);
    assert.equal(zoom.R, Math.min(108, fit.R * 1.6));
    const tiny = api.fitHive(inner, api.hiveSlots(200), Math.sqrt(3) / 2, 1);
    assert.equal(tiny.mode, "tiny");
  }
  for (const n of [2, 16, 17, 60]) {
    const graph = api.layout(
      Array.from({ length: n }, (_, i) => ({ id: String(i), row: i === 0 ? 0 : 1 })),
      352,
    );
    assert.equal(graph.pos.size, n);
    assert.equal(graph.pos.get("0").h, 28);
    assert.match(api.edgeGeom(graph.pos.get("0"), graph.pos.get("1")).d, / Q/);
  }
  const timed = [{ ts: 1000 }, { ts: 61000 }];
  api.el("replay-speed").value = "2";
  api.el("replay-timing").value = "even";
  assert.equal(api.replayDelay(timed, 1), 700);
  api.el("replay-timing").value = "real";
  assert.equal(api.replayDelay(timed, 1), 500);
  assert.equal(api.createReplay().idx, null);
});

test("legacy active runs retain transcript and readiness while blocking all worker edits", async () => {
  const { el, WorkerPanel, projectSnapshot } = renderModules();
  const { snapshot } = fixture(models);
  const legacy = { ...snapshot, read_only: true };
  const calls = [];
  const panel = new WorkerPanel(
    async (args) => {
      calls.push(args);
      return {
        ok: true,
        engine_version: "fixture",
        checks: [{ id: "OAuth", ok: true, detail: "available" }],
      };
    },
    async (args) => ({
      ok: true,
      member: args.member,
      total: 1,
      offset: 0,
      events: [{ kind: "text", ts: new Date().toISOString(), text: "legacy transcript" }],
    }),
  );
  panel.update(snapshot);
  panel.open("dev");
  assert.equal(el("worker-stop").hidden, false);
  el("worker-kill").onclick();
  assert.equal(el("kill-confirm").hidden, false);
  panel.update(projectSnapshot(legacy).dto);
  await new Promise((resolve) => setImmediate(resolve));
  for (const key of ["worker-stop", "worker-fork", "worker-add", "worker-change", "kill-confirm"])
    assert.equal(el(key).hidden, true, key);
  assert.equal(el("worker-log").children.length, 1);
  assert.equal(el("worker-filter").hidden, false);
  el("worker-form").onsubmit({ preventDefault() {} });
  el("worker-switch").onclick();
  el("worker-fork").onclick();
  el("worker-kill").onclick();
  el("kill-yes").onclick();
  assert.equal(calls.length, 0);
  panel.open();
  assert.equal(el("worker-add").hidden, true);
  assert.equal(el("worker-add").open, false);
  el("worker-doctor").onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, "doctor");
  assert.equal(calls[0].probe, false);
  panel.update(snapshot);
  assert.equal(el("worker-add").hidden, false);
  await panel.tick(projectSnapshot({ ...legacy, not_modified: true }).meta);
  assert.equal(el("worker-add").hidden, true);
  await panel.tick({ ...snapshot, swarm_id: "other", read_only: false });
  assert.equal(el("worker-add").hidden, true);
});

test("external workers preserve transcript nodes, roll model changes back, and gate doctor and kill", async () => {
  const { el, WorkerPanel } = renderModules();
  const { snapshot } = fixture(models);
  const calls = [],
    cursors = [];
  const tick = () => new Promise((r) => setImmediate(r));
  const panel = new WorkerPanel(
    async (args) => {
      calls.push(args);
      if (args.action === "model") throw Error("Worker moved");
      if (args.action === "doctor")
        return { ok: true, engine_version: "test", checks: [{ id: "login", ok: true, detail: "OAuth" }] };
      return { ok: true };
    },
    async (args) => {
      cursors.push(args.since_index);
      return {
        ok: true,
        member: args.member,
        total: args.since_index + 1,
        offset: args.since_index,
        events: [{ kind: "thinking", text: "step", ts: new Date().toISOString() }],
      };
    },
  );
  panel.update(snapshot);
  assert.equal(calls.length, 0);
  panel.open("dev");
  await tick();
  const first = el("worker-log").children[0];
  first.open = true;
  await panel.tick();
  assert.deepEqual(cursors, [0, 1]);
  assert.equal(el("worker-log").children[0], first);
  assert.ok(first.open);
  el("switch-model").value = "astra-high";
  el("switch-effort").value = "max";
  el("worker-switch").onclick();
  await tick();
  assert.equal(calls[0].effort, "max");
  assert.match(el("switch-model").innerHTML, /value="opus-high" selected/);
  assert.match(el("switch-effort").innerHTML, /value="high" selected/);
  el("worker-doctor").onclick();
  await tick();
  assert.equal(calls[1].probe, false);
  assert.match(el("doctor-results").innerHTML, /OAuth/);
  el("worker-kill").onclick();
  assert.equal(calls.length, 2);
  el("kill-yes").onclick();
  await tick();
  assert.equal(calls[2].action, "kill");
  panel.open("qa");
  assert.equal(el("worker-change").hidden, true);
  el("worker-switch").onclick();
  assert.equal(calls.length, 3);
  el("worker-fork").onclick();
  for (const [id, v] of Object.entries({
    name: "copy",
    brief: "Inspect",
    model: "astra-high",
    n: "2",
    tasks: "A\nB",
    workspace: "branch",
  }))
    el("add-" + id).value = v;
  el("worker-form").onsubmit({ preventDefault() {} });
  await tick();
  assert.equal(calls[3].fork, "qa");
  assert.equal(calls[3].tasks.join(), "A,B");
  assert.equal(calls[3].workspace_mode, "branch");
});

// Independently decode the encoder's non-interlaced GIFs with a global palette.
function decodeGif(bytes) {
  assert.equal(bytes.toString("ascii", 0, 6), "GIF89a");
  const screenWidth = bytes.readUInt16LE(6);
  const screenHeight = bytes.readUInt16LE(8);
  const screen = Buffer.alloc(screenWidth * screenHeight * 3);
  const palette = bytes.subarray(13, 13 + 3 * (2 << (bytes[10] & 7)));
  let pos = 13 + palette.length;
  const readSubBlocks = () => {
    const blocks = [];
    while (bytes[pos]) {
      const len = bytes[pos++];
      blocks.push(bytes.subarray(pos, pos + len));
      pos += len;
    }
    assert.equal(bytes[pos++], 0);
    return Buffer.concat(blocks);
  };
  const frames = [];
  let repeat = -1;
  let control;
  while (pos < bytes.length && bytes[pos] !== 0x3b) {
    if (bytes[pos] === 0x21) {
      const label = bytes[pos + 1];
      pos += 2;
      const data = readSubBlocks();
      if (label === 0xff) {
        assert.equal(data.toString("ascii", 0, 11), "NETSCAPE2.0");
        assert.equal(data[11], 1);
        repeat = data.readUInt16LE(12);
      } else {
        assert.equal(label, 0xf9);
        assert.equal(data.length, 4);
        assert.equal(data[0] >> 2, 1); // Keep canvas after display.
        control = data;
      }
      continue;
    }
    assert.ok(control);
    const transparentIndex = control[0] & 1 ? control[3] : -1;
    assert.equal(bytes[pos++], 0x2c);
    const left = bytes.readUInt16LE(pos),
      top = bytes.readUInt16LE(pos + 2);
    const width = bytes.readUInt16LE(pos + 4),
      height = bytes.readUInt16LE(pos + 6);
    assert.ok(left + width <= screenWidth && top + height <= screenHeight);
    assert.equal(bytes[pos + 8], 0);
    pos += 9;
    const min = bytes[pos++],
      clear = 1 << min,
      stop = clear + 1;
    const packed = readSubBlocks();
    let bit = 0,
      size = min + 1,
      dict = [],
      prev = null;
    const pixels = [];
    let ended = false;
    while (bit + size <= packed.length * 8) {
      let code = 0;
      for (let n = 0; n < size; n++, bit++) code |= ((packed[bit >> 3] >> (bit & 7)) & 1) << n;
      if (code === stop) {
        ended = true;
        break;
      }
      if (code === clear) {
        size = min + 1;
        prev = null;
        dict = Array.from({ length: clear + 2 }, (_, i) => [i]);
        continue;
      }
      assert.ok(dict[code] || (prev && code === dict.length), "invalid LZW code");
      const entry = dict[code] || [...prev, prev[0]];
      pixels.push(...entry);
      if (prev && dict.length < 4096) {
        dict.push([...prev, entry[0]]);
        if (dict.length === 1 << size && size < 12) size++;
      }
      prev = entry;
    }
    assert.ok(ended, "missing LZW end code");
    assert.equal(pixels.length, width * height);
    for (const [i, color] of pixels.entries()) {
      if (color === transparentIndex) continue;
      palette.copy(
        screen,
        3 * ((top + Math.floor(i / width)) * screenWidth + left + (i % width)),
        3 * color,
        3 * color + 3,
      );
    }
    frames.push({
      rect: [left, top, width, height],
      delayCs: control.readUInt16LE(1),
      transparentIndex,
      pixels,
      screen: Buffer.from(screen),
    });
    control = undefined;
  }
  assert.equal(bytes[pos++], 0x3b);
  assert.equal(pos, bytes.length);
  return { frames, repeat };
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("pure GIF89a encoder emits a looping two-frame animation with a delta rectangle", () => {
  const { createEncoder } = renderModules();
  const a = new Uint8ClampedArray(4 * 8 * 8).fill(255),
    b = a.slice();
  b[0] = 0;
  const enc = createEncoder({ width: 8, height: 8, sampleFrames: [a, b], repeat: 0, useDelta: true });
  enc.addFrame(a, 250);
  enc.addFrame(b, 500);
  const bytes = Buffer.from(enc.finish());
  assert.equal(sha256(bytes), "30091bc5a2da929d7616214f6662b02192f2d51346444827c11b957b191231bf");
  const { frames, repeat } = decodeGif(bytes);
  assert.equal(repeat, 0);
  assert.deepEqual(frames.map((f) => f.rect), [[0, 0, 8, 8], [0, 0, 1, 1]]);
  assert.deepEqual(frames.map((f) => f.delayCs), [25, 50]);
  for (const [i, expected] of [a, b].entries()) {
    assert.deepEqual(frames[i].screen, Buffer.from(expected.filter((_, j) => j % 4 !== 3)));
  }
});

test("GIF89a median cut matches native bytes, RGB555 mapping and transparent deltas", () => {
  const width = 256, height = 128;
  const a = new Uint8ClampedArray(width * height * 4);
  // The odd multiplier permutes all 32,768 RGB555 bins.
  const expand = (v) => ((v & 31) << 3) | ((v & 31) >> 2);
  for (let p = 0; p < width * height; p++) {
    const q = (p * 4051) & 0x7fff;
    a.set([expand(q >> 10), expand(q >> 5), expand(q), 255], 4 * p);
  }
  const b = a.slice();
  b.set([255, 255, 255, 255], 4 * (17 * width + 13));
  b.set([0, 0, 0, 255], 4 * (21 * width + 19));
  const c = b.slice();
  c[0] ^= 7; // Same RGB555 bin, so this should be a transparent 1x1 frame.
  const frames = [a, b, c].map((rgba, i) => ({ rgba, delayMs: [15, 85, 120][i] }));
  const bytes = Buffer.from(encode({ width, height, frames, repeat: 3 }));
  // Golden bytes and RGB values from the native GIF89a encoder.
  assert.equal(sha256(bytes), "9eb3eccb04a2f92c49f801ba0bfb0421a3861f950551416ca9acdf2c763385ad");
  const gif = decodeGif(bytes);
  assert.equal(gif.repeat, 3);
  assert.deepEqual(gif.frames.map((f) => f.delayCs), [2, 9, 12]);
  assert.deepEqual(gif.frames.map((f) => f.transparentIndex), [-1, 255, 255]);
  const [first, delta, same] = gif.frames;
  assert.deepEqual(first.rect, [0, 0, width, height]);
  assert.equal(new Set(first.pixels).size, 255);
  assert.equal(sha256(first.screen), "8579661ebf65d67b28c21c89a7da47409022e9689b9b997a2546e38cf99cd955");

  // Flipping all three low bits in each channel must preserve every LUT index.
  const aliases = a.map((v, i) => (i % 4 === 3 ? v : v ^ 7));
  const mapped = new Uint8Array(width * height);
  quantize([a, b, c]).mapFrame(aliases, mapped);
  assert.deepEqual(Array.from(mapped), first.pixels);

  assert.deepEqual(delta.rect, [13, 17, 7, 5]);
  assert.deepEqual(delta.pixels, [127, ...Array(33).fill(255), 0]);
  const expected = Buffer.from(first.screen);
  expected.set([243, 227, 227], 3 * (17 * width + 13));
  expected.set([12, 12, 28], 3 * (21 * width + 19));
  assert.deepEqual(delta.screen, expected);
  assert.deepEqual(same.rect, [0, 0, 1, 1]);
  assert.deepEqual(same.pixels, [255]);
  assert.deepEqual(same.screen, expected);
});

test("mock pane bridge isolates generations and merges delta rows before the next unchanged poll", async () => {
  const { createPane, projectSnapshot, dom, warnings, timers, win } = renderModules();
  const { snapshot, post } = fixture(models);
  const calls = [],
    resolvers = [];
  const bridge = {
    snapshot: (q) =>
      new Promise((resolve) => {
        calls.push(q);
        resolvers.push(resolve);
      }),
  };
  const panel = { reset() {}, update() {}, tick() {} };
  const flush = () => new Promise((r) => setImmediate(r));
  const fire = (ms) => {
    const timer = [...timers].find(([, t]) => t.ms === ms);
    assert.ok(timer, "no timer for " + ms + " " + warnings.join());
    timers.delete(timer[0]);
    void timer[1].fn();
  };
  const pane = createPane(bridge, panel);
  pane.start({ tab: "feed" });
  assert.equal(calls[0].tail, 200);
  pane.start({ tab: "feed" });
  assert.equal(calls.length, 1);
  resolvers.shift()(projectSnapshot({ ...snapshot, swarm_id: "old" }));
  await flush();
  assert.equal(dom("feed").innerHTML, "");
  fire(0);
  resolvers.shift()(projectSnapshot(snapshot));
  await flush();
  assert.deepEqual(warnings, []);
  assert.equal(dom("swarm-title").textContent, "Fixture");
  assert.equal(dom("feed").innerHTML.match(/<article /g).length, 3);
  assert.match(dom("feed").innerHTML, /strong>Hello/);
  fire(1500);
  assert.equal(calls.at(-1).known, 3);
  assert.equal(calls.at(-1).since_seq, 7);
  assert.equal(calls.at(-1).roster_key, "key");
  resolvers.shift()(
    projectSnapshot({
      ...snapshot,
      etag: "v2",
      is_delta: true,
      messages_offset: 3,
      head_seq: 11,
      messages: [post(11, "A delta")],
      total_messages: 4,
    }),
  );
  await flush();
  assert.deepEqual(warnings, []);
  assert.match(dom("feed").innerHTML, /A delta/);
  fire(1500);
  assert.equal(calls.at(-1).known, 4);
  resolvers.shift()(projectSnapshot({ ...snapshot, etag: "v2", not_modified: true }));
  await flush();
  assert.deepEqual(warnings, []);
  win.innerWidth = 0;
  const before = calls.length;
  fire(1500);
  assert.equal(calls.length, before);
  win.innerWidth = 380;
  fire(60000);
  assert.equal(calls.length, before + 1);
  resolvers.shift()(projectSnapshot({ ...snapshot, has_swarm: false, member: null, swarm_id: null }));
  await flush();
  assert.equal(dom("empty").classList.contains("hidden"), false);
  fire(3000);
});

function mockTabs(context, dom) {
  // Wire actual SDK notifications to tab selection. Feed remains a supported
  // deep link, while the public label and new opener argument are Board.
  const tabs = ["overview", "feed", "members", "graph", "raw"].map((name) => {
    const tab = dom("tabbtn-" + name);
    tab.dataset.tab = name;
    return tab;
  });
  context.document.querySelectorAll = (selector) => {
    if (selector === ".tab") return tabs;
    if (selector === ".tab-body") return tabs.map((tab) => dom("tab-" + tab.dataset.tab));
    return [];
  };
  return tabs;
}

test("built App honors four-tab navigation and scoped tool results over postMessage", async () => {
  const { context, win, dom, warnings } = renderModules();
  const { snapshot } = fixture(models);
  const tabs = mockTabs(context, dom);
  const selected = () =>
    tabs.filter((t) => t.getAttribute("aria-selected") === "true").map((t) => t.dataset.tab);
  snapshot.raw_tab = false;
  const sent = [],
    listeners = [];
  const host = { postMessage: (msg) => sent.push(msg) };
  const dispatch = (data) => {
    for (const fn of listeners)
      fn({ source: host, origin: "https://host.invalid", data: { jsonrpc: "2.0", ...data } });
  };
  Object.assign(win, {
    parent: host,
    top: host,
    addEventListener: (event, fn) => {
      if (event === "message") listeners.push(fn);
    },
  });
  Object.assign(context, {
    parent: host,
    EventTarget,
    Event,
    CustomEvent,
    MessageEvent,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    DOMException,
    URL,
    URLSearchParams,
    Blob,
    crypto: globalThis.crypto,
    performance,
    queueMicrotask,
    structuredClone,
    navigator: {},
    location: { origin: "null", href: "about:srcdoc" },
    console: {
      warn: (msg) => warnings.push(String(msg)),
      error: (msg) => warnings.push(String(msg)),
      log() {},
      debug() {},
    },
  });
  dom("link-0").relList = { supports: () => true };
  const js = resource.split('<script type="module" crossorigin>')[1].split("</script>")[0];
  // vm.Script has no import.meta. Supply the module URL for Vite's preload helper.
  runInNewContext(js.replaceAll("import.meta.url", JSON.stringify(context.location.href)), context);
  const flush = () => new Promise((r) => setImmediate(r));
  await flush();
  const init = sent.find((m) => m.method === "ui/initialize");
  assert.ok(init, JSON.stringify(warnings));
  dispatch({
    id: init.id,
    result: {
      protocolVersion: init.params.protocolVersion,
      hostInfo: { name: "Test", version: "1" },
      hostCapabilities: { serverTools: {} },
      hostContext: { theme: "light" },
    },
  });
  await flush();
  const req = sent.find((m) => m.method === "tools/call");
  assert.equal(req?.params.name, "app_poll_swarm", JSON.stringify(warnings));
  assert.equal(req.params.arguments.tail, 200);
  dispatch({ id: req.id, result: { content: [], structuredContent: { ...snapshot, initial_tab: "feed" } } });
  await flush();
  assert.match(dom("feed").innerHTML, /<article /, JSON.stringify(warnings));
  assert.deepEqual(selected(), ["feed"]);
  assert.deepEqual(
    tabs.filter((t) => !t.classList.contains("hidden")).map((t) => t.dataset.tab),
    ["overview", "feed", "members", "graph"],
  );
  assert.match(resource, /data-testid="swarm-tab-feed">Board</);
  assert.equal(dom("tab-count-feed").textContent, "7");
  assert.equal(dom("tab-count-members").textContent, "3");
  dispatch({
    method: "ui/notifications/tool-input",
    params: { arguments: { swarm_dir: "/next", tab: "board" } },
  });
  await flush();
  const next = sent.filter((m) => m.method === "tools/call").at(-1);
  assert.equal(next.params.arguments.swarm_dir, "/next");
  dispatch({
    id: next.id,
    result: {
      content: [],
      structuredContent: {
        ...snapshot,
        swarm_dir: "/next",
        swarm_id: "next",
        members_state: { ...snapshot.members_state, title: "Next" },
      },
    },
  });
  await flush();
  assert.equal(dom("swarm-title").textContent, "Next");
  assert.deepEqual(selected(), ["feed"]);
  dispatch({
    method: "ui/notifications/tool-result",
    params: {
      content: [],
      structuredContent: {
        ...snapshot,
        swarm_dir: "/next",
        swarm_id: "next",
        members_state: { ...snapshot.members_state, title: "Tool result" },
      },
    },
  });
  await flush();
  assert.equal(dom("swarm-title").textContent, "Tool result");
  dispatch({
    method: "ui/notifications/tool-result",
    params: { content: [], structuredContent: snapshot },
  });
  await flush();
  assert.equal(dom("swarm-title").textContent, "Tool result", "ignore a stale result from another run");
  assert.deepEqual(warnings, []);
});

test("media deduplication, scrub races, frame registration and narrator data escaping", async () => {
  const { loadFrame, framesOf, setFrameSource, narratorDocument } = renderModules();
  const { snapshot } = fixture(models);
  const frames = framesOf(snapshot, {});
  const waiters = new Map(),
    calls = [];
  setFrameSource(
    snapshot.frames,
    (path) =>
      new Promise((resolve) => {
        calls.push(path);
        waiters.set(path, resolve);
      }),
  );
  const image = { removeAttribute() {} },
    now = { removeAttribute() {} };
  loadFrame(image, "/other.png");
  loadFrame(image, frames[0].src);
  loadFrame(image, frames[1].src);
  loadFrame(now, frames[1].src);
  assert.deepEqual(calls, ["/before.png", "/after.png"]);
  waiters.get("/after.png")("second");
  await new Promise((r) => setImmediate(r));
  waiters.get("/before.png")("first");
  await new Promise((r) => setImmediate(r));
  assert.equal(image.src, "second");
  assert.equal(now.src, "second");
  setFrameSource([], null);
  const html = narratorDocument(
    "<p>View</p>",
    { unsafe: "</script><img src=x>" },
    {},
    "light",
    "default-src 'none'",
  );
  assert.ok(html.indexOf("default-src") < html.indexOf("narrator-data"));
  assert.ok(!html.includes("</script><img"));
  assert.ok(html.includes("narrator.onData"));
  assert.match(resource, /allow-scripts/);
  assert.doesNotMatch(resource, /allow-scripts allow-same-origin/);
});

test("8 MiB registered screenshot reassembles in bounded pages, with one restart per changed frame", async () => {
  const { readFrame } = renderModules();
  const signal = new AbortController().signal;
  const bytes = Buffer.alloc(8 * 1024 * 1024, 0xab);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const limit = 1_572_864;
  const page = (offset = 0, mtime_ms = 5, total_bytes = bytes.length) => {
    const next_offset = Math.min(total_bytes, offset + limit);
    return {
      ok: true,
      mime_type: "image/png",
      chunk_base64: bytes.subarray(offset, next_offset).toString("base64"),
      offset,
      next_offset,
      total_bytes,
      mtime_ms,
      complete: next_offset === total_bytes,
    };
  };
  const offsets = [];
  const url = await readFrame(async (args) => {
    offsets.push(args.offset);
    if (args.offset !== undefined) assert.equal(args.max_bytes, limit);
    return page(args.offset);
  }, signal);
  assert.deepEqual(offsets, [undefined, limit, limit * 2, limit * 3, limit * 4, limit * 5]);
  assert.equal(url, "data:image/png;base64," + bytes.toString("base64"));

  const small = {
    ok: true,
    data_url: "data:image/webp;base64,QUJD",
    total_bytes: 3,
    complete: true,
    mime_type: "image/webp",
  };
  assert.equal(await readFrame(async () => small, signal), small.data_url);
  let attempts = 0;
  const interrupted = await readFrame(async () => {
    if (!attempts++) throw Error("Frame changed while reading");
    return small;
  }, signal);
  assert.equal(interrupted, small.data_url);
  assert.equal(attempts, 2);
  const changed = [];
  const retried = await readFrame(async ({ offset }) => {
    changed.push(offset);
    if (changed.length === 1) return page();
    if (changed.length === 2) return page(offset, 6, limit + 9);
    return small;
  }, signal);
  assert.deepEqual(changed, [undefined, limit, undefined]);
  assert.equal(retried, small.data_url);
  let count = 0;
  await assert.rejects(
    readFrame(async ({ offset }) => page(offset, ++count), signal),
    /changed/,
  );
  assert.equal(count, 4);
  for (const invalid of [
    { offset: 1 },
    { total_bytes: bytes.length + 1 },
    { chunk_base64: "invalid" },
    { complete: true },
    { next_offset: 0 },
    { next_offset: 4 },
    { mime_type: "image/svg+xml" },
  ])
    await assert.rejects(
      readFrame(async () => ({ ...page(), ...invalid }), signal),
      /screenshot/,
    );
});

test("run reset cancels in-flight image and cannot populate a reused frame registration", async () => {
  const { loadFrame, framesOf, setFrameSource, readFrame } = renderModules();
  const { snapshot } = fixture(models);
  const key = framesOf(snapshot, {})[0].src;
  const image = { removeAttribute() {} };
  let finish,
    oldSignal,
    requests = 0;
  setFrameSource(snapshot.frames, (_, signal) => {
    oldSignal = signal;
    return readFrame(
      () =>
        new Promise((r) => {
          requests++;
          finish = r;
        }),
      signal,
    );
  });
  loadFrame(image, key);
  setFrameSource([], null);
  assert.ok(oldSignal.aborted);
  setFrameSource(snapshot.frames, async () => "new");
  loadFrame(image, key);
  finish({
    ok: true,
    mime_type: "image/png",
    chunk_base64: "YWJj",
    offset: 0,
    next_offset: 3,
    total_bytes: 6,
    mtime_ms: 1,
    complete: false,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 1);
  assert.equal(image.src, "new");
});

test("transport-shortened history keeps the correct anchor for paging, replay, and citation jumps", async () => {
  const { createPane, projectSnapshot, dom, warnings } = renderModules();
  const { snapshot, post } = fixture(models);
  const all = Array.from({ length: 165 }, (_, i) => post(i * 2 + 1, "row " + i));
  const calls = [];
  const pane = createPane(
    {
      history: async (q) => {
        calls.push(q);
        const offset = Math.max(0, q.before - 37);
        return {
          swarm_id: "run",
          roster_key: "key",
          before: q.before,
          offset,
          messages: all.slice(offset, q.before),
        };
      },
    },
    { reset() {}, update() {}, tick() {} },
  );
  dom('[data-seq="1"]').scrollIntoView = () => {};
  for (const mode of ["earlier", "replay", "citation"]) {
    calls.length = 0;
    pane.start(
      { tab: "feed" },
      projectSnapshot({
        ...snapshot,
        messages: all.slice(120),
        messages_offset: 120,
        head_seq: 329,
        total_messages: 165,
      }),
    );
    if (mode === "replay") dom("replay-start").listeners.click();
    else
      dom("feed").listeners.click({
        target: {
          closest: (selector) => {
            if (mode === "earlier" && selector === "[data-load-earlier]") return {};
            if (mode === "citation" && selector.includes("data-seq-ref")) return { dataset: { seqRef: "1" } };
            return null;
          },
        },
      });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(warnings, []);
    assert.deepEqual(
      calls.map((q) => q.before),
      [120, 83, 46, 9],
      mode,
    );
    assert.deepEqual(
      calls.map((q) => q.before_seq),
      [241, 167, 93, 19],
      mode,
    );
    if (mode === "citation") assert.ok(calls.every((q) => q.from_seq === 1));
    assert.equal(dom("feed").innerHTML.match(/<article /g).length, 165);
  }
});

test("oversized Raw presents a handled error, disables copy, and leaves the pane usable", async () => {
  const { createPane, projectSnapshot, dom, warnings } = renderModules();
  const { snapshot } = fixture(models);
  const pane = createPane(
    {
      raw: async () => {
        throw Error("Raw file exceeds MCP transport size limit");
      },
    },
    { reset() {}, update() {}, tick() {} },
  );
  pane.start({ tab: "raw" }, projectSnapshot(snapshot));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(warnings, []);
  assert.equal(dom("raw").textContent, "(too large for inline view)");
  assert.equal(dom("raw-copy").disabled, true);
  pane.start({ tab: "feed" }, projectSnapshot(snapshot));
  assert.match(dom("feed").innerHTML, /strong>Hello/);
});

test("live delta with a rotated key reuses mounted rows and preserves a pending history request", async () => {
  const { createPane, projectSnapshot, dom, warnings, timers } = renderModules();
  const { snapshot, post } = fixture(models);
  const requests = [];
  const start = { ...snapshot, messages_offset: 1, total_messages: 4, roster_key: "4.a" };
  const next = {
    ...snapshot,
    messages_offset: 4,
    total_messages: 5,
    head_seq: 8,
    etag: "e2",
    roster_key: "5.b",
    is_delta: true,
    messages: [post(8, "appended")],
  };
  let resolve;
  const pane = createPane(
    {
      snapshot: async () => projectSnapshot(next),
      history: (q) => {
        requests.push(q);
        return new Promise((r) => {
          resolve = r;
        });
      },
    },
    { reset() {}, update() {}, tick() {} },
  );
  pane.start({ tab: "board" }, projectSnapshot(start));
  const feed = dom("feed");
  let appends = 0;
  const append = feed.insertAdjacentHTML.bind(feed);
  feed.insertAdjacentHTML = (where, html) => {
    if (where === "beforeend") appends++;
    append(where, html);
  };
  feed.listeners.click({
    target: {
      closest(s) {
        return s === "[data-load-earlier]" ? {} : null;
      },
    },
  });
  const timer = [...timers].find(([, t]) => t.ms === 1500);
  await timer[1].fn();
  assert.equal(appends, 1);
  assert.match(feed.innerHTML, /appended/);
  resolve({ before: 1, offset: 0, roster_key: "4.a", messages: [post(1, "earlier")] });
  await new Promise((done) => setImmediate(done));
  assert.equal(requests.length, 1);
  assert.match(feed.innerHTML, /earlier/);
  assert.equal(feed.innerHTML.match(/<article /g).length, 5);
  assert.deepEqual(warnings, []);
});

function graphFixture() {
  const api = renderModules();
  const { dom, win, context } = api;
  mockTabs(context, dom);
  const select = context.document.querySelectorAll;
  const views = ["hive", "mentions"].map((name) => {
    const button = dom("gview-" + name);
    button.dataset.gview = name;
    return button;
  });
  context.document.querySelectorAll = (s) => s === ".gview-btn" ? views : select(s);
  // Run the real Hive renderer. The pane is still hidden during opener ingestion.
  dom("hive").firstElementChild = dom("hive-root");
  Object.defineProperty(dom(".hv"), "clientWidth", {
    get: () => (dom("board").classList.contains("hidden") || dom("hive").hidden ? 0 : win.innerWidth),
  });
  dom(".hv-zoom").querySelectorAll = () => ["out", "in", "fit"].map(dom);
  win.matchMedia = () => ({ matches: true });
  return api;
}

test("Graph follows an empty run through new posts and status-only deltas in both views", async () => {
  const { createPane, projectSnapshot, dom, warnings, timers } = graphFixture();
  const { snapshot, post } = fixture(models);
  const { members } = snapshot.members_state;
  const done = { ...post(8, "@coordinator [done] Tested", "qa"), mentions: ["coordinator"] };
  const updates = [
    snapshot,
    { ...snapshot, etag: "v2", is_delta: true, messages_offset: 3, head_seq: 8, total_messages: 4, messages: [done] },
    {
      ...snapshot, etag: "v3", is_delta: true, messages_offset: 4, head_seq: 8, total_messages: 4, messages: [],
      members_state: { members: members.map((m) => ({ ...m, status: m.name === "qa" ? "waiting" : m.status })) },
    },
  ];
  const pane = createPane(
    { snapshot: async () => projectSnapshot(updates.shift()) },
    { reset() {}, update() {}, tick() {} },
  );
  const tick = () => [...timers.values()].findLast((t) => t.ms === 1500).fn();
  pane.start({}, projectSnapshot({
    ...snapshot, initial_tab: "graph", etag: "v0", head_seq: 0, total_messages: 0, messages: [],
    members_state: { members: [members[0]] }, plan: null, frames: [],
  }));
  assert.equal(dom("replay-slider").value, "0");
  await tick();
  assert.equal(dom("replay-slider").value, "3");
  assert.match(dom(".hv-svg").innerHTML, /Test · 0\/1 done · @qa/);
  dom("gview-mentions").listeners.click();
  assert.match(dom("graph").innerHTML, /coordinator → dev: 1 direct/);
  await tick();
  assert.match(dom("graph").innerHTML, /qa → coordinator: 1 direct/);
  dom("gview-hive").listeners.click();
  assert.match(dom(".hv-svg").innerHTML, /Test · 0\/1 done · @qa/);
  await tick();
  assert.match(dom(".hv-svg").innerHTML, /Test · 1\/1 done · @qa/);
  assert.equal(dom("replay-slider").value, "4");
  assert.equal(dom("replay-live").getAttribute("aria-pressed"), "true");
  assert.deepEqual(warnings, []);
});

test("Graph hydrates live Hive on first display without waiting for a replay seek", async () => {
  const { createPane, projectSnapshot, dom, warnings } = graphFixture();
  const { snapshot, post } = fixture(models);
  // The transport budget can omit even pinned posts from the opener. Only
  // the first post tells Hive this worker finished before the visible tail.
  const earlier = { ...post(1, "@coordinator [done] Built"), mentions: ["coordinator"] };
  const tail = projectSnapshot({
    ...snapshot,
    messages: [post(7, "Checking", "qa")],
    messages_offset: 1,
    total_messages: 2,
    non_control_count: 2,
  });
  const requests = [];
  const pane = createPane(
    {
      history: async (q) => {
        requests.push(q.before_seq);
        return { before: 1, offset: 0, roster_key: "key", messages: [earlier] };
      },
    },
    { reset() {}, update() {}, tick() {} },
  );
  for (const tab of ["graph", "overview", "board", "members"]) {
    requests.length = 0;
    pane.start({ tab }, tail);
    if (tab !== "graph") {
      assert.deepEqual(requests, [], tab);
      dom("tabbtn-graph").listeners.click();
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(warnings, []);
    assert.match(dom(".hv-svg").innerHTML, /Build · 1\/1 done · @dev/, tab);
    assert.deepEqual(requests, [7], tab);
    assert.equal(dom("replay-live").getAttribute("aria-pressed"), "true");
    assert.equal(dom("replay-slider").value, "2");
  }
});

test("Graph transcript leaves playback paused and keeps the selected tab and old scroll offsets", async () => {
  const { createPane, projectSnapshot, dom, warnings, timers, win, context, Hive } = renderModules();
  const { snapshot, post } = fixture(models);
  mockTabs(context, dom);
  win.scrollTo = ({ top }) => {
    win.scrollY = top;
  };
  Hive.map = () => {};
  const open = [];
  const pane = createPane(
    {
      snapshot: async () =>
        projectSnapshot({
          ...snapshot,
          etag: "v2",
          roster_key: "4.c",
          messages_offset: 3,
          total_messages: 4,
          head_seq: 8,
          is_delta: true,
          messages: [post(8, "More")],
        }),
    },
    {
      reset() {},
      update() {},
      tick() {},
      open(name) {
        open.push(name);
      },
    },
  );
  pane.start({ tab: "board" }, projectSnapshot(snapshot));
  win.scrollY = 850;
  dom("f-autoscroll").checked = false;
  dom("tabbtn-graph").listeners.click();
  assert.equal(win.scrollY, 0);
  dom("replay-back").listeners.click();
  const cap = dom("replay-caption");
  assert.match(cap.innerHTML, /long line/);
  let changes = 0;
  let html = cap.innerHTML;
  Object.defineProperty(cap, "innerHTML", {
    get: () => html,
    set: (v) => {
      html = v;
      changes++;
    },
  });
  const timer = [...timers].find(([, t]) => t.ms === 1500);
  await timer[1].fn();
  assert.equal(changes, 0);
  dom("replay-play").listeners.click();
  assert.equal(dom("replay-play").dataset.icon, "pause");
  dom("graph").listeners.keydown({
    key: "Enter",
    target: { closest: () => ({ dataset: { member: "dev" } }) },
    preventDefault() {},
  });
  assert.equal(dom("replay-play").dataset.icon, "play");
  assert.equal(dom("tabbtn-graph").getAttribute("aria-selected"), "true");
  assert.deepEqual(open, ["dev"]);
  dom("tabbtn-feed").listeners.click();
  assert.equal(win.scrollY, 850);
  assert.deepEqual(warnings, []);
});
