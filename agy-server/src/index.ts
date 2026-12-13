import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { withFileLock } from "../../engine/src/fsx";
import { isLeadRole } from "../../engine/src/lead";
import { ADD_ROLES, models, toolsFor, validateTool, type Field } from "../../engine/src/protocol";
import { ENGINE_VERSION, loadConfig, EFFORT_LEVELS } from "../../engine/src/config";
import { engine, initialize } from "./engine_bridge";
import {
  discover,
  loadSafeMedia,
  poll,
  remember,
  resolveServerPaths,
  transcript,
  type Target,
} from "./state_bus";
import type { PollRequest } from "./types";

const paths = resolveServerPaths(process.argv.slice(2));
const server = new McpServer({ name: "triad-swarm", version: ENGINE_VERSION });
const uri = "ui://triad-swarm/board.html";
const mimeType = "text/html;profile=mcp-app";
const _meta = {
  ui: {
    csp: {
      connectDomains: [],
      resourceDomains: ["https://fonts.googleapis.com", "https://fonts.gstatic.com"],
      frameDomains: [],
      baseUriDomains: [],
    },
  },
};
server.registerResource("Swarm", uri, { mimeType, _meta }, () => ({
  contents: [{ uri, mimeType, _meta, text: readFileSync(paths.uiHtmlPath, "utf8") }],
}));

const opt = z.string().optional();
const count = z.number().int().nonnegative();
const target = { workspace_dir: opt, swarm_dir: opt, swarm_id: opt };
const model = { ui: { visibility: ["model"] } };
const app = { ui: { visibility: ["app"] } };

function result(data: object | string, label?: string) {
  if (typeof data === "string") return { content: [{ type: "text" as const, text: data }] };
  return {
    content: [{ type: "text" as const, text: label ?? JSON.stringify(data) }],
    structuredContent: data as Record<string, unknown>,
  };
}
function locate(args: Target, create = false) {
  function select() {
    const { selected, workspace, ambiguous } = discover(paths, args);
    if (ambiguous) throw Error("Multiple runs. Specify swarm_dir.");
    if (create && !args.swarm_dir && !args.swarm_id && (!selected || selected.status === "closed")) {
      const run = initialize(paths, workspace);
      remember(paths, run.swarm_dir);
      return run.swarm_dir;
    }
    if (!selected) throw Error("No swarm. Start one with swarm action new.");
    return selected.swarm_dir;
  }
  if (!create) return select();
  const key = createHash("sha256")
    .update(paths.conversation || discover(paths, args).workspace)
    .digest("hex");
  return withFileLock(join(paths.dataDir, key + ".init.lock"), select);
}
async function invoke(name: string, input: Record<string, unknown>, fromApp = false) {
  const { workspace_dir, swarm_dir, swarm_id, ...args } = input;
  const ctx = { workspace_dir, swarm_dir, swarm_id } as Target;
  const { action } = args;
  if (name === "swarm") {
    if (action === "doctor")
      return result(
        await engine(paths, ["doctor", "--json", ...(fromApp || args.probe === false ? ["--no-probe"] : [])]),
      );
    if (action === "models") return result(models(loadConfig(join(paths.pluginRoot, "engine")), !!args.all));
    if (action === "new") {
      if (paths.shared && !workspace_dir) throw Error("Multiple runs. Specify workspace_dir for a new run.");
      const run = initialize(paths, discover(paths, ctx).workspace, args.title as string | undefined);
      remember(paths, run.swarm_dir);
      return result({ ...run, watcher_script: paths.watcher_script });
    }
    if (action === "status") {
      const { selected, workspace, ambiguous } = discover(paths, ctx);
      if (!selected) {
        // The next title/add may omit its target. Keep the chosen project
        // on this transport even before its first swarm exists.
        if (workspace_dir) {
          if (paths.bound && !paths.conversation) paths.shared = true;
          paths.bound = undefined;
          paths.workspace = workspace;
        }
        return result({
          status: ambiguous ? "Multiple runs. Specify swarm_dir." : "no swarm yet; add a worker to start one",
          lead: null,
          external_coordinator: null,
        });
      }
    }
  }
  const dir = locate(
    ctx,
    !fromApp && (action === "title" || action === "add" || (action === "channel" && args.op === "create")),
  );
  if (!fromApp && (workspace_dir || swarm_dir)) remember(paths, dir);
  if (action === "close") return result(await engine(paths, ["close", "--swarm-dir", dir]));
  const { data } = await engine(paths, ["call", "--swarm-dir", dir], { name, args });
  return result(data as object | string);
}
function toZod(f: Field): z.ZodTypeAny {
  let field: z.ZodTypeAny;
  if (f.enum) field = z.enum(f.enum as [string, ...string[]]);
  else if (f.type === "integer") field = z.number().int().min(f.minimum ?? 0);
  else if (f.type === "array") field = z.array(toZod(f.items!));
  else if (f.type === "boolean") field = z.boolean();
  else if (f.type === "object") {
    // Nested plan objects require all their fields. The task map has worker names as keys.
    field = f.additionalProperties
      ? z.record(toZod(f.additionalProperties))
      : z.object(Object.fromEntries(Object.entries(f.properties!).map(([k, v]) => [k, toZod(v)]))).strict();
  } else field = z.string();
  return f.description ? field.describe(f.description) : field;
}
// Preserve JSON schema defaults for discovery without inserting defaults that
// would change the meaning of seqs, omitted workspace, or inherited effort.
for (const spec of toolsFor(true)) {
  const { required, properties } = spec.inputSchema;
  const fields = Object.fromEntries(
    Object.entries(properties).map(([k, f]) => {
      let schema = toZod(f);
      if (!required.includes(k))
        schema = f.default === undefined ? schema.optional() : schema.default(f.default).optional();
      return [k, schema];
    }),
  );
  server.registerTool(
    spec.name,
    {
      description: spec.description,
      annotations: spec.annotations,
      inputSchema: z.object(fields).strict(),
      _meta: model,
    },
    (args) => {
      validateTool(spec.name, args, true);
      return invoke(spec.name, args);
    },
  );
}

