import { appendFileSync, existsSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { AgentRunner, type AgentCall, type AgentOutcome } from "./agent_proc";
import { BeadsStore, ContextBudget, type PromptSection } from "./beads_state";
import { BoardStore, CursorTracker, MembersEmitter, QuotaWatchdog, ViewEmitter, type PostInput } from "./board_store";
import { buildChannelRegistry, computeMemberBoardView } from "./channels";
import { modelSpec, type EngineConfig } from "./config";
import { ControlChannel } from "./control";
import { atomicWriteJson, ensureDir, nowIso, readJson, readText, truncate } from "./fsx";
import { Mailbox } from "./mailbox";
import { formatIssues, type JsonSchema } from "./schema";
import type {
  BoardMessage,
  MemberStatus,
  MissionBrief,
  MissionState,
  ModelAlias,
  PhaseInfo,
  Tier,
} from "./types";
import { GitWorkspace } from "./wave0_worktree";

/** A step could not produce a usable result; the supervisor turns this into an escalation. */
export class StepFailure extends Error {
  constructor(
    public readonly step: string,
    message: string
  ) {
    super(message);
    this.name = "StepFailure";
  }
}

export interface AskOptions<T> {
  agent: string;
  role: string;
  model: ModelAlias;
  cwd: string;
  /** Canonical schema the final value must satisfy. */
  schemaName: string;
  /** Engine-filled properties the model is not asked for. */
  omit?: string[];
  /** Replaces the derived provider schema (used when labels are anonymised). */
  providerSchema?: JsonSchema;
  sections: PromptSection[];
  timeoutMs: number;
  /** Maps the model's raw object to the canonical document before validation. */
  postprocess?: (raw: Record<string, unknown>) => unknown;
  /** Extra semantic checks; returned strings are fed back for one repair attempt. */
  validate?: (value: T) => string[];
}

/** Role tag at the top of every prompt: self-describing in logs, ignored by models. */
export function roleTag(role: string, attrs: Record<string, string | number | undefined> = {}): string {
  const parts = Object.entries(attrs)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${String(v).replace(/[\s\]]/g, "_")}`);
  return `[triad role=${role}${parts.length ? " " + parts.join(" ") : ""}]`;
}

/**
 * Everything one supervisor process needs for a run: the file-bus stores, the
 * agent runner and the Git guard, wired so that agent activity shows up on
 * the board, in members.json and in view.json without each stage repeating it.
 */
export class Mission {
  readonly missionId: string;
  readonly brief: MissionBrief;
  readonly board: BoardStore;
  readonly cursors: CursorTracker;
  readonly members: MembersEmitter;
  readonly view: ViewEmitter;
  readonly beads: BeadsStore;
  readonly budget: ContextBudget;
  readonly mailbox: Mailbox;
  readonly control: ControlChannel;
  readonly watchdog: QuotaWatchdog;
  readonly runner: AgentRunner;
  readonly git: GitWorkspace;
  readonly artifactsDir: string;
  readonly logsDir: string;
  readonly contextPack: string;
  readonly startedAt = Date.now();
  state: MissionState;
  tier: Tier;
  quotaPauses = 0;

  constructor(
    readonly cfg: EngineConfig,
    readonly runDir: string,
    readonly workspace: string
  ) {
    this.runDir = resolve(runDir);
    this.workspace = resolve(workspace);
    const brief = readJson<MissionBrief>(join(this.runDir, "brief.json"));
    if (!brief) throw new Error(`Mission brief not found at ${join(this.runDir, "brief.json")}`);
    this.brief = cfg.schemas.assert<MissionBrief>("mission_brief", brief);
    this.missionId = this.brief.mission_id ?? basename(this.runDir);

    this.artifactsDir = ensureDir(join(this.runDir, "artifacts"));
    this.logsDir = ensureDir(join(this.runDir, "logs"));
    this.contextPack = this.loadContextPack();

    this.beads = new BeadsStore(this.runDir, cfg.schemas);
    this.state = this.beads.load(this.brief.objective);
    this.state.mission_id = this.missionId;
    this.state.title = this.brief.title;
    this.tier = this.state.tier ?? this.brief.tier ?? "M";

    const phase: PhaseInfo = { index: 1, total: this.tier === "S" ? 2 : 4, label: "Adaptive Triage" };
    this.board = new BoardStore(this.runDir);
    this.cursors = new CursorTracker(this.runDir);
    this.members = new MembersEmitter(this.runDir, { title: this.brief.title, tier: this.tier, phase });
    this.view = new ViewEmitter(
      this.runDir,
      { headline: this.brief.title, summary: this.brief.objective, tier: this.tier, phase },
      cfg.models.context_budget.view_max_bytes,
      this.cursors
    );
    this.budget = new ContextBudget(cfg);
    this.mailbox = new Mailbox(this.runDir, this.missionId, cfg.schemas);
    this.control = new ControlChannel(this.runDir);
    this.git = new GitWorkspace(
      this.workspace,
      this.missionId,
      cfg.models.worktree.commit_author,
      cfg.models.worktree.symlink_if_present
    );

    this.watchdog = new QuotaWatchdog({
      pattern: new RegExp(cfg.models.quota.pattern, "i"),
      backoffMs: cfg.models.quota.backoff_ms,
      maxRetries: cfg.models.quota.max_retries,
      onPause: (hit) => {
        this.quotaPauses += 1;
        const resume = hit.resumeAt.toISOString();
        this.members.upsert(hit.agent, { status: "paused", activity: `Rate-limited · resuming ${resume.slice(11, 16)}Z` });
        const post = this.post("system", `**${hit.provider}** hit a rate limit while @${hit.agent} was working. Holding that provider until ${resume}, then retrying.`, { kind: "system" });
        this.view.raise({
          id: `quota-${hit.provider}`,
          kind: "429",
          title: `${hit.provider} rate-limited`,
          detail: hit.detail,
          agent: hit.agent,
          seq: post.seq,
          resume_at: resume,
        });
      },
      onResume: (hit) => {
        this.view.clear(`quota-${hit.provider}`);
        this.members.upsert(hit.agent, { status: "working", activity: "Quota window reopened · retrying" });
        this.post("system", `**${hit.provider}** quota window reopened; @${hit.agent} is retrying.`, { kind: "system" });
      },
    });

    this.runner = new AgentRunner(cfg, {
      control: this.control,
      watchdog: this.watchdog,
      budget: this.budget,
      scratchDir: this.logsDir,
      hooks: {
        onStart: (call, attempt) => {
          const spec = modelSpec(cfg, call.model);
          this.members.upsert(call.agent, {
            status: "working",
            activity: attempt === 0 ? `Booting ${spec.display_name}` : `Retrying on ${spec.display_name}`,
          });
        },
        onActivity: (call, line, isStep) => {
          // Lines forwarded from a subagent carry the "↳ " prefix (see reduceClaudeEvent).
          const fromSubagent = line.startsWith("↳ ") && call.subagentMember && this.members.has(call.subagentMember);
          const target = fromSubagent ? (call.subagentMember as string) : call.agent;
          const text = fromSubagent ? line.slice(2) : line;
          if (isStep) this.members.step(target, text);
          else this.members.upsert(target, { activity: text, status: "working" });
        },
        onStall: (call, idleMs) => {
          this.view.raise({
            id: `stuck-${call.agent}`,
            kind: "stuck",
            title: `${call.agent} has been silent for ${Math.round(idleMs / 1000)}s`,
            detail: "No output from the agent process. It is killed if it reaches its hard timeout.",
            agent: call.agent,
          });
        },
        onRecover: (call) => this.view.clear(`stuck-${call.agent}`),
        onFinish: (call, outcome) => {
          this.view.clear(`stuck-${call.agent}`);
          this.members.upsert(call.agent, {
            status: "waiting",
            activity: outcome.ok ? "Finished · awaiting next instruction" : `Failed: ${truncate(outcome.error ?? "error", 100)}`,
          });
        },
      },
    });
  }

  private loadContextPack(): string {
    const raw = this.brief.context_pack_path;
    if (!raw) return "";
    const file = isAbsolute(raw) ? raw : resolve(this.workspace, raw);
    const text = readText(file) ?? "";
    // The pack is capped at 2KB by contract; enforce it so an oversized pack cannot eat the budget.
    const max = this.cfg.models.context_budget.context_pack_max_bytes;
    const buf = Buffer.from(text, "utf8");
    return buf.length > max ? buf.subarray(0, max).toString("utf8") + "\n[context pack truncated to its 2KB contract]" : text;
  }

  // -------------------------------------------------------------- logging and the board

  log(message: string): void {
    const line = `${nowIso()} ${message}\n`;
    try {
      appendFileSync(join(this.logsDir, "supervisor.log"), line);
    } catch {
      // logging must never take the supervisor down
    }
  }

  /** Registers a member once; later calls only refresh the role. */
  ensureMember(name: string, role: string, model: ModelAlias | { board_model: string; provider: string }, status: MemberStatus = "waiting"): void {
    const spec = typeof model === "string" ? modelSpec(this.cfg, model) : model;
    if (this.members.has(name)) {
      this.members.upsert(name, { role, model: spec.board_model, provider: spec.provider });
    } else {
      const startSeq = this.board.headSeq();
      this.members.upsert(name, { role, model: spec.board_model, provider: spec.provider, status, activity: "", steps: 0, last_read_seq: startSeq });
      this.cursors.markRead(name, startSeq);
    }
  }

  post(agent: string, text: string, opts: Partial<PostInput> = {}): BoardMessage {
    const member = this.members.get(agent);
    const message = this.board.append({
      agent,
      role: opts.role ?? member?.role ?? (agent === "system" ? "system" : undefined),
      model: opts.model ?? member?.model ?? (agent === "system" ? "triad-engine" : undefined),
      text,
      rosterNames: this.members.names(),
      ...opts,
    });
    const registry = buildChannelRegistry(this.board.readAll());
    this.members.setMeta({ channels: registry });
    this.cursors.noteWrite(message.seq);
    this.view.setSeq(message.seq);
    if (member) this.members.upsert(agent, { last_read_seq: Math.max(member.last_read_seq, message.seq) });
    this.cursors.markRead(agent, message.seq);
    // Record nudge cursor on recipients without advancing their last_read_seq until they actually read!
    for (const mentioned of message.mentions) {
      const target = this.members.get(mentioned);
      if (target) {
        this.members.upsert(mentioned, {
          last_nudged_seq: Math.max(target.last_nudged_seq ?? 0, message.seq),
        });
      }
    }
    return message;
  }

  setPhase(index: number, label: string): void {
    const phase: PhaseInfo = { index, total: this.tier === "S" ? 2 : 4, label };
    this.members.setMeta({ phase, tier: this.tier });
    this.view.mutate((view) => {
      view.phase = phase;
      view.tier = this.tier;
    });
  }

  /**
   * Consumes posts written by anyone other than this supervisor. Human posts
   * (the `inject` intervention, or a note typed in the Aux Pane) become
   * steering notes that every later prompt carries.
   */
  ingestBoard(): string[] {
    const fresh: string[] = [];
    for (const message of this.cursors.ingest(this.board)) {
      if (message.agent !== "user" || message.kind === "system" || message.kind === "control") continue;
      const note = message.text.replace(/^@[\w-]+\s*/, "").trim();
      if (!note) continue;
      fresh.push(note);
      this.state.steering_notes = [...(this.state.steering_notes ?? []), truncate(note, 1000)].slice(-8);
      this.members.upsert("fable-master", { last_read_seq: message.seq });
    }
    this.cursors.save();
    return fresh;
  }

  // -------------------------------------------------------------- state and artifacts

  /** Persists the mission card, and an immutable handoff card when a step finished. */
  saveState(patch: Partial<MissionState> = {}, handoffStep?: string): void {
    this.state = {
      ...this.state,
      ...patch,
      tier: this.tier,
      context_utilization: Number(this.runner.peakUtilization.toFixed(4)),
    };
    this.state = this.beads.save(this.state);
    if (handoffStep) this.beads.writeHandoff(this.state, handoffStep);
    this.cursors.save();
  }

  artifactPath(rel: string): string {
    return join(this.artifactsDir, rel);
  }

  writeArtifact(rel: string, value: unknown): string {
    const file = this.artifactPath(rel);
    atomicWriteJson(file, value);
    this.state.artifacts = { ...(this.state.artifacts ?? {}), [rel.replace(/\.json$/, "")]: relative(this.runDir, file) };
    return file;
  }

  readArtifact<T>(rel: string): T | null {
    return readJson<T>(this.artifactPath(rel));
  }

  /** Mission framing shared by every orchestration prompt. Small by construction. */
  briefSections(): PromptSection[] {
    const sections: PromptSection[] = [
      { title: "Mission", body: `${this.brief.title}\n\n${this.brief.objective}` },
    ];
    const criteria = [...(this.brief.acceptance_criteria ?? [])];
    if (criteria.length) sections.push({ title: "Acceptance criteria", body: criteria.map((c) => `- ${c}`).join("\n") });
    if (this.brief.constraints?.length) sections.push({ title: "Constraints", body: this.brief.constraints.map((c) => `- ${c}`).join("\n") });
    if (this.contextPack.trim()) sections.push({ title: "Context pack (repository blast-radius map)", body: this.contextPack, priority: 3 });
    if (this.state.steering_notes?.length) {
      sections.push({ title: "Steering notes from the human operator (newest last; these override earlier instructions)", body: this.state.steering_notes.map((n) => `- ${n}`).join("\n") });
    }
    return sections;
  }

  // -------------------------------------------------------------- agent calls

  /**
   * Read-only structured call. The reply is validated against the canonical
   * schema; on a failed call or an invalid document the agent gets exactly one
   * repair attempt with the problems spelled out.
   */
  async ask<T>(opts: AskOptions<T>): Promise<T> {
    const schema = opts.providerSchema ?? this.cfg.schemas.providerSchema(opts.schemaName, opts.omit ?? []);
    let problem = "";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const sections = [...opts.sections];
      if (problem) {
        sections.push({
          title: "Your previous reply was rejected",
          body: `${problem}\n\nReturn a corrected JSON object that satisfies the schema and fixes every problem listed.`,
        });
      }
      sections.push({ body: "Reply with a single JSON object matching the required schema. No prose outside the JSON." });
      const fitted = this.budget.fit(opts.model, sections);
      const outcome = await this.runner.run({
        agent: opts.agent,
        model: opts.model,
        cwd: opts.cwd,
        prompt: fitted.prompt,
        access: "readonly",
        schema,
        timeoutMs: opts.timeoutMs,
      });
      if (!outcome.ok) {
        problem = `The call failed: ${outcome.error ?? "unknown error"}`;
        this.log(`${opts.agent} ${opts.role} attempt ${attempt + 1} failed: ${outcome.error}`);
        continue;
      }
      let value: unknown = this.cfg.schemas.prune(opts.schemaName, outcome.structured);
      if (opts.postprocess && value && typeof value === "object") value = opts.postprocess(value as Record<string, unknown>);
      const issues = this.cfg.schemas.issues(opts.schemaName, value);
      const semantic = issues.length === 0 && opts.validate ? opts.validate(value as T) : [];
      if (issues.length === 0 && semantic.length === 0) return value as T;
      problem = issues.length > 0 ? `Schema violations: ${formatIssues(issues)}` : `Problems: ${semantic.join("; ")}`;
      this.log(`${opts.agent} ${opts.role} attempt ${attempt + 1} invalid: ${problem}`);
    }
    throw new StepFailure(opts.role, `${opts.agent} could not produce a valid ${opts.schemaName}: ${problem}`);
  }

  /**
   * Formats any unread visible board messages for `agent` and advances its
   * `last_read_seq` cursor so delivered messages are not re-delivered.
   */
  consumeUnreadFor(agent: string): PromptSection | null {
    const member = this.members.get(agent);
    if (!member) return null;
    const msgs = this.board.readAll();
    if (msgs.length === 0) return null;
    const headSeq = msgs[msgs.length - 1].seq;
    const view = computeMemberBoardView(agent, member, msgs);
    if (headSeq > member.last_read_seq) {
      this.members.upsert(agent, { last_read_seq: headSeq });
      this.cursors.markRead(agent, headSeq);
    }
    if (view.unread.length === 0) return null;
    const lines = view.unread.slice(-16).map((m) => {
      const ch = m.channel && m.channel !== "main" ? ` [#${m.channel}]` : "";
      return `- #${m.seq}${ch} @${m.agent}: ${truncate(m.text.replace(/\s+/g, " ").trim(), 420)}`;
    });
    return {
      title: `Unread swarm board messages for @${agent} (${view.unread.length})`,
      priority: 3,
      body: `${lines.join("\n")}\n\n(You can coordinate directly with peers using your \`swarm_post\`, \`swarm_read\`, \`swarm_wait\`, and \`swarm\` MCP tools.)`,
    };
  }

  /**
   * Builds per-agent stdio MCP configuration pointing `claude` and `codex`
   * workers at `triad-engine mcp-board` so they can communicate peer-to-peer.
   */
  workerMcpOptions(agent: string): Pick<AgentCall, "mcpConfigFile" | "extraAllowedTools" | "codexConfigOverrides"> {
    if (!existsSync(this.cfg.cliBundle)) return {};
    const mcpDir = ensureDir(join(this.runDir, "mcp"));
    const safeAgent = agent.replace(/[^A-Za-z0-9_-]/g, "_");
    const mcpConfigFile = join(mcpDir, `${safeAgent}.mcp.json`);
    const serverArgs = [this.cfg.cliBundle, "mcp-board", "--run-dir", this.runDir, "--workspace", this.workspace, "--agent", agent];
    atomicWriteJson(mcpConfigFile, {
      mcpServers: {
        triad_board: {
          command: process.execPath,
          args: serverArgs,
        },
      },
    });
    return {
      mcpConfigFile,
      extraAllowedTools: [
        "mcp__triad_board__swarm_post",
        "mcp__triad_board__swarm_read",
        "mcp__triad_board__swarm_wait",
        "mcp__triad_board__swarm",
      ],
      codexConfigOverrides: [
        `mcp_servers.triad_board.command=${JSON.stringify(process.execPath)}`,
        `mcp_servers.triad_board.args=${JSON.stringify(serverArgs)}`,
      ],
    };
  }

  /** Write-mode call inside a worktree. Failures are returned, not thrown. */
  async work(call: Omit<AgentCall, "access" | "prompt"> & { sections: PromptSection[] }): Promise<AgentOutcome> {
    const { sections, ...rest } = call;
    const unread = this.consumeUnreadFor(call.agent);
    const allSections = unread ? [...sections, unread] : sections;
    const fitted = this.budget.fit(call.model, allSections);
    const mcp = this.workerMcpOptions(call.agent);
    return this.runner.run({
      ...mcp,
      ...rest,
      extraAllowedTools: [...(mcp.extraAllowedTools ?? []), ...(rest.extraAllowedTools ?? [])],
      codexConfigOverrides: [...(mcp.codexConfigOverrides ?? []), ...(rest.codexConfigOverrides ?? [])],
      prompt: fitted.prompt,
      access: "write",
    });
  }

  flush(): void {
    this.members.flushNow();
    this.view.flushNow();
    this.cursors.save();
  }
}
