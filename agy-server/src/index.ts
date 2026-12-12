import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createHash } from "node:crypto";
import { withFileLock } from "../../engine/src/fsx";
import { boardWait } from "../../engine/src/swarm_ops";
import { engine, initialize } from "./engine_bridge";
import {
  discover,
  loadSafeMediaDataUrl,
  modelCatalog,
  poll,
  remember,
  resolveServerPaths,
  transcript,
  type Target,
} from "./state_bus";

const paths = resolveServerPaths(process.argv.slice(2));
const server = new McpServer({ name: "triad-swarm", version: "1.0.0" });
const uri = "ui://triad-swarm/board.html";
const mimeType = "text/html;profile=mcp-app";
const _meta = { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } } };
server.registerResource("Swarm", uri, { mimeType, _meta }, () => ({
  contents: [{ uri, mimeType, _meta, text: readFileSync(paths.uiHtmlPath, "utf8") }],
}));

const opt = z.string().optional();
const count = z.number().int().nonnegative();
const target = {
  workspace_dir: opt.describe("Project root when starting a swarm or targeting a repository."),
  swarm_dir: opt.describe("Explicit <workspace>/.swarm/<swarm_id> directory."),
};
const mode = z.enum(["inherit", "share", "branch"]);
const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);
const manageFields = {
  ...target,
  name: opt.describe("Worker roster name for add, model or kill."),
  brief: opt.describe("Public assignment posted on the board."),
  model: opt.describe("Configured model alias, slug or display name (default: opus-high)."),
  effort: effort
    .optional()
    .describe("Optional thinking/reasoning effort override (low, medium, high, xhigh, max)."),
  reasoning_effort: effort.optional().describe("Alias for effort."),
  n: count.min(1).optional().describe("Number of homogeneous workers. Use n or tasks."),
  tasks: z.array(z.string()).optional().describe("One assignment per numbered worker shard."),
  workspace: z
    .union([mode, z.string().refine(isAbsolute, "Expected workspace mode or absolute path")])
    .optional(),
  workspace_mode: mode.optional().describe("Alias for workspace. The default mode is inherit."),
  fork: opt.describe("Existing member, including coordinator, whose context to fork."),
  title: opt,
  all: z.boolean().optional().describe("List every configured model, including non-suggested models."),
  channel_op: z.enum(["create", "archive", "subscribe", "unsubscribe"]).optional(),
  channel: opt,
  topic: opt,
  members: z.array(z.string()).optional(),
};
const actions = ["status", "models", "add", "model", "kill", "title", "channel", "close"] as const;
const manageSchema = z.object({
  ...manageFields,
  action: z.enum([...actions, "new", "doctor"]),
  probe: z
    .boolean()
    .optional()
    .describe("Doctor runs live model pings by default. False checks CLI and OAuth readiness only."),
});
const model = { ui: { visibility: ["model"] } };
const app = { ui: { visibility: ["app"] } };

function result(data: Record<string, unknown>, text?: string) {
  return { content: [{ type: "text" as const, text: text ?? JSON.stringify(data) }], structuredContent: data };
}
function locate(args: Target, auto = false) {
  function select() {
    const { selected, workspace } = discover(paths, args);
    if (auto && !args.swarm_dir && (!selected || selected.status === "closed")) {
      const swarm = initialize(paths, workspace);
      remember(paths, swarm.swarm_dir);
      return swarm.swarm_dir;
    }
    if (!selected) throw new Error("No swarm in this workspace. Start one with swarm(action: new).");
    return selected.swarm_dir;
  }
  if (!auto || args.swarm_dir) return select();
  const key = createHash("sha256").update(discover(paths, args).workspace).digest("hex");
  return withFileLock(join(paths.dataDir, key + ".init.lock"), select);
}
async function manage(args: z.infer<typeof manageSchema>, fromApp = false) {
  const { action, workspace, workspace_mode, swarm_dir, workspace_dir, probe, ...fields } = args;
  const absolute = workspace && isAbsolute(workspace);
  const ctx = { workspace_dir: workspace_dir ?? (absolute ? workspace : undefined), swarm_dir };
  if (action === "doctor")
    return result(await engine(paths, ["doctor", "--json", ...(probe === false ? ["--no-probe"] : [])]));
  if (action === "models" && (!fromApp || !discover(paths, ctx).selected))
    return result(modelCatalog(paths, !!fields.all));
  if (action === "new") {
    const data = initialize(paths, ctx.workspace_dir ?? discover(paths, ctx).workspace, fields.title);
    remember(paths, data.swarm_dir);
    return result({ ...data, watcher_script: paths.watcher_script });
  }
  const dir = locate(ctx, ["add", "channel", "title"].includes(action));
  const data =
    action === "close"
      ? await engine(paths, ["close", "--swarm-dir", dir])
      : await engine(paths, ["manage", "--swarm-dir", dir, "--agent", "coordinator"], {
          action,
          ...fields,
          workspace_mode: workspace_mode ?? (absolute ? undefined : workspace),
        });
  remember(paths, dir);
  return result({ ...data, swarm_dir: dir, watcher_script: paths.watcher_script });
}
server.registerTool(
  "swarm",
  {
    description:
      "Manage the roster, models, channels and lifecycle of a swarm. Add assigns a public brief to external workers. Use share for a git worktree, branch for a clone or inherit for the caller workspace.",
    inputSchema: manageSchema.shape,
    _meta: model,
  },
  (args) => manage(args),
);
server.registerTool(
  "app_manage_swarm",
  {
    description: "Manage the selected swarm as coordinator.",
    inputSchema: { ...manageFields, action: z.enum(actions) },
    _meta: app,
  },
  (args) => manage(args, true),
);

