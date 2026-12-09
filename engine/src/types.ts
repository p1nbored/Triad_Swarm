/**
 * Shared document shapes. Everything that crosses the AGY <-> engine boundary
 * (PLAN.md Section 4.2) or is produced by a model is also described by a JSON
 * Schema under <plugin>/schemas/ and validated at the edge.
 */

export type Tier = "S" | "M" | "L" | "XL";
export const TIERS: Tier[] = ["S", "M", "L", "XL"];

export type ModelAlias = "fable" | "opus" | "sonnet" | "astra";
export type Runtime = "claude" | "codex";
export type ProposalSource = "gemini" | "claude" | "gpt";
export type SquadName = "frontend" | "backend" | "hardest" | "medium" | "trivial" | "multimodal";

export interface GateCommands {
  setup?: string | null;
  typecheck: string | null;
  build: string | null;
  lint: string | null;
  test: string | null;
}

export interface MissionBrief {
  mission_id?: string;
  workspace?: string;
  title: string;
  objective: string;
  tier?: Tier;
  context_pack_path?: string | null;
  acceptance_criteria?: string[];
  constraints?: string[];
  conversation_id?: string | null;
  host_model?: string;
  created_at?: string;
  base_ref?: string;
  gates?: Partial<GateCommands>;
}

// ---------------------------------------------------------------- board / members / view

export interface ChannelControl {
  op: "create" | "archive" | "subscribe" | "unsubscribe";
  channel: string;
  topic?: string;
  members?: string[];
  prev?: Record<string, string[] | null>;
  next?: Record<string, string[] | null>;
}

export interface ChannelInfo {
  name: string;
  topic: string;
  created_by: string;
  archived: boolean;
}

export interface BoardMessage {
  seq: number;
  ts: string;
  agent: string;
  role?: string;
  model?: string;
  text: string;
  mentions: string[];
  channel_mentions?: string[];
  all?: boolean;
  refs: number[];
  channel: string;
  kind?: "post" | "system" | "control";
  control?: ChannelControl | null;
}

export interface PhaseInfo {
  index: number;
  total: number;
  label: string;
}

export type MemberStatus = "working" | "waiting" | "paused" | "stopped" | "killed" | "done";
export type WakeMode = "mentions" | "anything";
export type WorkspaceMode = "inherit" | "share" | "branch";

export interface MemberRecord {
  role: string;
  model: string;
  provider: string;
  status: MemberStatus;
  activity: string;
  steps: number;
  last_read_seq: number;
  last_nudged_seq?: number;
  wake_mode?: WakeMode;
  wait_since?: string | null;
  channels?: string[] | null;
  added_by?: string;
  workspace_mode?: WorkspaceMode;
  worktree_path?: string | null;
  brief?: string;
  killed?: boolean;
  updated_at: string;
}

export interface MembersDoc {
  title: string;
  tier: Tier;
  phase: PhaseInfo;
  channels?: ChannelInfo[];
  members: Record<string, MemberRecord>;
}

export interface AttentionAlert {
  id: string;
  kind: "429" | "stuck" | "escalation" | "warning" | "error";
  title: string;
  detail?: string;
  agent?: string;
  seq?: number;
  resume_at?: string;
  ts: string;
}

export type WorkstreamStatus = "queued" | "running" | "review" | "blocked" | "failed" | "done";

export interface WorkstreamCard {
  id: string;
  title: string;
  squad?: string;
  owner?: string;
  owners?: string[];
  model?: string;
  status: WorkstreamStatus;
  summary?: string;
  files: string[];
  worktree?: string;
  refs: number[];
  progress?: number;
}

export interface ScreenshotEntry {
  id: string;
  path?: string;
  url?: string;
  caption: string;
  route?: string;
  ts?: string;
  agent?: string;
  seq?: number;
}

export interface ProposalCard {
  author: string;
  model: string;
  summary: string;
  architecture?: string;
  key_decisions?: string[];
  touched_files?: string[];
  risks?: string[];
  estimated_slices?: number;
  is_base_winner?: boolean;
}

export interface ViewProposals {
  gemini: ProposalCard | null;
  claude: ProposalCard | null;
  gpt: ProposalCard | null;
  stress_test: {
    reviewer: string;
    critiques: string[];
    pruned_complexity?: string[];
    recommended_base?: string;
  } | null;
  synthesis: {
    synthesizer: string;
    base_winner: string;
    adopted_from_others?: Array<{ source: string; idea: string }>;
    frozen_contracts?: string[];
    summary: string;
  } | null;
}

export type Severity = "P0_CRITICAL" | "P1_BLOCKING" | "P2_ADVISORY" | "P3_NIT";
export const BLOCKING: Severity[] = ["P0_CRITICAL", "P1_BLOCKING"];

export interface Finding {
  id?: string;
  severity: Severity;
  title: string;
  file?: string | null;
  line?: number | null;
  repro_scenario?: string | null;
  suggestion?: string | null;
}

/** A finding as projected into view.json / locked into the bead. */
export interface TrackedFinding extends Finding {
  id: string;
  reviewer?: string;
  status?: "open" | "fixed" | "overruled" | "noted";
  locked_r1?: boolean;
}

export type ReviewVerdictKind = "APPROVED" | "APPROVED_WITH_NOTES" | "CHANGES_REQUESTED";

export interface BlindVerdict {
  reviewer?: string;
  model?: string;
  role?: string;
  round?: number;
  ts?: string;
  verdict: ReviewVerdictKind;
  summary: string;
  findings: Finding[];
  r1_resolutions?: Array<{ issue_id: string; status: "RESOLVED" | "UNRESOLVED"; evidence?: string | null }>;
}

