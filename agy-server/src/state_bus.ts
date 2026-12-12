import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import { BoardStore, readMembersDoc, readOverviewDoc, readTranscript } from "../../engine/src/board_store";
import { computeMemberBoardView, effectiveChannels } from "../../engine/src/channels";
import { atomicWriteJson, withFileLock, readJson, isPidAlive } from "../../engine/src/fsx";
import type { MembersDoc } from "../../engine/src/types";
import type { EngineConfig } from "../../engine/src/config";
import type { SwarmSummaryEntry, SwarmPollSnapshot } from "./types";

export function resolveServerPaths(argv: string[]) {
  const flag = (name: string) => {
    const prefix = "--" + name + "=";
    return argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
  };
  const path = (...values: (string | undefined)[]) => resolve(values.find((v) => v && !v.includes("${"))!);
  const env = process.env;
  const pluginRoot = path(
    flag("plugin-root"),
    env.SWARM_PLUGIN_ROOT,
    env.TRIAD_PLUGIN_ROOT,
    env.PLUGIN_ROOT,
    resolve(__dirname, "../.."),
  );
  const dataDir = path(
    flag("data-dir"),
    env.SWARM_PLUGIN_DATA,
    env.TRIAD_PLUGIN_DATA,
    env.PLUGIN_DATA,
    join(homedir(), ".gemini/antigravity/triad-swarm-data"),
  );
  mkdirSync(dataDir, { recursive: true });
  return {
    pluginRoot,
    dataDir,
    uiHtmlPath: path(env.SWARM_UI_HTML, env.TRIAD_UI_HTML, join(pluginRoot, "ui/dist/board.html")),
    engineBinPath: join(pluginRoot, "engine/bin/swarm-engine"),
    watcher_script: join(pluginRoot, "skills/triad/scripts/watch_board.mjs"),
  };
}
export type ServerPaths = ReturnType<typeof resolveServerPaths>;
export interface Target {
  workspace_dir?: string;
  swarm_id?: string;
  swarm_dir?: string;
}
interface Registry {
  last_workspace?: string;
  last_swarm_dir?: string;
  last_swarm_id?: string;
  swarms: SwarmSummaryEntry[];
}
function registry(paths: ServerPaths): Registry {
  return readJson<Registry>(join(paths.dataDir, "active_swarms.json")) ?? { swarms: [] };
}
// Multiple open panes commonly poll the same sessions. Atomic roster replacements
// change the inode, including on filesystems with coarse timestamp precision.
const rosters = new Map<string, { version: string; doc: MembersDoc }>();
function roster(dir: string) {
  const st = statSync(join(dir, "members.json"));
  const version = [st.ino, st.size, st.mtimeMs].join(":");
  const cached = rosters.get(dir);
  if (cached?.version === version) return cached.doc;
  const doc = readMembersDoc(dir);
  if (rosters.size >= 128 && !cached) rosters.delete(rosters.keys().next().value!);
  rosters.set(dir, { version, doc });
  return doc;
}
function summary(dir: string): SwarmSummaryEntry {
  const swarm_dir = realpathSync(dir);
  const { swarm_id, workspace, title, status, created_at, updated_at } = roster(swarm_dir);
  if (basename(dir) !== swarm_id || resolve(realpathSync(workspace), ".swarm", swarm_id) !== swarm_dir)
    throw new Error("Invalid swarm directory: " + dir);
  return { swarm_dir, swarm_id, workspace, title, status, created_at, updated_at };
}
export function remember(paths: ServerPaths, dir: string) {
  const file = join(paths.dataDir, "active_swarms.json");
  withFileLock(file + ".lock", () => {
    const entry = summary(dir);
    const old = registry(paths);
    atomicWriteJson(file, {
      last_workspace: entry.workspace,
      last_swarm_dir: entry.swarm_dir,
      last_swarm_id: entry.swarm_id,
      swarms: [entry, ...old.swarms.filter((s) => s.swarm_dir !== entry.swarm_dir && existsSync(s.swarm_dir))],
    });
  });
}
export function discover(paths: ServerPaths, args: Target) {
  const saved = registry(paths);
  const explicit = args.swarm_dir ? summary(resolve(args.swarm_dir)) : undefined;
  const workspace = args.workspace_dir
    ? realpathSync(args.workspace_dir)
    : (explicit?.workspace ?? saved.last_workspace ?? process.cwd());
  if (explicit && workspace !== explicit.workspace) throw new Error("Swarm belongs to another workspace");
  const parent = join(workspace, ".swarm");
  const swarms: SwarmSummaryEntry[] = [];
  if (existsSync(parent)) {
    for (const ent of readdirSync(parent, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      try {
        swarms.push(summary(join(parent, ent.name)));
      } catch {
        /* incomplete init or removed swarm */
      }
    }
  }
  if (!args.workspace_dir) {
    for (const s of saved.swarms.filter((s) => s.workspace !== workspace)) {
      try {
        swarms.push(summary(s.swarm_dir));
      } catch {
        /* workspace moved */
      }
    }
  }
  swarms.sort((a, b) => b.created_at.localeCompare(a.created_at));
  const selected =
    explicit ??
    (args.swarm_id
      ? swarms.find((s) => s.swarm_id === args.swarm_id)
      : (!args.workspace_dir && swarms.find((s) => s.swarm_dir === saved.last_swarm_dir)) || swarms[0]);
  if (args.swarm_id && args.swarm_id !== selected?.swarm_id) throw new Error("Unknown swarm: " + args.swarm_id);
  return { workspace: selected?.workspace ?? workspace, selected, swarms };
}
export function modelCatalog(paths: ServerPaths, all = true) {
  const file = process.env.SWARM_MODELS_FILE || join(paths.pluginRoot, "models.json");
  const cfg: EngineConfig = JSON.parse(readFileSync(file, "utf8"));
  return {
    ok: true,
    action: "models",
    default_model: cfg.default_model,
    models: Object.entries(cfg.models)
      .filter(([, m]) => all || m.suggested)
      .map(([alias, m]) => ({ alias, ...m })),
  };
}

export function poll(paths: ServerPaths, args: Target & { since_seq?: number; tail?: number; etag?: string }) {
  const { selected, workspace, swarms } = discover(paths, args);
  const dir = selected?.swarm_dir;
  if (dir && !registry(paths).swarms.some((s) => s.swarm_dir === dir)) remember(paths, dir);
  const metadata = {
    workspace,
    swarm_id: selected?.swarm_id ?? null,
    swarm_dir: dir ?? null,
    status: selected?.status ?? ("idle" as const),
    available_swarms: swarms,
    server_time: new Date().toISOString(),
  };
  const etag = dir
    ? [
        dir,
        ...["members.json", "overview.json", "board.jsonl"].map((f) => {
          const st = statSync(join(dir, f));
          return st.size + ":" + st.mtimeMs;
        }),
      ].join("|")
    : "empty";
  const doc = dir ? roster(dir) : null;
  const daemon_alive = isPidAlive(doc?.daemon_pid);
  if (args.etag === etag) return { ...metadata, etag, not_modified: true, daemon_alive };
  const board = dir ? new BoardStore(dir).readAll() : [];
  const messages =
    args.since_seq !== undefined
      ? board.filter((m) => m.seq > args.since_seq!)
      : board.slice(Math.max(0, board.length - (args.tail ?? board.length)));
  const members = Object.entries(doc?.members ?? {}).map(([name, m]) => ({
    ...m,
    name,
    channels: effectiveChannels(m.role, m.channels, name),
    unread_count: computeMemberBoardView(name, m, board, doc!.channels).unreadCount,
  }));
  return {
    ...metadata,
    etag,
    not_modified: false,
    daemon_alive,
    has_swarm: !!dir,
    is_delta: args.since_seq !== undefined,
    messages,
    head_seq: board.at(-1)?.seq ?? 0,
    total_messages: board.length,
    messages_offset: board.length - messages.length,
    channels: doc?.channels ?? [],
    members_state: doc ? { title: doc.title, channels: doc.channels, members } : null,
    configured_models: modelCatalog(paths).models,
    overview: dir ? readOverviewDoc(dir) : null,
  } satisfies SwarmPollSnapshot;
}
export function transcript(dir: string, member: string, since = 0, limit?: number) {
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(member)) throw new Error("Invalid transcript member");
  const file = join(dir, "transcripts", member + ".jsonl");
  if (existsSync(file) && realpathSync(file) !== file) throw new Error("Unexpected transcript symlink");
  const events = readTranscript(dir, member);
  const total = events.length;
  const offset = since < 0 ? Math.max(0, total + since) : Math.min(total, since);
  return {
    ok: true,
    member,
    total,
    offset,
    events: events.slice(offset, limit === undefined ? total : offset + limit),
  };
}
export function loadSafeMediaDataUrl(s: SwarmSummaryEntry, path: string) {
  if (path.startsWith("file://")) path = fileURLToPath(path);
  const candidate = resolve(s.swarm_dir, path);
  const file = realpathSync(existsSync(candidate) ? candidate : resolve(s.workspace, path));
  if (![s.workspace, s.swarm_dir].some((root) => file.startsWith(realpathSync(root) + sep)))
    throw new Error("Media outside workspace");
  const mime: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".avif": "image/avif",
    ".svg": "image/svg+xml",
  };
  const type = mime[extname(file).toLowerCase()];
  const stat = statSync(file);
  if (!type || !stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error("Expected a screenshot up to 8 MiB");
  return {
    ok: true,
    mime_type: type,
    data_url: "data:" + type + ";base64," + readFileSync(file).toString("base64"),
  };
}