const postSchema = z.object({ ...target, text: z.string().min(1), channel: opt });
async function post(args: z.infer<typeof postSchema>, agent: string) {
  const dir = locate(args);
  const data = await engine(paths, [
    "post",
    "--swarm-dir",
    dir,
    "--agent",
    agent,
    ...(args.text.startsWith("-") ? ["--text=" + args.text] : ["--text", args.text]),
    ...(args.channel ? ["--channel", args.channel] : []),
    "--wake",
  ]);
  return result({ ...data, swarm_dir: dir, watcher_script: paths.watcher_script });
}
server.registerTool(
  "board_post",
  {
    description: "Post as @coordinator to #main or a channel and wake addressed workers.",
    inputSchema: postSchema.shape,
    _meta: model,
  },
  (args) => post(args, "coordinator"),
);
server.registerTool(
  "app_board_post",
  { description: "Post as the user and wake addressed workers.", inputSchema: postSchema.shape, _meta: app },
  (args) => post(args, "user"),
);
server.registerTool(
  "board_read",
  {
    description: "Read visible board posts and advance the coordinator's read cursor.",
    inputSchema: {
      ...target,
      since_seq: count.optional(),
      channel: opt,
      unread_only: z.boolean().optional(),
      limit: count.optional(),
    },
    _meta: model,
  },
  async (args) => {
    const dir = locate(args);
    const flags = ["read", "--swarm-dir", dir, "--agent", "coordinator"];
    if (args.since_seq !== undefined) flags.push("--since-seq", String(args.since_seq));
    if (args.channel) flags.push("--channel", args.channel);
    if (args.limit !== undefined) flags.push("--limit", String(args.limit));
    if (args.unread_only) flags.push("--unread-only");
    return result(await engine(paths, flags));
  },
);

server.registerTool(
  "board_wait",
  {
    description: "Wait for coordinator mentions or any visible post. Use park for an immediate zero-token wait.",
    inputSchema: {
      ...target,
      since_seq: count.optional(),
      wake_mode: z.enum(["mentions", "anything"]).optional(),
      timeout_ms: count.max(180000).optional(),
      park: z.boolean().optional(),
    },
    _meta: model,
  },
  async (args) => {
    const swarmDir = locate(args);
    const data = await boardWait({
      swarmDir,
      agent: "coordinator",
      sinceSeq: args.since_seq,
      wakeMode: args.wake_mode,
      timeoutMs: args.timeout_ms,
      park: args.park,
    });
    return result({ ...data, swarm_dir: swarmDir, watcher_script: paths.watcher_script });
  },
);
server.registerTool(
  "swarm_overview",
  {
    description: "Publish the goal, work groups and screenshot timeline to Overview.",
    inputSchema: {
      ...target,
      goal: opt,
      summary: opt,
      clear_attention_id: opt,
      groups: z
        .array(
          z.object({
            id: z.string(),
            title: z.string(),
            status: z.enum(["queued", "running", "done", "blocked"]),
            owners: z.array(z.string()),
            summary: opt,
            files: z.array(z.string()).optional(),
            refs: z.array(count).optional(),
          }),
        )
        .optional(),
      screenshots: z
        .array(
          z.object({
            id: z.string(),
            path: z.string(),
            caption: z.string(),
            route: opt,
            ts: opt,
            agent: opt,
            seq: count.optional(),
          }),
        )
        .optional(),
    },
    _meta: model,
  },
  async ({ workspace_dir, swarm_dir, clear_attention_id, ...fields }) => {
    const dir = locate({ workspace_dir, swarm_dir }, !!workspace_dir);
    const overview = await engine(paths, ["overview", "--swarm-dir", dir], {
      ...fields,
      clearAttentionId: clear_attention_id,
    });
    remember(paths, dir);
    return result({ ok: true, overview, swarm_dir: dir, watcher_script: paths.watcher_script });
  },
);
server.registerTool(
  "swarm_pane",
  {
    title: "Swarm",
    description: "Open the live Swarm pane.",
    inputSchema: {
      ...target,
      swarm_id: opt,
      tab: z.enum(["overview", "board", "members", "graph"]).optional(),
    },
    _meta: {
      ui: { resourceUri: uri, visibility: ["model", "app"] },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Swarm" },
          { type: "global", title: "Swarm" },
        ],
      },
    },
  },
  (args) => {
    const data = poll(paths, args);
    if (data.swarm_dir && (args.workspace_dir || args.swarm_dir || args.swarm_id))
      remember(paths, data.swarm_dir);
    return result({ ...data, initial_tab: args.tab }, "Swarm pane");
  },
);
server.registerTool(
  "app_poll_swarm",
  {
    description: "Get a snapshot, board delta or unchanged ETag.",
    inputSchema: {
      ...target,
      swarm_id: opt,
      etag: opt,
      since_seq: count.optional(),
      tail: count.optional(),
    },
    _meta: app,
  },
  (args) => result(poll(paths, args), "Swarm snapshot"),
);
server.registerTool(
  "app_get_transcript",
  {
    description: "Read indexed member transcript events.",
    inputSchema: {
      ...target,
      member: z.string(),
      since_index: z.number().int().optional(),
      limit: count.optional(),
    },
    _meta: app,
  },
  (args) => result(transcript(locate(args), args.member, args.since_index, args.limit), "Member transcript"),
);
server.registerTool(
  "app_load_media",
  { description: "Load a local screenshot.", inputSchema: { ...target, path: z.string() }, _meta: app },
  (args) => {
    const swarm = discover(paths, args).selected;
    if (!swarm) throw new Error("No swarm selected");
    return result(loadSafeMediaDataUrl(swarm, args.path), "Screenshot");
  },
);
server.connect(new StdioServerTransport()).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
