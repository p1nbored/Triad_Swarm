import { resolveModel, EFFORT_LEVELS, type EngineConfig } from "./config";
import { BoardStore, readMembersDoc, wireMessage } from "./board_store";
import { computeMemberBoardView, effectiveChannels } from "./channels";
import { boardPost, boardRead, boardWait, swarmManage, waitForRetirement, type Manage } from "./swarm_ops";
import { EXTERNAL_COORDINATOR, externalLead } from "./lead";
import { writePlan } from "./plan";
import type { MembersDoc } from "./types";

export type Field = {
  type: string;
  description?: string;
  enum?: readonly string[];
  minimum?: number;
  items?: Field;
  properties?: Record<string, Field>;
  required?: string[];
  additionalProperties?: false | Field;
  default?: number | boolean | string;
};
const text = (description: string): Field => ({ type: "string", description });
const integer = (description: string, minimum = 0): Field => ({ type: "integer", minimum, description });
const choice = (values: readonly string[], description: string): Field => ({
  ...text(description),
  enum: values,
});
const array = (items: Field, description: string): Field => ({ type: "array", items, description });
const object = (properties: Record<string, Field>, description: string): Field => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
  description,
});
const plan = object(
  {
    goal: object({ title: text("Short goal."), line: text("One-line summary.") }, "Overview goal."),
    tasks: {
      type: "object",
      additionalProperties: text("Assignment."),
      description: "Map each active worker name to its task. Omit coordinators and observers.",
    },
    threads: array(
      object(
        {
          id: text("Unique thread ID."),
          title: text("Thread title."),
          goal: text("Thread goal."),
          tasks: array(text("Worker name."), "Nonempty list of assigned worker names."),
        },
        "Work thread.",
      ),
      "Up to six threads. Include each task exactly once. Use [] and tasks {} when there are no workers.",
    ),
  },
  "For action plan, replace the Overview plan (64 KiB maximum).",
);
export const ADD_ROLES = ["worker", "coordinator"] as const;
const bool = (description: string): Field => ({ type: "boolean", description });
const effort = choice(EFFORT_LEVELS, "Override the preset's reasoning effort.");
function tool(
  name: string,
  description: string,
  properties: Record<string, Field>,
  required: string[] = [],
  readOnlyHint = false,
) {
  return {
    name,
    description,
    annotations: { readOnlyHint, destructiveHint: name === "swarm", openWorldHint: false },
    inputSchema: { type: "object", properties, required, additionalProperties: false },
  };
}
export const targeting = {
  workspace_dir: text("Explicit project root for a local run."),
  swarm_dir: text("Pass the run's board directory on every coordinator call, especially on shared hosts."),
};
export function toolsFor(host = false, lead = false) {
  const coordinating = host || lead;
  // Worker MCP servers are already locked to one run and must never accept
  // another board path. Only the host transport multiplexes runs.
  const board: Record<string, Field> = host ? { swarm_dir: targeting.swarm_dir } : {};
  return [
    tool(
      "post_message",
      "Post to the shared board as yourself. Use @name, numbered group @prefix, @all or @#channel to wake members. Cite #seq. Posting does not subscribe you.",
      {
        ...board,
        text: text("Message, up to 65,536 UTF-8 bytes."),
        channel: text("Active channel without #. Defaults to the first active home channel, then main."),
      },
      ["text"],
    ),
    tool(
      "read_board",
      "Read the newest page in chronological order or page forward after since. Read through the last received seq before waiting. status returns a live Markdown table.",
      {
        ...board,
        limit: { ...integer("Page size.", 1), default: 20 },
        since: integer("Exclusive sequence number. Use 0 to start at the beginning."),
        seqs: array(
          integer("Post sequence.", 1),
          "Only these posts, skipping missing seqs. Ignores channel, since and limit.",
        ),
        status: bool("Show live worker state, parked cursor, last read and last post."),
        channel: text("One channel including unsubscribed history, or * for all. Defaults to your view."),
      },
      [],
      true,
    ),
    tool(
      "swarm_wait",
      "End this turn immediately and wait for a relevant board post. Pass the highest seq actually read. An unseen mention blocks parking. Do not poll. Send any post_message in the same turn before waiting. Ending a turn that answers the user already parks you without swarm_wait.",
      {
        ...board,
        since: integer("Highest sequence actually read."),
        mentions_only: {
          ...bool("Wake on mentions only. Use false to wake on any visible post."),
          default: true,
        },
      },
      ["since"],
      true,
    ),
    tool(
      "swarm",
      "Manage this swarm only for an explicit request or an active swarm. Never start or inspect a swarm unprompted. Check status first. Add fresh workers with a public brief or fork history. Reuse warm waiting members. Mention stopped members to revive them. Switch waiting peers or yourself on quota or user request. Kill deletes isolated copies and permanently retires worker names. Only the host can reappoint the fixed @" + EXTERNAL_COORDINATOR + " coordinator after retirement. Land changes first. Never use kill as a pause or kill + add in place of model. " +
        (coordinating
          ? "Manage all workers, observers, title and Overview plan. Only the host may appoint or retire the external coordinator. @coordinator stays the host relay."
          : "Workers manage only their own helpers."),
      {
        action: choice(
          [
            "status",
            "models",
            "add",
            "model",
            "kill",
            "channel",
            ...(coordinating ? ["title", "plan"] : []),
            ...(host ? ["doctor", "new", "close"] : []),
          ],
          coordinating
            ? "Manage the team, models, title, plan or channels."
            : "Manage workers, models or channels.",
        ),
        name: text("Member or numbered group. Defaults to self for model and subscriptions."),
        model: text("Configured model or preset. Inherit the caller's preset unless specified."),
        effort,
        reasoning_effort: effort,
        brief: text("Public scope, exclusions, verification and person to notify."),
        n: integer("Copies named name-1 … name-n. If tasks supplied, counts must agree.", 1),
        tasks: array(text("Assignment."), "One assignment per numbered worker."),
        fork: text(
          "Existing or retired member whose available history to fork. Forking either coordinator uses only public board context.",
        ),
        workspace: {
          ...choice(["inherit", "share", "branch"], "Caller directory, Git worktree, or independent clone."),
          default: "inherit",
        },
        all: bool("Include every configured model, including non-suggested ones."),
        channels: array(
          text("Active channel."),
          "Subscriptions for new workers. First active channel is home.",
        ),
        op: choice(["create", "archive", "subscribe", "unsubscribe", "list"], "Channel operation."),
        channel: text("Channel without #."),
        topic: text("Channel topic, one line up to 1024 bytes without mentions."),
        ...(coordinating ? { title: text("Short swarm title."), plan } : {}),
        ...(host
          ? {
              role: choice(
                ADD_ROLES,
                "Add only. Default worker. For coordinator, omit name (fixed @" + EXTERNAL_COORDINATOR +
                  "), use a single brief and omit tasks. Only the host may retire it by exact name.",
              ),
              probe: bool("Doctor only. False checks subscriptions without inference."),
              ...targeting,
            }
          : {}),
      },
      ["action"],
    ),
  ];
}

