import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const chrome =
  process.env.CHROME_BIN ||
  [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].find(existsSync);

// Run the shipped single-file resource in an iframe with a local MCP Apps host.
async function host(models) {
  const frame = document.createElement("iframe");
  frame.width = "380";
  frame.height = "720";
  const calls = [];
  const worker = {
    name: "dev",
    role: "worker",
    status: "waiting",
    provider: "claude",
    steps: 1,
    last_read_seq: 1,
    model_alias: "opus-high",
    model: "claude-opus-5.5-max",
    reasoning_effort: "max",
  };
  const messages = [0, 600000, 1200001].map((ms, i) => ({
    agent: "dev",
    seq: i + 1,
    ts: new Date(ms).toISOString(),
    model: worker.model,
    channel: "main",
    text: i === 2 ? "@coordinator done #1" : "on it",
    mentions: i === 2 ? ["coordinator"] : [],
  }));
  const snapshot = {
    has_swarm: true,
    swarm_dir: "/swarm",
    status: "active",
    daemon_alive: true,
    channels: [],
    members_state: {
      title: "Test",
      members: [
        {
          ...worker,
          name: "coordinator",
          role: "coordinator",
          provider: "antigravity",
          model: "antigravity",
          model_alias: null,
        },
        worker,
      ],
    },
    overview: { goal: "Test", groups: [], attention: [], screenshots: [{ path: "screen.png", caption: "Test" }] },
    messages,
    head_seq: 3,
    total_messages: 3,
    available_swarms: [],
    configured_models: Object.entries(models).map(([alias, spec]) => ({ alias, ...spec })),
    default_model: "astra-medium",
  };
  window.addEventListener("message", ({ data: { id, method, params } }) => {
    if (id === undefined) return;
    let result = {};
    if (method === "ui/initialize")
      result = {
        protocolVersion: params.protocolVersion,
        hostInfo: { name: "Test", version: "1" },
        hostCapabilities: { serverTools: {} },
        hostContext: { theme: "dark" },
      };
    if (method === "tools/call") {
      calls.push(params);
      const data = {
        app_poll_swarm: snapshot,
        app_get_transcript: { events: params.arguments.since_index ? [] : [{ kind: "text", text: "completed" }] },
        app_load_media: { data_url: document.createElement("canvas").toDataURL() },
      };
      result = { content: [], structuredContent: data[params.name] || { ok: true } };
      if (params.arguments.action === "model") result.isError = true;
    }
    frame.contentWindow.postMessage({ jsonrpc: "2.0", id, result }, "*");
  });
  frame.srcdoc = document.querySelector("textarea").value;
  document.body.append(frame);
  const doc = () => frame.contentDocument;
  const get = (selector) => doc().querySelector(selector);
  const click = (selector) => get(selector).click();
  const check = (ok, what) => {
    if (!ok) throw Error(what);
  };
  const until = async (read, label) => {
    for (let i = 0; i < 150; i++) {
      if (read()) return;
      await new Promise((done) => setTimeout(done, 20));
    }
    throw Error(label);
  };
  try {
    await until(() => get("[data-lightbox-idx]"), "initial snapshot and media");
    check(
      [...doc().querySelectorAll('[role="tab"] > span:first-child')].map((e) => e.textContent).join() ===
        "Overview,Board,Members,Graph",
      "tabs",
    );
    check(doc().documentElement.dataset.theme === "dark", "host theme");
    click("[data-lightbox-idx]");
    check(get(".lightbox img").src.startsWith("data:"), "lightbox");
    click("#lightbox-close");
    click("[data-tab=board]");
    check(doc().querySelectorAll(".continuation").length === 1, "ten-minute grouping");
    check(get(".msg-who").textContent.includes("Claude Opus 5.5 (Max)"), "board model");
    click("[data-tab=members]");
    click("#members-toggle-add");
    check(
      get("#add-worker-model").value === "astra-medium" && get("#add-worker-ws").value === "inherit",
      "defaults",
    );
    check(get("#add-worker-fork").textContent.includes("Claude Opus 5.5 (Max)"), "fork labels");
    get("#add-worker-effort").value = "low";
    get("#add-worker-name").value = "test-worker";
    get("#add-worker-brief").value = "inspect";
    get("#members-add-form").requestSubmit();
    await until(() => !get("#members-add-form"), "worker submission");
    const add = calls.find((c) => c.arguments.action === "add").arguments;
    check(
      add.effort === "low" && add.model === "astra-medium" && add.workspace_mode === "inherit",
      "add parameters",
    );
    const effort = get("[data-switch-effort=dev]");
    check(
      effort.value === "max" && get("[data-switch-model=dev]").selectedOptions[0].textContent.includes("Max"),
      "override",
    );
    effort.value = "high";
    effort.dispatchEvent(new Event("change"));
    await until(() => get("[data-switch-effort=dev]").value === "max", "rollback rejected effort");
    check(
      calls.some(
        (c) => c.arguments.action === "model" && c.arguments.effort === "high" && c.arguments.name === "dev",
      ),
      "effort switch",
    );
    click("[data-transcript=dev]");
    await until(() => get("#transcript-log")?.textContent.includes("completed"), "transcript");
    click("[data-tab=graph]");
    check(get(".hv-bee img").src.startsWith("data:image/png"), "pixel sprites");
    let exportBlob;
    frame.contentWindow.URL.createObjectURL = (blob) => {
      exportBlob = blob;
      return "blob:test";
    };
    frame.contentWindow.HTMLAnchorElement.prototype.click = () => {};
    click("#graph-export-svg");
    check((await exportBlob.text()).includes("data:image/png"), "embedded SVG bees");
    click("[data-graph-mode=mentions]");
    check(get("path[id^=edge-]"), "mentions");
    click("#graph-start");
    check(get("#graph-slider").value === "1" && !get("path[id^=edge-]"), "historical replay");
    click("#graph-live");
    check(get("#graph-slider").value === "3", "live replay");
    document.body.textContent = "PANE_PASS";
  } catch (error) {
    document.body.textContent = "PANE_FAIL " + error.stack + " " + calls.map((c) => c.name);
  }
}

test(
  "built pane handles MCP host messages and interactive controls in Chrome",
  { skip: !chrome && "Set CHROME_BIN to run" },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "swarm-pane-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const html = readFileSync(new URL("../../ui/dist/board.html", import.meta.url), "utf8");
    const models = JSON.parse(readFileSync(new URL("../../models.json", import.meta.url))).models;
    const page = join(dir, "host.html");
    writeFileSync(
      page,
      `<!doctype html><textarea hidden>${html.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</textarea>
    <script>(${host})(${JSON.stringify(models)})</script>`,
    );
    const output = execFileSync(
      chrome,
      [
        "--headless",
        "--disable-background-networking",
        "--no-first-run",
        "--user-data-dir=" + join(dir, "profile"),
        "--virtual-time-budget=6000",
        "--dump-dom",
        pathToFileURL(page).href,
      ],
      { timeout: 20000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4 * 1024 * 1024 },
    );
    assert.ok(output.includes("<body>PANE_PASS</body>"), output.slice(-700));
  },
);
