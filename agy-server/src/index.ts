import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { invokeEngineCli, runTriadDoctor } from "./engine_bridge.js";
import {
  adoptRatchetIntoWorkspace,
  appendBoardMessage,
  atomicWriteJson,
  bootstrapMissionRunFiles,
  buildBoardPollSnapshot,
  clearActiveLock,
  loadSafeMediaDataUrl,
  recordRunInRegistry,
  resolveRunContext,
  resolveServerPaths,
  safeReadJson,
  writeActiveLock,
} from "./state_bus.js";

const APP_RESOURCE_URI = "ui://triad-swarm/board.html";
const APP_MIME_TYPE = "text/html;profile=mcp-app";

const paths = resolveServerPaths(process.argv.slice(2));

function makeMissionId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28) || "mission";
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  return `${stamp}-${slug}`;
}

function readUiHtml(): string {
  if (existsSync(paths.uiHtmlPath)) {
    return readFileSync(paths.uiHtmlPath, "utf8");
  }
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Triad Swarm</title></head>
<body style="font-family:system-ui,sans-serif;padding:24px;">
  <h2>Triad Swarm UI bundle not built yet</h2>
  <p>Expected single-file bundle at <code>${paths.uiHtmlPath}</code>.</p>
  <p>Run <code>npm run build</code> inside <code>ui/</code>.</p>
</body></html>`;
}

const server = new Server(
  {
    name: "triad-swarm",
    version: "2.0.0",
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  return {
    resources: [
      {
        uri: APP_RESOURCE_URI,
        name: "Triad Swarm Aux Pane Board",
        description:
          "1:1 Native Swarm 5-tab live Aux Pane (Overview, Board, Members, Graph, Arena & Reviews) for Triad Swarm.",
        mimeType: APP_MIME_TYPE,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  if (req.params.uri !== APP_RESOURCE_URI) {
    throw new Error(`Unknown resource URI: ${req.params.uri}`);
  }
  return {
    contents: [
      {
        uri: APP_RESOURCE_URI,
        mimeType: APP_MIME_TYPE,
        text: readUiHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "triad_open_panel",
        title: "Triad Swarm",
        description:
          "Open or refresh the Triad Swarm live 5-tab Aux Pane (Overview, Board, Members, Graph, Arena & Reviews). All arguments are optional.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: {
              type: "string",
              description: "Optional absolute path to the target workspace.",
            },
            mission_id: {
              type: "string",
              description: "Optional mission ID under <workspace>/.triad/runs/<mission_id>.",
            },
            tab: {
              type: "string",
              enum: ["overview", "board", "members", "graph", "arena"],
              description: "Optional initial tab to focus in the Aux Pane.",
            },
          },
        },
        _meta: {
          ui: {
            resourceUri: APP_RESOURCE_URI,
            visibility: ["model", "app"],
          },
          "com.google.antigravity/ui": {
            entrypoints: [
              { type: "aux_pane", title: "Triad Swarm" },
              { type: "global", title: "Triad Swarm" },
            ],
          },
        },
      },
      {
        name: "triad_start_mission",
        title: "Start Triad Swarm Mission",
        description:
          "Initialize a Triad Swarm mission bus (<workspace>/.triad/runs/<mission_id>/), engage .triad/active.lock, and spawn triad-engine.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: {
              type: "string",
              description: "Absolute path of the target Git workspace.",
            },
            title: {
              type: "string",
              description: "Short human-readable mission title.",
            },
            objective: {
              type: "string",
              description: "Converged engineering objective and constraints.",
            },
            tier: {
              type: "string",
              enum: ["S", "M", "L", "XL"],
              description: "Adaptive triage tier hint (S: <=30 LOC, M: 2-5 files, L/XL: Tri-Model RFC Arena).",
            },
            context_pack_path: {
              type: "string",
              description: "Path to the <=2KB context_pack.md blast-radius map inside .triad/.",
            },
            acceptance_criteria: {
              type: "array",
              items: { type: "string" },
              description: "Concrete verification and test acceptance criteria.",
            },
            conversation_id: {
              type: "string",
              description: "Owning Antigravity conversation ID for hook scoping.",
            },
            host_model: {
              type: "string",
              description: "Optional name of the active host model acting as liaison.",
            },
          },
          required: ["workspace", "title", "objective"],
        },
        _meta: {
          ui: {
            visibility: ["model"],
          },
        },
      },
      {
        name: "triad_submit_event_result",
        title: "Submit Event Mailbox Result",
        description:
          "Write an async callback response to events/inbox/<event_id>.res.json (Gemini RFC proposal, Browser QA screenshots, Image assets, Security audit, or User escalation reply) and notify triad-engine.",
        inputSchema: {
          type: "object",
          properties: {
            run_dir: {
              type: "string",
              description: "Absolute path to <workspace>/.triad/runs/<mission_id>.",
            },
            event_id: {
              type: "string",
              description: "Event ID matching events/outbox/<event_id>.req.json.",
            },
            result: {
              type: "object",
              description: "Structured response payload fulfilling the requested event.",
            },
          },
          required: ["run_dir", "event_id", "result"],
        },
        _meta: {
          ui: {
            visibility: ["model"],
          },
        },
      },
      {
        name: "triad_intervene",
        title: "Intervene in Triad Swarm Mission",
        description:
          "Pause, resume, abort, or inject a steering note into an active Triad Swarm mission.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: {
              type: "string",
              description: "Optional workspace path if run_dir is omitted.",
            },
            run_dir: {
              type: "string",
              description: "Optional explicit run directory path.",
            },
            action: {
              type: "string",
              enum: ["pause", "resume", "abort", "inject"],
              description: "Intervention command.",
            },
            note: {
              type: "string",
              description: "Steering note or reason (required for 'inject').",
            },
          },
          required: ["action"],
        },
        _meta: {
          ui: {
            visibility: ["model"],
          },
        },
      },
      {
        name: "triad_get_report",
        title: "Get Triad Swarm Final Report",
        description:
          "Retrieve the final high-signal mission digest (architecture decisions, slice outcomes, blind review verdicts, and Harness Ratchet rule) and release .triad/active.lock.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: {
              type: "string",
              description: "Optional workspace path.",
            },
            run_dir: {
              type: "string",
              description: "Optional run directory path.",
            },
            release_lock: {
              type: "boolean",
              description: "Clear <workspace>/.triad/active.lock (defaults to true).",
            },
          },
        },
        _meta: {
          ui: {
            visibility: ["model"],
          },
        },
      },
      {
        name: "triad_doctor",
        title: "Check Triad Swarm Readiness",
        description:
          "Verify Claude and Codex OAuth subscription readiness, API key isolation, Git version, and triad-engine availability.",
        inputSchema: {
          type: "object",
          properties: {
            probe: {
              type: "boolean",
              description: "Set false for fast local OAuth/CLI check (--no-probe), or true (default) to also ping live models.",
            },
          },
        },
        _meta: {
          ui: {
            visibility: ["model", "app"],
          },
        },
      },
      {
        name: "triad_board_post",
        title: "Post to Triad Swarm Board",
        description:
          "Post a peer message to the live Triad Swarm shared message board (`#main` or `#<channel>`), waking `@<member>`, `@#<channel>`, or `@all`.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: { type: "string", description: "Optional workspace path." },
            run_dir: { type: "string", description: "Optional run directory path." },
            text: { type: "string", description: "Markdown message text to post on the board." },
            channel: { type: "string", description: "Target channel without '#' (default 'main')." },
            agent: { type: "string", description: "Poster roster name (default 'gemini-liaison')." },
            event_id: {
              type: "string",
              description: "Optional PEER_BOARD_MENTION outbox event_id to acknowledge simultaneously.",
            },
          },
          required: ["text"],
        },
        _meta: {
          ui: {
            visibility: ["model"],
          },
        },
      },
      {
        name: "triad_board_read",
        title: "Read Triad Swarm Board",
        description:
          "Read visible messages on the Triad Swarm shared message board and advance your unread cursor.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: { type: "string", description: "Optional workspace path." },
            run_dir: { type: "string", description: "Optional run directory path." },
            since_seq: { type: "number", description: "Only return messages with seq > since_seq." },
            channel: { type: "string", description: "Optional channel filter without '#'." },
            unread_only: { type: "boolean", description: "Only return unread messages." },
            limit: { type: "number", description: "Max messages to return (default 100)." },
            agent: { type: "string", description: "Reader roster name (default 'gemini-liaison')." },
          },
        },
        _meta: {
          ui: {
            visibility: ["model"],
          },
        },
      },
      {
        name: "triad_swarm_manage",
        title: "Manage Triad Swarm Roster & Channels",
        description:
          "Manage the live Triad Swarm roster and channels (`status`, `models`, `add` workers/helpers, switch `model` on waiting workers, `kill` workers, set `title`, or `channel` create/archive/subscribe/unsubscribe).",
        inputSchema: {
          type: "object",
          properties: {
            workspace: { type: "string" },
            run_dir: { type: "string" },
            action: {
              type: "string",
              enum: ["status", "models", "add", "model", "kill", "title", "channel"],
            },
            name: { type: "string", description: "Worker roster name for add, model, or kill." },
            brief: { type: "string", description: "Public assignment brief for add." },
            model: { type: "string", description: "Model alias or slug from models.json." },
            n: { type: "number", description: "Homogeneous copy count (<name>-1..<name>-n) for add." },
            tasks: {
              type: "array",
              items: { type: "string" },
              description: "Sharded slice targets (<name>-1..<name>-k) for add.",
            },
            workspace_mode: {
              type: "string",
              enum: ["inherit", "share", "branch"],
              description: "Workspace isolation mode for add.",
            },
            fork: { type: "string", description: "Member name whose history bead to fork." },
            title: { type: "string", description: "Swarm title for 'title'." },
            channel_op: {
              type: "string",
              enum: ["create", "archive", "subscribe", "unsubscribe"],
            },
            channel: { type: "string", description: "Channel name without '#'." },
            topic: { type: "string", description: "Optional channel topic for create." },
            members: {
              type: "array",
              items: { type: "string" },
              description: "Target members for channel subscribe/unsubscribe.",
            },
          },
          required: ["action"],
        },
        _meta: {
          ui: {
            visibility: ["model"],
          },
        },
      },
      {
        name: "app_board_post",
        title: "Post to Board from Aux Pane",
        description: "App-only direct board post to `#main` or `#<channel>`, waking `@mentioned` workers.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: { type: "string" },
            mission_id: { type: "string" },
            run_dir: { type: "string" },
            text: { type: "string" },
            channel: { type: "string" },
          },
          required: ["text"],
        },
        _meta: {
          ui: {
            visibility: ["app"],
          },
        },
      },
      {
        name: "app_manage_swarm",
        title: "Manage Swarm Roster & Channels from Aux Pane",
        description: "App-only roster and channel management (add worker, switch model, kill worker, create/archive/subscribe channel).",
        inputSchema: {
          type: "object",
          properties: {
            workspace: { type: "string" },
            mission_id: { type: "string" },
            run_dir: { type: "string" },
            action: {
              type: "string",
              enum: ["status", "models", "add", "model", "kill", "title", "channel"],
            },
            name: { type: "string" },
            brief: { type: "string" },
            model: { type: "string" },
            n: { type: "number" },
            tasks: { type: "array", items: { type: "string" } },
            workspace_mode: { type: "string", enum: ["inherit", "share", "branch"] },
            fork: { type: "string" },
            title: { type: "string" },
            channel_op: { type: "string", enum: ["create", "archive", "subscribe", "unsubscribe"] },
            channel: { type: "string" },
            topic: { type: "string" },
            members: { type: "array", items: { type: "string" } },
          },
          required: ["action"],
        },
        _meta: {
          ui: {
            visibility: ["app"],
          },
        },
      },
      {
        name: "app_poll_board",
        title: "Poll Triad Swarm Board State",
        description: "App-only ETag and delta-sequence board state poller.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: { type: "string" },
            mission_id: { type: "string" },
            run_dir: { type: "string" },
            etag: { type: "string" },
            since_seq: { type: "number" },
            tail: { type: "number" },
          },
        },
        _meta: {
          ui: {
            visibility: ["app"],
          },
        },
      },
      {
        name: "app_control_mission",
        title: "Control Triad Swarm Mission from Aux Pane",
        description: "App-only mission control and Harness Ratchet adoption.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: { type: "string" },
            mission_id: { type: "string" },
            run_dir: { type: "string" },
            action: {
              type: "string",
              enum: ["pause", "resume", "abort", "inject", "adopt_ratchet"],
            },
            note: { type: "string" },
            ratchet_target: { type: "string" },
          },
          required: ["action"],
        },
        _meta: {
          ui: {
            visibility: ["app"],
          },
        },
      },
      {
        name: "app_load_media",
        title: "Load Local Mission Screenshot or Asset",
        description: "App-only safe base64 data URL loader for local screenshots.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: { type: "string" },
            run_dir: { type: "string" },
            path: { type: "string" },
          },
          required: ["path"],
        },
        _meta: {
          ui: {
            visibility: ["app"],
          },
        },
      },
    ],
  };
});