function fieldValid(f: Field, v: unknown): boolean {
  if (f.enum) return typeof v === "string" && f.enum.includes(v);
  if (f.type === "integer") return Number.isSafeInteger(v) && Number(v) >= (f.minimum ?? 0);
  if (f.type === "array") return Array.isArray(v) && v.every((item) => fieldValid(f.items!, item));
  if (f.type === "object") {
    if (!v || typeof v !== "object" || Array.isArray(v)) return false;
    if (f.required?.some((k) => !Object.hasOwn(v, k))) return false;
    return Object.entries(v).every(([key, value]) => {
      const field =
        f.properties && Object.hasOwn(f.properties, key) ? f.properties[key] : f.additionalProperties;
      return !!field && fieldValid(field, value);
    });
  }
  return typeof v === f.type;
}
export function validateTool(name: string, args: Record<string, unknown>, host = false, lead = false) {
  const tool = toolsFor(host, lead).find((x) => x.name === name);
  if (!tool) throw Error("Unknown tool " + name);
  const { properties, required } = tool.inputSchema;
  if (name === "swarm") {
    if (Object.hasOwn(args, "role") && args.action !== "add") throw Error("Role is only valid for add");
    if (args.role === "coordinator" && args.name !== undefined && args.name !== EXTERNAL_COORDINATOR)
      throw Error("Coordinator name must be " + EXTERNAL_COORDINATOR);
    if (Object.hasOwn(args, "plan") !== (args.action === "plan"))
      throw Error("Use action plan with a plan object");
  }
  for (const key of required) if (!Object.hasOwn(args, key)) throw Error("Missing " + key);
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key) || !fieldValid(properties[key], value)) throw Error("Invalid " + key);
  }
}
export function models(cfg: EngineConfig, all = false) {
  const entries = Object.entries(cfg.models);
  const note =
    "Preset names select a subscription model and effort. Default: " +
    cfg.default_model +
    ". Quota is provider-reported when available.";
  return all
    ? {
        models: entries.map(([k]) => k),
        display_names: Object.fromEntries(entries.map(([n, s]) => [n, s.display_name])),
      }
    : {
        suggested: entries
          .filter(([, m]) => m.suggested)
          .map(([name, m]) => ({
            name,
            display_name: m.display_name,
            notes: [m.runtime, m.slug, m.reasoning_effort].join(" "),
          })),
        note,
      };
}
function channelList(d: MembersDoc) {
  return d.channels.map((c) => ({
    name: c.name,
    topic: c.topic || undefined,
    created_by: c.created_by,
    archived: c.archived || undefined,
    members: Object.values(d.members).filter((m) => !m.killed && m.channels?.includes(c.name)).length,
  }));
}
export function status(dir: string, cfg: EngineConfig) {
  const d = readMembersDoc(dir);
  const rows = new BoardStore(dir).readAll();
  const tail = rows.slice(-200);
  const lastPost = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!row.control && row.kind !== "control") lastPost.set(row.agent, row);
  const members = Object.entries(d.members).map(([name, m]) => {
    const last = lastPost.get(name);
    return {
      name,
      role: m.role,
      provider: m.provider,
      model: m.model,
      model_alias: m.model_alias,
      reasoning_effort: m.reasoning_effort,
      model_display_name:
        m.model_alias && Object.hasOwn(cfg.models, m.model_alias)
          ? resolveModel(cfg, m.model_alias, undefined, m.reasoning_effort).spec.display_name
          : undefined,
      state: m.status,
      killed: !!m.killed,
      wake_mode: m.wake_mode,
      wait_since: m.wait_since_seq,
      park_blocked_seq: m.last_park_blocked_seq,
      last_read_seq: m.last_read_seq,
      last_post_seq: last?.seq,
      last_post_time: last?.time,
      workspace: m.worktree_path ?? undefined,
      channels: effectiveChannels(m.role, m.channels, name),
      unread: computeMemberBoardView(name, m, rows).unreadCount,
    };
  });
  return {
    external_coordinator: externalLead(d) ?? null,
    title: d.title,
    board: dir,
    swarm: d.swarm_id,
    head: rows.at(-1)?.seq ?? 0,
    tail_from_seq: tail[0]?.seq ?? 0,
    members,
    channels: channelList(d),
  };
}
function statusTable(dir: string, cfg: EngineConfig) {
  const s = status(dir, cfg);
  const live = s.members.filter((m) => !m.killed);
  return [
    "head #" +
      s.head +
      " · tail_from_seq #" +
      s.tail_from_seq +
      " · " +
      (s.members.length - live.length) +
      " killed omitted",
    s.external_coordinator
      ? "Coordinator: @" + s.external_coordinator + " · Host relay: @coordinator"
      : "Coordinator: @coordinator",
    "| member | role | state | parked on | read | last post | park blocked | channels | unread |",
    "|---|---|---|---|---|---|---|---|---|",
    ...live.map(
      (m) =>
        "| " +
        [
          m.name,
          s.external_coordinator && m.name === "coordinator" ? "relay" : m.role,
          m.state,
          m.state === "working" ? "—" : (m.wake_mode ?? "mentions") + " after #" + (m.wait_since ?? 0),
          "#" + m.last_read_seq,
          m.last_post_seq ? "#" + m.last_post_seq + " " + m.last_post_time : "—",
          m.park_blocked_seq ? "#" + m.park_blocked_seq : "—",
          m.channels.join(", "),
          m.unread,
        ].join(" | ") +
        " |",
    ),
  ].join("\n");
}
export async function nativeCall(
  opts: {
    swarmDir: string;
    agent: string;
    cfg: EngineConfig;
    host?: boolean;
    onWakeNeeded?: () => Promise<unknown>;
  },
  name: string,
  args: Record<string, unknown>,
) {
  const { swarmDir, agent, cfg } = opts;
  const roster = readMembersDoc(swarmDir);
  if (
    !Object.hasOwn(roster.members, agent) ||
    roster.members[agent].killed ||
    roster.members[agent].status === "killed"
  )
    throw Error("Unknown or killed caller");
  if (!!opts.host !== (agent === "coordinator")) throw Error("Invalid host identity");
  if (!opts.host && roster.members[agent].parked_turn) throw Error("Turn ended by swarm_wait");
  validateTool(name, args, opts.host, externalLead(roster) === agent);
  if (name === "post_message") {
    const r = boardPost({
      swarmDir,
      agent,
      text: args.text as string,
      channel: args.channel as string | undefined,
    });
    if (r.woke_members.length) await opts.onWakeNeeded?.();
    return {
      status: "posted",
      seq: r.message.seq,
      channel: r.message.channel,
      warnings: r.warnings.length ? r.warnings : undefined,
    };
  }
  if (name === "read_board") {
    if (args.status) return statusTable(swarmDir, cfg);
    const r = boardRead({
      swarmDir,
      agent,
      limit: args.limit as number,
      sinceSeq: args.since as number,
      seqs: args.seqs as number[],
      channel: args.channel as string,
    });
    return { messages: r.messages.map(wireMessage), head: r.head_seq, note: r.note };
  }
  if (name === "swarm_wait") {
    const mode = args.mentions_only === false ? "anything" : "mentions";
    const w = await boardWait({
      swarmDir,
      agent,
      sinceSeq: args.since as number,
      wakeMode: mode,
      park: true,
    });
    if (!w.ok) throw Error("Cannot park in closed swarm");
    if (w.woke) return "New board messages. Read through #" + w.head_seq + " before waiting.";
    return (
      "Waiting for " + (mode === "mentions" ? "mentions" : "any post") + " posted after #" + args.since + "."
    );
  }
  if (args.action === "models") return models(cfg, !!args.all);
  if (args.action === "status") return status(swarmDir, cfg);
  if (args.action === "plan") return writePlan(swarmDir, args.plan, agent);
  const r = swarmManage({ ...args, swarmDir, cfg, caller: agent } as Manage);
  if (r.action === "add" || r.action === "model") await opts.onWakeNeeded?.();
  switch (r.action) {
    case "title":
      return { status: "titled", title: r.title };
    case "model":
      return { status: "switched", name: r.member, model: r.model, model_display_name: r.display_name };
    case "kill":
      await waitForRetirement(swarmDir, r.names);
      return r.names.length === 1
        ? { status: "killed", name: r.names[0] }
        : { status: "killed", names: r.names };
    case "add": {
      const d = readMembersDoc(swarmDir);
      const ids = r.added.map((n) => d.members[n].conversation_id);
      const paths = r.added.map((n) => d.members[n].worktree_path);
      const note =
        "Brief #" +
        r.posts[0] +
        " in #" +
        r.channel +
        ". " +
        (r.workspace_mode !== "inherit" ? "Land isolated edits before kill. " : "") +
        (args.fork ? "History may be limited to public board or transcript excerpts. " : "") +
        (r.role === "coordinator"
          ? "Send team updates to @" + EXTERNAL_COORDINATOR + ". @coordinator remains the host relay."
          : "Follow up by name.");
      return {
        status: "added",
        role: r.role,
        model: r.model,
        model_display_name: r.display_name,
        note,
        ...(r.added.length === 1
          ? { name: r.added[0], conversation_id: ids[0], workspace: paths[0] }
          : { names: r.added, conversation_ids: ids, workspaces: paths }),
      };
    }
    case "channel": {
      if (r.op === "list")
        return {
          channels: channelList(readMembersDoc(swarmDir)),
          note: "main is implicit. Counts include explicit subscribers.",
        };
      if (!r.seq) return { status: "unchanged", channel: r.channel };
      return {
        status: r.op + "d",
        channel: r.channel,
        seq: r.seq,
        note: "Posting does not change subscriptions.",
      };
    }
    default:
      throw Error("Unsupported action");
  }
}