export interface ViewReviews {
  round: number;
  max_rounds: number;
  status: string;
  delta_lock_active?: boolean;
  overrule_reason?: string;
  locked_r1_issues: TrackedFinding[];
  findings: TrackedFinding[];
  verdicts: Array<{
    reviewer: string;
    model: string;
    role?: string;
    verdict: string;
    summary?: string;
    p0_p1_count?: number;
    p2_p3_count?: number;
    ts?: string;
  }>;
}

export interface RatchetRule {
  id?: string;
  title: string;
  rule: string;
  rationale?: string | null;
  target_file: string;
  source_issue?: string | null;
  adopted?: boolean;
  adopted_at?: string;
}

export interface ViewDoc {
  version: number;
  as_of_seq: number;
  headline: string;
  summary?: string;
  tier: Tier;
  phase: PhaseInfo;
  attention: AttentionAlert[];
  workstreams: WorkstreamCard[];
  screenshots: ScreenshotEntry[];
  proposals: ViewProposals | null;
  reviews: ViewReviews | null;
  ratchet: RatchetRule | null;
}

// ---------------------------------------------------------------- planning documents

export interface Proposal {
  author?: string;
  model?: string;
  summary: string;
  architecture: string;
  key_decisions: string[];
  touched_files: string[];
  risks: string[];
  estimated_slices: number;
  wave0_contracts?: string[];
  test_strategy?: string;
}

export interface StressTest {
  reviewer?: string;
  summary: string;
  critiques: Array<{ target: string; issue: string; severity?: "high" | "medium" | "low" }>;
  pruned_complexity: string[];
  recommended_base: string;
}

export interface ContractSpec {
  id: string;
  title: string;
  description: string;
  files?: string[];
}

export interface MasterPlan {
  mission_id?: string;
  synthesizer?: string;
  base_winner: ProposalSource;
  summary: string;
  architecture: string;
  key_decisions: string[];
  adopted_from_others: Array<{ source: ProposalSource; idea: string }>;
  rejected_ideas?: Array<{ source: ProposalSource; idea: string; reason: string }>;
  frozen_contracts: ContractSpec[];
  risks: string[];
}

export interface RasterAsset {
  path: string;
  brief: string;
  engine: "gpt" | "gemini" | "dual";
}

export interface DagSlice {
  id: string;
  title: string;
  squad: SquadName;
  mode?: "standard" | "red_to_green" | "arena";
  depends_on: string[];
  owned_paths: string[];
  integration_paths?: string[];
  spec: string;
  acceptance_criteria: string[];
  repro_cmd?: string | null;
  benchmark_cmd?: string | null;
  raster_assets?: RasterAsset[];
}

export interface BrowserQaPlan {
  start_cmd?: string | null;
  url: string;
  flows: string[];
  completion_criteria?: string[];
}

export interface DagPlan {
  mission_id?: string;
  tier?: Tier;
  summary: string;
  gates: GateCommands;
  wave0: { contracts: ContractSpec[]; files: string[] };
  slices: DagSlice[];
  browser_qa?: BrowserQaPlan | null;
}

export interface MasterJudgment {
  decision: "DELTA_FIX" | "OVERRULE_AND_APPROVE" | "USER_ESCALATION";
  summary: string;
  rulings: Array<{ issue_id: string; ruling: "VALID" | "OVERRULED"; reason: string }>;
  overrule_reason?: string | null;
  fix_directives?: string[];
  escalation_reason?: string | null;
}

// ---------------------------------------------------------------- beads

export type MissionStatus = "running" | "paused" | "awaiting_user" | "completed" | "aborted" | "failed";

export type ReviewOutcome = "APPROVED" | "APPROVED_WITH_NOTES" | "OVERRULE_AND_APPROVE" | "USER_APPROVED";

export interface LockedIssue {
  id: string;
  severity: "P0_CRITICAL" | "P1_BLOCKING";
  title: string;
  file?: string | null;
  line?: number | null;
  repro_scenario?: string | null;
  suggestion?: string | null;
  reviewer?: string;
  status?: "open" | "fixed" | "overruled";
  locked_r1?: true;
}

/** beads/mission_state.json: the single card a fresh Master boots from. */
export interface MissionState {
  schema_version?: 1;
  mission_id?: string;
  title?: string;
  tier?: Tier;
  status?: MissionStatus;
  step?: string;
  step_index?: number;
  objective: string;
  frozen_contracts: string[];
  completed_slices: string[];
  active_failures: string[];
  review_round: number;
  repair_rounds_used?: number;
  locked_r1_issues: LockedIssue[];
  next_decision_required: string;
  review_outcome?: ReviewOutcome | null;
  overrule_reason?: string | null;
  integration_branch?: string;
  base_sha?: string;
  review_base_sha?: string | null;
  pending_event_id?: string | null;
  /** Step to re-enter when the human answers a USER_ESCALATION with "retry". */
  resume_step?: string | null;
  steering_notes?: string[];
  artifacts?: Record<string, string>;
  context_utilization?: number;
  started_at?: string;
  updated_at?: string;
}

// ---------------------------------------------------------------- mailbox

export type EventType =
  | "NEED_GEMINI_PROPOSAL"
  | "NEED_BROWSER_QA"
  | "NEED_IMAGE_GEN"
  | "NEED_SECURITY_AUDIT"
  | "PEER_BOARD_MENTION"
  | "USER_ESCALATION"
  | "MISSION_COMPLETE";

export interface EventRequest {
  event_id: string;
  type: EventType;
  ts: string;
  mission_id?: string;
  expects_reply?: boolean;
  payload: Record<string, unknown>;
}

export interface ControlDoc {
  status?: "running" | "paused" | "aborted" | "completed";
  last_action?: string;
  last_note?: string | null;
  updated_at?: string;
  mission_id?: string;
  pid?: number;
}