async function executeIntervention(params: {
  workspace?: string;
  mission_id?: string;
  run_dir?: string;
  action: "pause" | "resume" | "abort" | "inject" | "adopt_ratchet";
  note?: string;
  ratchet_target?: string;
}): Promise<Record<string, unknown>> {
  const ctx = resolveRunContext(paths.dataDir, {
    workspace: params.workspace,
    mission_id: params.mission_id,
    run_dir: params.run_dir,
  });
  if (!ctx.runDir || !ctx.workspace) {
    throw new Error("No active Triad Swarm mission found to control.");
  }

  if (params.action === "adopt_ratchet") {
    const res = adoptRatchetIntoWorkspace({
      workspace: ctx.workspace,
      runDir: ctx.runDir,
      targetFile: params.ratchet_target,
    });
    return { ok: res.adopted, action: params.action, ...res };
  }

  const cliArgs = ["intervene", "--run-dir", ctx.runDir, "--action", params.action];
  if (params.note && params.note.trim()) {
    cliArgs.push("--note", params.note.trim());
  }

  const engineRes = await invokeEngineCli(paths.engineBinPath, cliArgs, 15000);

  const controlPath = resolve(ctx.runDir, "control.json");
  const prevCtrl = safeReadJson<Record<string, unknown>>(controlPath) ?? {};
  const nextStatus =
    typeof engineRes.parsed?.status === "string"
      ? engineRes.parsed.status
      : params.action === "pause"
        ? "paused"
        : params.action === "resume"
          ? "running"
          : params.action === "abort"
            ? "aborted"
            : (prevCtrl.status as string | undefined) ?? "running";

  // Only mirror locally when triad-engine was not invoked; triad-engine updates control.json & board.jsonl itself.
  if (!engineRes.engine_invoked) {
    atomicWriteJson(controlPath, {
      ...prevCtrl,
      status: nextStatus,
      last_action: params.action,
      last_note: params.note ?? null,
      updated_at: new Date().toISOString(),
    });

    const label =
      params.action === "inject"
        ? `@fable-master ${params.note || "(steering note)"}`
        : `Mission **${params.action}** requested${params.note ? `: ${params.note}` : ""}.`;
    appendBoardMessage(ctx.runDir, {
      agent: "user",
      role: "human",
      model: "human",
      text: label,
      mentions: params.action === "inject" ? ["fable-master"] : [],
      refs: [],
      channel: "main",
      kind: params.action === "inject" ? "post" : "system",
    });
  }

  let lockCleared = false;
  if (params.action === "abort") {
    lockCleared = clearActiveLock(ctx.workspace, ctx.missionId ?? undefined);
  } else if (params.action === "pause" || params.action === "resume") {
    writeActiveLock(ctx.workspace, {
      mission_id: ctx.missionId || "mission",
      run_dir: ctx.runDir,
      status: nextStatus,
    });
  }

  recordRunInRegistry(paths.dataDir, {
    mission_id: ctx.missionId || "mission",
    workspace: ctx.workspace,
    run_dir: ctx.runDir,
    title: ctx.availableRuns.find((r) => r.run_dir === ctx.runDir)?.title || ctx.missionId || "Mission",
    tier: ctx.availableRuns.find((r) => r.run_dir === ctx.runDir)?.tier || "M",
    status: nextStatus,
    updated_at: new Date().toISOString(),
  });

  return {
    ok: engineRes.engine_invoked ? engineRes.ok : true,
    action: params.action,
    status: nextStatus,
    run_dir: ctx.runDir,
    lock_cleared: lockCleared,
    engine_invoked: engineRes.engine_invoked,
    engine_response: engineRes.parsed ?? (engineRes.stdout || null),
  };
}

