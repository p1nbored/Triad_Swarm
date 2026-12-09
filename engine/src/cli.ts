import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { BeadsStore, initialMissionState } from "./beads_state";
import { BoardStore, MembersEmitter, ViewEmitter } from "./board_store";
import { ENGINE_VERSION, loadConfig, type EngineConfig } from "./config";
import { ControlChannel } from "./control";
import { renderDoctor, runDoctor } from "./doctor";
import { atomicWriteJson, ensureDir, isPidAlive, readJson, readText, sleep, tail, truncate } from "./fsx";
import { Mailbox } from "./mailbox";
import { buildReport, workspaceOf, type SupervisorRecord } from "./report";
import { runSupervisor } from "./supervisor";
import { runSwarmMcpStdio } from "./swarm_mcp";
import { swarmManage, swarmPost, swarmRead, swarmWait, type SwarmAction, type SwarmManageInput } from "./swarm_ops";
import type { ChannelControl, MissionBrief, PhaseInfo, Tier, WakeMode, WorkspaceMode } from "./types";
import { GitWorkspace } from "./wave0_worktree";

/**
 * `triad-engine`: the Section 4.3 CLI contract, invoked by agy-server.
 *
 * Every subcommand prints exactly one JSON document on stdout. Failures print
 * `{"ok": false, "error": ...}` and exit non-zero, so the caller never has to
 * scrape stderr.
 */

const USAGE = `triad-engine ${ENGINE_VERSION}

Usage:
  triad-engine doctor [--json] [--no-probe]
  triad-engine start --workspace <path> --mission-file <brief.json> --run-dir <dir>
  triad-engine reply-event --run-dir <dir> --event-id <id> --file <res.json>
  triad-engine intervene --run-dir <dir> --action <pause|resume|abort|inject> [--note <text>]
  triad-engine board --run-dir <dir> --op <post|read|wait|manage> [--agent <name>] [...]
  triad-engine mcp-board --run-dir <dir> [--workspace <path>] --agent <name>
  triad-engine report --run-dir <dir> [--json]

doctor       Verify claude / codex subscription sessions, API key isolation, Git, and model reachability.
start        Spawn the background supervisor for a mission; prints {"mission_id","pid","run_dir"}.
reply-event  Deliver an AGY result (Gemini proposal, browser QA, image, security audit, user decision).
intervene    Pause, resume or abort a mission, or inject a steering note for the Master.
board        Peer-to-peer board post/read/wait and swarm roster/channel management.
mcp-board    Stdio MCP server exposing swarm_post, swarm_read, swarm_wait, and swarm to workers.
report       Print the structured mission digest.`;

class UsageError extends Error {}

interface Parsed {
  command: string;
  flags: Record<string, string | true>;
}

const BOOLEAN_FLAGS = new Set(["json", "no-probe", "help", "version", "unread-only", "park", "all"]);

export function parseArgs(argv: string[]): Parsed {
  const flags: Record<string, string | true> = {};
  let command = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h") flags.help = true;
    else if (arg === "-v" || arg === "-V") flags.version = true;
    else if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
      if (eq > 0) flags[name] = arg.slice(eq + 1);
      else if (BOOLEAN_FLAGS.has(name)) flags[name] = true;
      else {
        const value = argv[i + 1];
        if (value === undefined) throw new UsageError(`--${name} needs a value`);
        flags[name] = value;
        i += 1;
      }
    } else if (!command) command = arg;
    else throw new UsageError(`Unexpected argument "${arg}"`);
  }
  return { command, flags };
}

function need(flags: Parsed["flags"], name: string): string {
  const value = flags[name];
  if (typeof value !== "string" || !value.trim()) throw new UsageError(`--${name} is required`);
  return value;
}

function print(value: unknown, pretty = false): void {
  process.stdout.write(`${JSON.stringify(value, null, pretty ? 2 : undefined)}\n`);
}

// ---------------------------------------------------------------- supervisor process

function supervisorRecord(runDir: string): SupervisorRecord | null {
  return readJson<SupervisorRecord>(join(runDir, "supervisor.json"));
}

function liveSupervisor(runDir: string): number | null {
  const record = supervisorRecord(runDir);
  return record && record.state !== "exited" && isPidAlive(record.pid) ? (record.pid as number) : null;
}