server.registerTool(
  "swarm_pane",
  {
    title: "Swarm",
    description: "Open the Swarm auxiliary pane for this conversation.",
    inputSchema: z
      .object({
        ...target,
        tab: z.enum(["overview", "board", "feed", "members", "graph", "raw"]).optional(),
        replay: count.optional(),
      })
      .strict(),
    _meta: {
      ui: { resourceUri: uri, visibility: ["model", "app"] },
      "com.google.antigravity/ui": {
        entrypoints: [{ type: "aux_pane", title: "Swarm", hideFloatingComposer: true }],
      },
    },
  },
  (args) => {
    const data = poll(paths, { ...args, tail: 200 }, { opener: true });
    if (
      data.swarm_id &&
      "swarm_dir" in data &&
      data.swarm_dir &&
      (args.workspace_dir || args.swarm_dir || args.swarm_id)
    )
      remember(paths, data.swarm_dir);
    const initial_tab = args.tab === "board" ? "feed" : args.tab;
    return result({ ...data, initial_tab, initial_replay: args.replay }, "Swarm pane");
  },
);
server.registerTool(
  "app_manage_swarm",
  {
    description:
      "Add a worker or appoint @lead, change a waiting member's model, retire a member, or check subscriptions without inference. During delegation the host manages only @lead.",
    inputSchema: z
      .object({
        ...target,
        action: z.enum(["add", "model", "kill", "doctor"]),
        role: z.enum(ADD_ROLES)
          .describe("Add only. Use lead for the fixed @lead slot. The legacy coordinator alias is accepted.")
          .optional(),
        name: opt,
        model: opt,
        effort: z.enum(EFFORT_LEVELS).optional(),
        reasoning_effort: z.enum(EFFORT_LEVELS).optional(),
        brief: opt,
        n: count.min(1).optional(),
        tasks: z.array(z.string()).optional(),
        fork: opt,
        workspace_mode: z.enum(["inherit", "share", "branch"]).optional(),
        probe: z.literal(false).optional(),
      })
      .strict(),
    _meta: app,
  },
  ({ workspace_mode, ...args }) => {
    const { swarm_id, ...input } = args;
    const request = { ...input, ...(workspace_mode ? { workspace: workspace_mode } : {}) };
    validateTool("swarm", request, true);
    if (request.action !== "doctor" && !isLeadRole(request.role) && !request.name)
      throw Error("Select a member");
    return invoke("swarm", { ...request, swarm_id }, true);
  },
);
server.registerTool(
  "app_poll_swarm",
  {
    description: "Read the selected run's snapshot, validated history or redacted raw files.",
    inputSchema: z
      .object({
        ...target,
        mode: z.enum(["snapshot", "history", "raw"]).optional(),
        etag: opt,
        since_seq: count.optional(),
        tail: count.optional(),
        known: count.optional(),
        roster_key: opt,
        view_key: opt,
        before: count.optional(),
        before_seq: count.optional(),
        from_seq: count.optional(),
        limit: count.min(1).optional(),
      })
      .strict(),
    _meta: app,
  },
  (args) => {
    if (
      args.mode === "history" &&
      (args.before === undefined || args.before_seq === undefined || !args.roster_key)
    )
      throw Error("History requires before, before_seq and roster_key");
    return result(poll(paths, args as PollRequest), "Swarm snapshot");
  },
);
server.registerTool(
  "app_get_transcript",
  {
    description: "Read redacted member transcript events.",
    inputSchema: z
      .object({
        ...target,
        member: z.string(),
        since_index: z.number().int().optional(),
        limit: count.optional(),
      })
      .strict(),
    _meta: app,
  },
  (args) => result(transcript(locate(args), args.member, args.since_index, args.limit), "Member transcript"),
);
server.registerTool(
  "app_load_media",
  {
    description:
      "Read a registered screenshot from this run. Continue large frames at next_offset in raw bytes.",
    inputSchema: z
      .object({ ...target, path: z.string(), offset: count.optional(), max_bytes: count.min(3).optional() })
      .strict(),
    _meta: app,
  },
  (args) => {
    const { selected } = discover(paths, args);
    if (!selected) throw Error("No swarm selected");
    return result(loadSafeMedia(selected, args.path, args.offset, args.max_bytes), "Screenshot");
  },
);
server.connect(new StdioServerTransport()).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
