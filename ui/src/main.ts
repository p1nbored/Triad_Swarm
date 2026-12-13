import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { readFrame } from "./reel";
import { createPane } from "./pane.js";
import { openerTarget, projectHistory, projectSnapshot } from "./swarm_model";
import { WorkerPanel } from "./render_members";
import type { PaneTools, PaneRequest, PollRequest, SwarmPollSnapshot, SwarmTarget } from "./types";

// The aux pane fills its container. Inline hosts need SDK size changes or
// the entire board is confined to the initial 150px iframe.
const app = new App({ name: "Triad Swarm", version: "1.0.0" }, {});
let request: PaneRequest = {};
let target: SwarmTarget = {};
let ready = false;
let first: ReturnType<typeof projectSnapshot> | null = null;

type AppTool = Exclude<keyof PaneTools, "swarm_pane">;
async function call<K extends AppTool>(
  name: K,
  args: PaneTools[K][0],
  signal?: AbortSignal,
): Promise<PaneTools[K][1]> {
  const result = await app.callServerTool({ name, arguments: { ...args } }, { signal });
  const data = result.structuredContent;
  if (result.isError || !data || data.error) {
    const text = result.content?.find((c) => c.type === "text")?.text;
    throw new Error(String(data?.error || text || "Swarm bridge unavailable"));
  }
  return data as unknown as PaneTools[K][1];
}

const workers = new WorkerPanel(
  (args) => call("app_manage_swarm", { ...target, ...args }),
  (args) => call("app_get_transcript", args),
);

const bridge = {
  async snapshot(q: Extract<PollRequest, { mode?: "snapshot" }>) {
    const data = await call("app_poll_swarm", { ...target, ...q });
    if (!("not_modified" in data)) throw new Error("Missing snapshot");
    return projectSnapshot(data);
  },
  async history(q: Extract<PollRequest, { mode: "history" }>, swarm_dir: string, id: string) {
    const data = await call("app_poll_swarm", { ...q, swarm_dir });
    if (!("roster_key" in data) || "not_modified" in data) throw new Error("Missing history");
    return projectHistory(data, id);
  },
  async raw(swarm_dir: string, id: string) {
    const data = await call("app_poll_swarm", { mode: "raw", swarm_dir });
    if (data.swarm_id !== id || !("raw" in data)) throw new Error("Raw data unavailable");
    return data;
  },
  media(swarm_dir: string, path: string, signal: AbortSignal) {
    return readFrame((page) => call("app_load_media", { swarm_dir, path, ...page }, signal), signal);
  },
};
const pane = createPane(bridge, workers);

const colorTokens: Record<string, string> = {
  "--background": "--color-background-primary",
  "--card": "--color-background-secondary",
  "--secondary": "--color-background-tertiary",
  "--muted": "--color-background-secondary",
  "--foreground": "--color-text-primary",
  "--secondary-foreground": "--color-text-secondary",
  "--muted-foreground": "--color-text-secondary",
  "--placeholder": "--color-text-tertiary",
  "--border": "--color-border-tertiary",
  "--card-border": "--color-border-secondary",
  "--primary": "--color-text-info",
  "--primary-foreground": "--color-text-inverse",
  "--error": "--color-text-danger",
  "--font-family": "--font-sans",
  "--editor-font-family": "--font-mono",
};
function applyTheme(ctx: NonNullable<ReturnType<typeof app.getHostContext>>) {
  // A host can change only the scheme, leaving its old palette in the SDK's
  // merged context. Do not reapply that palette on a resize notification.
  if (!ctx.theme && !ctx.styles) return;
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  const vars: Record<string, string | undefined> = ctx?.styles?.variables ?? {};
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  const style = document.documentElement.style;
  for (const [token, key] of Object.entries(colorTokens)) {
    style.setProperty(token, vars[token] ?? vars[key] ?? "");
  }
}

function start() {
  if (!ready) return;
  pane.start(request, first);
  first = null;
}

// The SDK may dispatch the opener's input/result before connect() resolves.
app.ontoolinput = ({ arguments: args }) => {
  request = (args ?? {}) as PaneRequest;
  target = openerTarget(request) ?? {};
  first = null;
  start();
};
app.ontoolresult = (result) => {
  const snapshot = result.structuredContent as unknown as SwarmPollSnapshot | undefined;
  if (result.isError || !snapshot || typeof snapshot.has_swarm !== "boolean") return;
  const scope = openerTarget(request, snapshot);
  if (!scope) return;
  try {
    first = projectSnapshot(snapshot);
    target = scope;
    start();
  } catch {
    pane.disconnected();
  }
};
app.onhostcontextchanged = applyTheme;
app
  .connect()
  .then(() => {
    applyTheme(app.getHostContext() ?? {});
    ready = true;
    start();
  })
  .catch(() => pane.disconnected());