/**
 * Launches the detached supervisor and waits for it to check in. Its output
 * goes to a log file, never to this process's pipes: agy-server waits for
 * those pipes to close before it reads the reply.
 */
async function spawnSupervisor(cfg: EngineConfig, runDir: string, workspace: string): Promise<number> {
  if (!existsSync(cfg.cliBundle)) throw new Error(`Engine bundle not found at ${cfg.cliBundle}; run \`npm run build\` in engine/`);
  const logFile = join(ensureDir(join(runDir, "logs")), "supervisor.out.log");
  const before = existsSync(logFile) ? statSync(logFile).size : 0;
  const out = openSync(logFile, "a");
  let exited: number | null | undefined;
  let child;
  try {
    child = spawn(process.execPath, [cfg.cliBundle, "supervise", "--run-dir", runDir, "--workspace", workspace], {
      cwd: workspace,
      detached: true,
      stdio: ["ignore", out, out],
      env: process.env,
    });
  } finally {
    closeSync(out);
  }
  const launchError = new Promise<Error>((res) => child.once("error", res));
  child.once("exit", (code) => {
    exited = code;
  });
  child.unref();

  const deadline = Date.now() + 8000;
  for (;;) {
    const failed = await Promise.race([launchError, sleep(60).then(() => null)]);
    if (failed) throw new Error(`Could not launch the supervisor: ${failed.message}`);
    const record = supervisorRecord(runDir);
    if (record?.pid === child.pid) return child.pid as number;
    if (exited !== undefined) {
      const output = (readText(logFile) ?? "").slice(before);
      throw new Error(`The supervisor exited during startup (code ${exited}): ${truncate(tail(output.trim(), 600), 600) || "no output"}`);
    }
    if (Date.now() > deadline) return child.pid as number; // still starting; the pid is valid
  }
}

function isAborted(cfg: EngineConfig, runDir: string, objective: string): boolean {
  const control = new ControlChannel(runDir).read().status;
  const state = new BeadsStore(runDir, cfg.schemas).load(objective).status;
  return control === "aborted" || state === "aborted";
}

function isTerminal(cfg: EngineConfig, runDir: string, objective: string): boolean {
  const control = new ControlChannel(runDir).read().status;
  const state = new BeadsStore(runDir, cfg.schemas).load(objective).status;
  return control === "aborted" || control === "completed" || state === "aborted" || state === "completed";
}

/**
 * Makes sure something is driving a non-terminal mission (or a completed
 * mission receiving interactive post-completion board wakeups when
 * `allowCompleted` is true). A supervisor that is parking is waited out and
 * then replaced, so a reply that lands in that window is never lost.
 */
async function ensureSupervisor(
  cfg: EngineConfig,
  runDir: string,
  workspace: string,
  objective: string,
  opts?: { allowCompleted?: boolean }
): Promise<{ pid: number | null; respawned: boolean }> {
  if (opts?.allowCompleted ? isAborted(cfg, runDir, objective) : isTerminal(cfg, runDir, objective)) {
    return { pid: liveSupervisor(runDir), respawned: false };
  }
  // A mission that `start` never launched is not this command's to launch.
  if (!supervisorRecord(runDir)) return { pid: null, respawned: false };
  const deadline = Date.now() + 4000;
  for (;;) {
    const record = supervisorRecord(runDir);
    const alive = isPidAlive(record?.pid);
    if (alive && record?.state !== "exited" && record?.state !== "parking") return { pid: record?.pid ?? null, respawned: false };
    if (!alive || Date.now() > deadline) break;
    await sleep(80);
  }
  return { pid: await spawnSupervisor(cfg, runDir, workspace), respawned: true };
}

function loadRun(cfg: EngineConfig, runDirInput: string): { runDir: string; brief: MissionBrief; missionId: string; workspace: string } {
  const runDir = resolve(runDirInput);
  const brief = readJson<MissionBrief>(join(runDir, "brief.json"));
  if (!brief) throw new Error(`No mission found at ${runDir} (brief.json is missing)`);
  cfg.schemas.assert("mission_brief", brief);
  const workspace = workspaceOf(runDir, brief, supervisorRecord(runDir));
  if (!workspace) throw new Error(`Cannot determine the workspace for ${runDir}; brief.json has no "workspace"`);
  return { runDir, brief, missionId: brief.mission_id ?? basename(runDir), workspace };
}

// ---------------------------------------------------------------- subcommands