async function executeSwarmManage(
  caller: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const ctx = resolveRunContext(paths.dataDir, {
    workspace: typeof args.workspace === "string" ? args.workspace : undefined,
    mission_id: typeof args.mission_id === "string" ? args.mission_id : undefined,
    run_dir: typeof args.run_dir === "string" ? args.run_dir : undefined,
  });
  if (!ctx.runDir) {
    throw new Error("No active Triad Swarm mission run directory found.");
  }

  const tmpFile = resolve(paths.dataDir, "tmp", `swarm-manage-${process.pid}-${Date.now()}.json`);
  atomicWriteJson(tmpFile, {
    action: args.action,
    name: args.name,
    brief: args.brief,
    model: args.model,
    n: args.n,
    tasks: args.tasks,
    workspace: args.workspace_mode,
    fork: args.fork,
    title: args.title,
    channel_op: args.channel_op,
    channel: args.channel,
    topic: args.topic,
    members: args.members,
  });

  try {
    const cliArgs = [
      "board",
      "--run-dir",
      ctx.runDir,
      "--op",
      "manage",
      "--agent",
      caller,
      "--payload-file",
      tmpFile,
    ];
    if (ctx.workspace) cliArgs.push("--workspace", ctx.workspace);
    const engineRes = await invokeEngineCli(paths.engineBinPath, cliArgs, 20000);
    if (!engineRes.ok) {
      throw new Error(
        (engineRes.parsed?.error as string | undefined) ||
          engineRes.stderr ||
          engineRes.stdout ||
          "triad-engine board manage failed"
      );
    }
    return (engineRes.parsed ?? { ok: true }) as Record<string, unknown>;
  } finally {
    rmSync(tmpFile, { force: true });
  }
}

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: rawArgs } = req.params;
  const args = (rawArgs ?? {}) as Record<string, unknown>;

  try {
    if (name === "triad_open_panel") {
      const snap = buildBoardPollSnapshot(paths, {
        workspace: typeof args.workspace === "string" ? args.workspace : undefined,
        mission_id: typeof args.mission_id === "string" ? args.mission_id : undefined,
        tail: 180,
      });
      const initialTab = typeof args.tab === "string" ? args.tab : undefined;
      const summaryText = snap.has_run
        ? `Opened Triad Swarm Aux Pane for mission "${snap.members_state?.title ?? snap.mission_id}" (Tier ${snap.view?.tier ?? snap.members_state?.tier ?? "M"}, status: ${snap.mission_status}, posts: ${snap.total_messages}).`
        : "Opened Triad Swarm Aux Pane (no active mission yet; standing by for /triad).";

      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: {
          ...snap,
          initial_tab: initialTab,
        },
      };
    }

    if (name === "app_poll_board") {
      const snap = buildBoardPollSnapshot(paths, {
        workspace: typeof args.workspace === "string" ? args.workspace : undefined,
        mission_id: typeof args.mission_id === "string" ? args.mission_id : undefined,
        run_dir: typeof args.run_dir === "string" ? args.run_dir : undefined,
        etag: typeof args.etag === "string" ? args.etag : undefined,
        since_seq: typeof args.since_seq === "number" ? args.since_seq : undefined,
        tail: typeof args.tail === "number" ? args.tail : undefined,
      });
      return {
        content: [{ type: "text", text: snap.not_modified ? "not_modified" : "ok" }],
        structuredContent: snap as unknown as Record<string, unknown>,
      };
    }

    if (name === "triad_start_mission") {
      const workspace = resolve(String(args.workspace ?? ""));
      const title = String(args.title ?? "Triad Swarm Mission").trim();
      const objective = String(args.objective ?? "").trim();
      const tier = typeof args.tier === "string" ? args.tier : "M";
      const contextPackPath =
        typeof args.context_pack_path === "string" ? args.context_pack_path : undefined;
      const acceptanceCriteria = Array.isArray(args.acceptance_criteria)
        ? args.acceptance_criteria.map(String)
        : [];
      const conversationId =
        typeof args.conversation_id === "string" ? args.conversation_id : undefined;
      const hostModel =
        typeof args.host_model === "string" ? args.host_model : undefined;

      const missionId = makeMissionId(title);
      const runDir = resolve(workspace, ".triad", "runs", missionId);

      const { briefPath } = bootstrapMissionRunFiles({
        pluginRoot: paths.pluginRoot,
        workspace,
        missionId,
        runDir,
        title,
        objective,
        tier,
        hostModel,
        contextPackPath,
        acceptanceCriteria,
        conversationId,
      });

      const engineRes = await invokeEngineCli(
        paths.engineBinPath,
        ["start", "--workspace", workspace, "--mission-file", briefPath, "--run-dir", runDir],
        25000
      );

      const pid =
        typeof engineRes.parsed?.pid === "number" ? engineRes.parsed.pid : undefined;

      let lockEngaged = false;
      if (engineRes.engine_invoked && engineRes.ok) {
        writeActiveLock(workspace, {
          mission_id: missionId,
          run_dir: runDir,
          conversation_id: conversationId,
          pid,
          status: "running",
        });
        lockEngaged = true;
      }

      recordRunInRegistry(paths.dataDir, {
        mission_id: missionId,
        workspace,
        run_dir: runDir,
        title,
        tier,
        status: engineRes.engine_invoked && engineRes.ok ? "running" : "paused",
        updated_at: new Date().toISOString(),
      });

      const payload = {
        ok: engineRes.engine_invoked ? engineRes.ok : false,
        mission_id: (engineRes.parsed?.mission_id as string | undefined) ?? missionId,
        pid: pid ?? null,
        workspace,
        run_dir: (engineRes.parsed?.run_dir as string | undefined) ?? runDir,
        brief_file: briefPath,
        lock_engaged: lockEngaged,
        watcher_script: resolve(paths.pluginRoot, "skills", "triad", "scripts", "watch_outbox.mjs"),
        engine_invoked: engineRes.engine_invoked,
        engine_status: engineRes.engine_invoked
          ? engineRes.ok
            ? "started"
            : `error: ${engineRes.stderr || engineRes.stdout}`
          : `engine_not_found_at_${paths.engineBinPath}`,
      };

      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    }

    if (name === "triad_submit_event_result") {
      const runDir = resolve(String(args.run_dir ?? ""));
      const eventId = String(args.event_id ?? "").trim();
      const resultObj =
        args.result && typeof args.result === "object"
          ? (args.result as Record<string, unknown>)
          : { value: args.result };

      if (!eventId) {
        throw new Error("event_id is required.");
      }

      const resFile = resolve(runDir, "events", "inbox", `${eventId}.res.json`);
      atomicWriteJson(resFile, {
        event_id: eventId,
        submitted_at: new Date().toISOString(),
        result: resultObj,
      });

      const engineRes = await invokeEngineCli(
        paths.engineBinPath,
        ["reply-event", "--run-dir", runDir, "--event-id", eventId, "--file", resFile],
        20000
      );

      const payload = {
        ok: engineRes.engine_invoked ? engineRes.ok : true,
        event_id: eventId,
        inbox_file: resFile,
        engine_invoked: engineRes.engine_invoked,
        engine_output: engineRes.parsed ?? (engineRes.stdout || null),
      };

      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    }

    if (name === "triad_intervene" || name === "app_control_mission") {
      const action = String(args.action ?? "") as
        | "pause"
        | "resume"
        | "abort"
        | "inject"
        | "adopt_ratchet";
      const result = await executeIntervention({
        workspace: typeof args.workspace === "string" ? args.workspace : undefined,
        mission_id: typeof args.mission_id === "string" ? args.mission_id : undefined,
        run_dir: typeof args.run_dir === "string" ? args.run_dir : undefined,
        action,
        note: typeof args.note === "string" ? args.note : undefined,
        ratchet_target:
          typeof args.ratchet_target === "string" ? args.ratchet_target : undefined,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      };
    }

    if (name === "triad_get_report") {
      const ctx = resolveRunContext(paths.dataDir, {
        workspace: typeof args.workspace === "string" ? args.workspace : undefined,
        run_dir: typeof args.run_dir === "string" ? args.run_dir : undefined,
      });
      if (!ctx.runDir || !ctx.workspace) {
        throw new Error("No Triad Swarm mission run directory found.");
      }

      const releaseLock = args.release_lock !== false;
      const engineRes = await invokeEngineCli(
        paths.engineBinPath,
        ["report", "--run-dir", ctx.runDir, "--json"],
        20000
      );

      const snap = buildBoardPollSnapshot(paths, { run_dir: ctx.runDir, tail: 50 });

      // Mark any MISSION_COMPLETE outbox events acknowledged
      for (const ev of snap.pending_events) {
        if (ev.type === "MISSION_COMPLETE") {
          const ackPath = resolve(ctx.runDir, "events", "inbox", `${ev.event_id}.ack.json`);
          atomicWriteJson(ackPath, { event_id: ev.event_id, ack_at: new Date().toISOString() });
        }
      }

      let lockReleased = false;
      if (releaseLock) {
        lockReleased = clearActiveLock(ctx.workspace, ctx.missionId ?? undefined);
      }

      const reportPayload: Record<string, unknown> = engineRes.parsed
        ? {
            source: "triad-engine",
            lock_released: lockReleased,
            ...engineRes.parsed,
          }
        : {
            source: "state-bus-synthesis",
            mission_id: ctx.missionId,
            workspace: ctx.workspace,
            run_dir: ctx.runDir,
            lock_released: lockReleased,
            headline: snap.view?.headline ?? snap.members_state?.title ?? ctx.missionId,
            tier: snap.view?.tier ?? snap.members_state?.tier ?? "M",
            phase: snap.view?.phase ?? snap.members_state?.phase,
            workstreams: snap.view?.workstreams ?? [],
            proposals_synthesis: snap.view?.proposals?.synthesis ?? null,
            blind_reviews: snap.view?.reviews ?? null,
            ratchet: snap.view?.ratchet ?? null,
            completed_slices: snap.beads?.completed_slices ?? [],
            frozen_contracts: snap.beads?.frozen_contracts ?? [],
            recent_posts: snap.messages.slice(-10),
          };

      return {
        content: [{ type: "text", text: JSON.stringify(reportPayload, null, 2) }],
        structuredContent: reportPayload,
      };
    }

    if (name === "triad_doctor") {
      const probe = typeof args.probe === "boolean" ? args.probe : true;
      const doc = await runTriadDoctor(paths.engineBinPath, { probe });
      return {
        content: [{ type: "text", text: JSON.stringify(doc, null, 2) }],
        structuredContent: doc,
      };
    }

    if (name === "triad_board_post" || name === "app_board_post") {
      const ctx = resolveRunContext(paths.dataDir, {
        workspace: typeof args.workspace === "string" ? args.workspace : undefined,
        mission_id: typeof args.mission_id === "string" ? args.mission_id : undefined,
        run_dir: typeof args.run_dir === "string" ? args.run_dir : undefined,
      });
      if (!ctx.runDir) {
        throw new Error("No active Triad Swarm mission found to post to.");
      }
      const poster =
        name === "app_board_post"
          ? "user"
          : typeof args.agent === "string" && args.agent.trim()
            ? args.agent.trim()
            : "gemini-liaison";
      const text = String(args.text ?? "").trim();
      if (!text) throw new Error("text is required.");
      const channel =
        typeof args.channel === "string" && args.channel.trim()
          ? args.channel.trim().replace(/^#/, "")
          : "main";

      const cliArgs = [
        "board",
        "--run-dir",
        ctx.runDir,
        "--op",
        "post",
        "--agent",
        poster,
        "--channel",
        channel,
        "--text",
        text,
      ];
      if (ctx.workspace) cliArgs.push("--workspace", ctx.workspace);
      const engineRes = await invokeEngineCli(paths.engineBinPath, cliArgs, 15000);

      let payload: Record<string, unknown>;
      if (engineRes.engine_invoked) {
        if (!engineRes.ok) {
          throw new Error(
            (engineRes.parsed?.error as string | undefined) ||
              engineRes.stderr ||
              "triad-engine board post failed"
          );
        }
        payload = (engineRes.parsed ?? { ok: true }) as Record<string, unknown>;
      } else {
        const msg = appendBoardMessage(ctx.runDir, {
          agent: poster,
          role: poster === "user" ? "human" : "liaison",
          model: poster === "user" ? "human" : "host",
          text,
          mentions: [],
          refs: [],
          channel,
          kind: "post",
        });
        payload = { ok: true, message: msg, woke_members: [] };
      }

      if (typeof args.event_id === "string" && args.event_id.trim()) {
        const ackPath = resolve(ctx.runDir, "events", "inbox", `${args.event_id.trim()}.ack.json`);
        atomicWriteJson(ackPath, { event_id: args.event_id.trim(), ack_at: new Date().toISOString() });
      }

      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    }

    if (name === "triad_board_read") {
      const ctx = resolveRunContext(paths.dataDir, {
        workspace: typeof args.workspace === "string" ? args.workspace : undefined,
        run_dir: typeof args.run_dir === "string" ? args.run_dir : undefined,
      });
      if (!ctx.runDir) {
        throw new Error("No active Triad Swarm mission found to read.");
      }
      const reader =
        typeof args.agent === "string" && args.agent.trim() ? args.agent.trim() : "gemini-liaison";
      const cliArgs = ["board", "--run-dir", ctx.runDir, "--op", "read", "--agent", reader];
      if (typeof args.since_seq === "number") cliArgs.push("--since-seq", String(args.since_seq));
      if (typeof args.channel === "string" && args.channel.trim()) {
        cliArgs.push("--channel", args.channel.trim().replace(/^#/, ""));
      }
      if (args.unread_only === true) cliArgs.push("--unread-only");
      if (typeof args.limit === "number") cliArgs.push("--limit", String(args.limit));

      const engineRes = await invokeEngineCli(paths.engineBinPath, cliArgs, 15000);
      if (!engineRes.ok) {
        throw new Error(
          (engineRes.parsed?.error as string | undefined) ||
            engineRes.stderr ||
            "triad-engine board read failed"
        );
      }
      const payload = (engineRes.parsed ?? { ok: true }) as Record<string, unknown>;
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    }

    if (name === "triad_swarm_manage" || name === "app_manage_swarm") {
      const caller = name === "app_manage_swarm" ? "user" : "gemini-liaison";
      const payload = await executeSwarmManage(caller, args);
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    }

    if (name === "app_load_media") {
      const ctx = resolveRunContext(paths.dataDir, {
        workspace: typeof args.workspace === "string" ? args.workspace : undefined,
        run_dir: typeof args.run_dir === "string" ? args.run_dir : undefined,
      });
      const media = loadSafeMediaDataUrl({
        workspace: ctx.workspace,
        runDir: ctx.runDir,
        mediaPath: String(args.path ?? ""),
      });
      return {
        content: [{ type: "text", text: `Loaded media (${media.byte_length} bytes)` }],
        structuredContent: media,
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: "text", text: `Error in ${name}: ${message}` }],
    };
  }
});

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`Fatal agy-server startup error: ${String(err)}\n`);
  process.exit(1);
});