async function cmdDoctor(flags: Parsed["flags"]): Promise<number> {
  const report = await runDoctor(loadConfig(), { probe: flags["no-probe"] !== true });
  if (flags.json) print(report, true);
  else process.stdout.write(`${renderDoctor(report)}\n`);
  return report.ok ? 0 : 1;
}

async function cmdStart(flags: Parsed["flags"]): Promise<number> {
  const cfg = loadConfig();
  const workspace = resolve(need(flags, "workspace"));
  const missionFile = resolve(need(flags, "mission-file"));
  const runDir = resolve(need(flags, "run-dir"));

  const raw = readJson<MissionBrief>(missionFile);
  if (!raw) throw new Error(`Mission file is missing or is not valid JSON: ${missionFile}`);
  const brief = cfg.schemas.assert<MissionBrief>("mission_brief", raw);
  const missionId = brief.mission_id ?? basename(runDir);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(missionId)) throw new Error(`"${missionId}" is not a usable mission id (letters, digits, ".", "_" and "-")`);
  new GitWorkspace(workspace, missionId, cfg.models.worktree.commit_author).assertRepo();

  ensureDir(runDir);
  const running = liveSupervisor(runDir);
  if (running) {
    print({ mission_id: missionId, pid: running, run_dir: runDir, already_running: true });
    return 0;
  }

  const briefFile = join(runDir, "brief.json");
  if (missionFile !== briefFile || !brief.mission_id || !brief.workspace) {
    atomicWriteJson(briefFile, { ...brief, mission_id: missionId, workspace });
  }
  if (isTerminal(cfg, runDir, brief.objective)) throw new Error(`Mission ${missionId} has already finished; start a new mission with a fresh --run-dir`);

  // agy-server bootstraps these files itself; fill in whatever is missing so
  // the bus is complete the moment this command returns.
  const tier: Tier = brief.tier ?? "M";
  const phase: PhaseInfo = { index: 1, total: tier === "S" ? 2 : 4, label: "Adaptive Triage" };
  const beads = new BeadsStore(runDir, cfg.schemas);
  if (!beads.exists()) beads.save({ ...initialMissionState(brief.objective), mission_id: missionId, title: brief.title });
  new Mailbox(runDir, missionId, cfg.schemas);
  if (!existsSync(join(runDir, "members.json"))) new MembersEmitter(runDir, { title: brief.title, tier, phase }).flushNow();
  if (!existsSync(join(runDir, "view.json"))) {
    new ViewEmitter(runDir, { headline: brief.title, summary: brief.objective, tier, phase }, cfg.models.context_budget.view_max_bytes).flushNow();
  }
  const board = new BoardStore(runDir);
  if (board.headSeq() === 0) {
    board.append({ agent: "system", role: "system", model: "triad-engine", kind: "system", text: `Mission "${brief.title}" accepted by triad-engine ${ENGINE_VERSION}.` });
  }
  const control = new ControlChannel(runDir);
  if (!control.read().status) control.write({ status: "running", mission_id: missionId });

  const pid = await spawnSupervisor(cfg, runDir, workspace);
  print({ mission_id: missionId, pid, run_dir: runDir });
  return 0;
}

async function cmdReplyEvent(flags: Parsed["flags"]): Promise<number> {
  const cfg = loadConfig();
  const runDirArg = need(flags, "run-dir");
  const eventId = need(flags, "event-id");
  const file = need(flags, "file");
  const run = loadRun(cfg, runDirArg);
  const mailbox = new Mailbox(run.runDir, run.missionId, cfg.schemas);
  const delivered = mailbox.deliver(eventId, file);
  // Only a parked or dead supervisor needs waking, and only for a reply something asked for.
  const supervisor = delivered.request
    ? await ensureSupervisor(cfg, run.runDir, run.workspace, run.brief.objective)
    : { pid: liveSupervisor(run.runDir), respawned: false };
  print({
    ok: true,
    mission_id: run.missionId,
    event_id: eventId,
    type: delivered.request?.type ?? null,
    matched_request: delivered.request !== null,
    inbox_file: delivered.inboxFile,
    supervisor,
    ...(delivered.request ? {} : { warning: `No outbox request has the id "${eventId}". The reply was filed, but nothing is waiting for it.` }),
  });
  return 0;
}

const ACTIONS = ["pause", "resume", "abort", "inject"] as const;
type Action = (typeof ACTIONS)[number];

async function cmdIntervene(flags: Parsed["flags"]): Promise<number> {
  const cfg = loadConfig();
  const runDirArg = need(flags, "run-dir");
  const action = need(flags, "action") as Action;
  if (!ACTIONS.includes(action)) throw new UsageError(`--action must be one of ${ACTIONS.join(", ")}`);
  const note = typeof flags.note === "string" ? flags.note.trim() : "";
  if (action === "inject" && !note) throw new UsageError("--action inject needs --note <text>");
  const run = loadRun(cfg, runDirArg);

  const control = new ControlChannel(run.runDir);
  const board = new BoardStore(run.runDir);
  const beads = new BeadsStore(run.runDir, cfg.schemas);
  const current = control.read().status ?? "running";
  const finished = isTerminal(cfg, run.runDir, run.brief.objective);
  if (finished && action !== "inject") throw new Error(`Mission ${run.missionId} has already ${current === "aborted" ? "been aborted" : "finished"}; "${action}" has nothing to act on`);

  let seq: number;
  let supervisor: { pid: number | null; respawned: boolean } = { pid: liveSupervisor(run.runDir), respawned: false };
  const suffix = note ? `: ${truncate(note, 500)}` : ".";

  if (action === "inject") {
    // A human post: defaults to @fable-master unless already addressing a specific @member / @#channel / @all.
    const hasMention = /(?:^|[^\w@/])@(?:[A-Za-z0-9#][\w-]*)/.test(note);
    const formatted = hasMention ? note : `@fable-master ${note}`;
    const posted = swarmPost({ runDir: run.runDir, agent: "user", role: "operator", model: "human", text: formatted, kind: "post" });
    seq = posted.message.seq;
    control.write({ last_action: "inject", last_note: note });
    if (current !== "aborted" && posted.woke_members.length > 0) {
      supervisor = await ensureSupervisor(cfg, run.runDir, run.workspace, run.brief.objective, { allowCompleted: true });
    }
  } else if (action === "pause") {
    control.write({ status: "paused", last_action: "pause", last_note: note || null });
    seq = board.append({ agent: "system", role: "system", model: "triad-engine", kind: "control", text: `Operator paused the mission${suffix} No new agent or gate starts; in-flight work finishes.` }).seq;
  } else if (action === "resume") {
    control.write({ status: "running", last_action: "resume", last_note: note || null });
    seq = board.append({ agent: "system", role: "system", model: "triad-engine", kind: "control", text: `Operator resumed the mission${suffix}` }).seq;
    supervisor = await ensureSupervisor(cfg, run.runDir, run.workspace, run.brief.objective);
  } else {
    control.write({ status: "aborted", last_action: "abort", last_note: note || null });
    seq = board.append({ agent: "system", role: "system", model: "triad-engine", kind: "control", text: `Operator aborted the mission${suffix} All agent processes are being stopped.` }).seq;
    if (!supervisor.pid) {
      // Nothing is running to notice the abort, so record it on the card here.
      beads.save({ ...beads.load(run.brief.objective), status: "aborted" });
    }
  }

  print({
    ok: true,
    mission_id: run.missionId,
    action,
    status: control.read().status ?? "running",
    note: note || null,
    seq,
    supervisor,
  });
  return 0;
}

function cmdReport(flags: Parsed["flags"]): number {
  const report = buildReport(loadConfig(), need(flags, "run-dir"));
  if (flags.json) {
    print(report, true);
  } else {
    const lines = [
      report.summary,
      `status: ${report.status} · outcome: ${report.outcome} · step: ${report.next_decision_required}`,
      report.integration_branch ? `branch: ${report.integration_branch}${report.head_sha ? ` @ ${report.head_sha.slice(0, 10)}` : ""}${report.diff_stat ? ` (${report.diff_stat})` : ""}` : "",
      report.merge_hint ? `merge:  ${report.merge_hint}` : "",
      report.review.overrule_reason ? `overrule reason: ${report.review.overrule_reason}` : "",
      report.ratchet ? `ratchet (${report.ratchet.target_file}): ${report.ratchet.rule}` : "",
      report.active_failures.length ? `failures: ${report.active_failures.join(" | ")}` : "",
    ];
    process.stdout.write(`${lines.filter(Boolean).join("\n")}\n`);
  }
  return 0;
}

async function maybeWakeSupervisor(cfg: EngineConfig, runDir: string, explicitWorkspace?: string): Promise<{ pid: number | null; respawned: boolean }> {
  const brief = readJson<MissionBrief>(join(runDir, "brief.json"));
  if (!brief) return { pid: liveSupervisor(runDir), respawned: false };
  const ws = explicitWorkspace || workspaceOf(runDir, brief, supervisorRecord(runDir));
  if (!ws) return { pid: liveSupervisor(runDir), respawned: false };
  return ensureSupervisor(cfg, runDir, ws, brief.objective, { allowCompleted: true });
}

async function cmdBoard(flags: Parsed["flags"]): Promise<number> {
  const cfg = loadConfig();
  const runDir = resolve(need(flags, "run-dir"));
  const op = need(flags, "op");
  const agent = typeof flags.agent === "string" && flags.agent.trim() ? flags.agent.trim() : "user";
  const wsFlag = typeof flags.workspace === "string" && flags.workspace.trim() ? resolve(flags.workspace) : undefined;

  if (op === "post") {
    const text = need(flags, "text");
    const channel = typeof flags.channel === "string" ? flags.channel : undefined;
    const res = swarmPost({ runDir, agent, text, channel });
    const supervisor = res.woke_members.length > 0 ? await maybeWakeSupervisor(cfg, runDir, wsFlag) : { pid: liveSupervisor(runDir), respawned: false };
    print({ ...res, supervisor });
    return 0;
  }

  if (op === "read") {
    const res = swarmRead({
      runDir,
      agent,
      sinceSeq: typeof flags["since-seq"] === "string" ? Number(flags["since-seq"]) : undefined,
      channel: typeof flags.channel === "string" ? flags.channel : undefined,
      unreadOnly: flags["unread-only"] === true,
      limit: typeof flags.limit === "string" ? Number(flags.limit) : undefined,
      markRead: flags["no-mark-read"] !== "true",
    });
    print(res);
    return 0;
  }

  if (op === "wait") {
    const res = await swarmWait({
      runDir,
      agent,
      wakeMode: flags["wake-mode"] === "anything" ? ("anything" as WakeMode) : ("mentions" as WakeMode),
      sinceSeq: typeof flags["since-seq"] === "string" ? Number(flags["since-seq"]) : undefined,
      timeoutMs: typeof flags["timeout-ms"] === "string" ? Number(flags["timeout-ms"]) : undefined,
      park: flags.park === true,
    });
    print(res);
    return 0;
  }

  if (op === "manage") {
    let payload: Partial<SwarmManageInput> = {};
    if (typeof flags["payload-file"] === "string") {
      const loaded = readJson<Record<string, unknown>>(resolve(flags["payload-file"]));
      if (!loaded) throw new Error(`Invalid JSON in --payload-file ${flags["payload-file"]}`);
      payload = {
        action: typeof loaded.action === "string" ? (loaded.action as SwarmAction) : undefined,
        name: typeof loaded.name === "string" ? loaded.name : undefined,
        brief: typeof loaded.brief === "string" ? loaded.brief : undefined,
        model: typeof loaded.model === "string" ? loaded.model : undefined,
        n: typeof loaded.n === "number" ? loaded.n : undefined,
        tasks: Array.isArray(loaded.tasks) ? loaded.tasks.map((t) => String(t)) : undefined,
        workspaceMode: typeof loaded.workspace === "string"
          ? (loaded.workspace as WorkspaceMode)
          : typeof loaded.workspaceMode === "string"
            ? (loaded.workspaceMode as WorkspaceMode)
            : undefined,
        fork: typeof loaded.fork === "string" ? loaded.fork : undefined,
        role: typeof loaded.role === "string" ? loaded.role : undefined,
        all: typeof loaded.all === "boolean" ? loaded.all : undefined,
        title: typeof loaded.title === "string" ? loaded.title : undefined,
        channelOp: typeof loaded.channel_op === "string"
          ? (loaded.channel_op as ChannelControl["op"])
          : typeof loaded.channelOp === "string"
            ? (loaded.channelOp as ChannelControl["op"])
            : undefined,
        channel: typeof loaded.channel === "string" ? loaded.channel : undefined,
        topic: typeof loaded.topic === "string" ? loaded.topic : undefined,
        members: Array.isArray(loaded.members) ? loaded.members.map((m) => String(m)) : undefined,
      };
    }
    const brief = readJson<MissionBrief>(join(runDir, "brief.json"));
    const workspace = wsFlag || (brief ? workspaceOf(runDir, brief, supervisorRecord(runDir)) ?? undefined : undefined);
    const action = (typeof flags.action === "string" ? flags.action : payload.action) as SwarmAction | undefined;
    if (!action) throw new UsageError("board --op manage requires --action <status|models|add|model|kill|title|channel>");
    const res = swarmManage({
      cfg,
      runDir,
      workspace,
      caller: agent,
      ...payload,
      action,
      ...(typeof flags.name === "string" ? { name: flags.name } : {}),
      ...(typeof flags.brief === "string" ? { brief: flags.brief } : {}),
      ...(typeof flags.model === "string" ? { model: flags.model } : {}),
      ...(typeof flags.n === "string" ? { n: Number(flags.n) } : {}),
      ...(typeof flags["workspace-mode"] === "string" ? { workspaceMode: flags["workspace-mode"] as WorkspaceMode } : {}),
      ...(typeof flags.fork === "string" ? { fork: flags.fork } : {}),
      ...(typeof flags.title === "string" ? { title: flags.title } : {}),
      ...(typeof flags["channel-op"] === "string" ? { channelOp: flags["channel-op"] as ChannelControl["op"] } : {}),
      ...(typeof flags.channel === "string" ? { channel: flags.channel } : {}),
      ...(typeof flags.topic === "string" ? { topic: flags.topic } : {}),
      ...(flags.all === true ? { all: true } : {}),
    });
    const supervisor =
      action === "add" || action === "model" ? await maybeWakeSupervisor(cfg, runDir, workspace) : { pid: liveSupervisor(runDir), respawned: false };
    print({ ...res, supervisor });
    return 0;
  }

  throw new UsageError(`Unknown board --op "${op}" (expected post, read, wait, or manage)`);
}

async function cmdMcpBoard(flags: Parsed["flags"]): Promise<number> {
  const cfg = loadConfig();
  const runDir = resolve(need(flags, "run-dir"));
  const agent = need(flags, "agent");
  const wsFlag = typeof flags.workspace === "string" && flags.workspace.trim() ? resolve(flags.workspace) : undefined;
  const brief = readJson<MissionBrief>(join(runDir, "brief.json"));
  const workspace = wsFlag || (brief ? workspaceOf(runDir, brief, supervisorRecord(runDir)) ?? undefined : undefined);
  return runSwarmMcpStdio({
    runDir,
    workspace,
    agent,
    onWakeNeeded: async () => {
      await maybeWakeSupervisor(cfg, runDir, workspace);
    },
  });
}

async function cmdSupervise(flags: Parsed["flags"]): Promise<number> {
  const code = await runSupervisor(resolve(need(flags, "run-dir")), resolve(need(flags, "workspace")));
  // The daemon is done; a stray timer or child handle must not keep it alive.
  setTimeout(() => process.exit(code), 100);
  return code;
}

export async function main(argv: string[]): Promise<number> {
  let parsed: Parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    print({ ok: false, error: (err as Error).message });
    process.stderr.write(`${(err as Error).message}\n\n${USAGE}\n`);
    return 2;
  }
  const { command, flags } = parsed;
  if (flags.version) {
    process.stdout.write(`${ENGINE_VERSION}\n`);
    return 0;
  }
  if (flags.help || !command || command === "help") {
    process.stdout.write(`${USAGE}\n`);
    return command || flags.help ? 0 : 2;
  }

  try {
    switch (command) {
      case "doctor":
        return await cmdDoctor(flags);
      case "start":
        return await cmdStart(flags);
      case "reply-event":
        return await cmdReplyEvent(flags);
      case "intervene":
        return await cmdIntervene(flags);
      case "board":
        return await cmdBoard(flags);
      case "mcp-board":
        return await cmdMcpBoard(flags);
      case "report":
        return cmdReport(flags);
      case "supervise":
        return await cmdSupervise(flags);
      default:
        throw new UsageError(`Unknown command "${command}"`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    print({ ok: false, command, error: message });
    process.stderr.write(`triad-engine ${command}: ${message}\n`);
    if (err instanceof UsageError) {
      process.stderr.write(`\n${USAGE}\n`);
      return 2;
    }
    return 1;
  }
}
