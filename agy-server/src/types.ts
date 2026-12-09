export type MissionTier = "S" | "M" | "L" | "XL" | string;

export interface PhaseInfo {
  index: number;
  total: number;
  label: string;
}

export interface ChannelControl {
  op: "create" | "archive" | "subscribe" | "unsubscribe" | string;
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

export interface ConfiguredModelOption {
  alias: string;
  slug: string;
  runtime: string;
  provider: string;
  display_name: string;
  board_model: string;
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
  kind?: "post" | "system" | "control" | string;
  control?: ChannelControl | null;
}

export interface MemberInfo {
  name: string;
  role: string;
  model: string;
  provider: string;
  status: "working" | "waiting" | "paused" | "stopped" | "killed" | "done" | string;
  activity: string;
  steps: number;
  last_read_seq: number;
  last_nudged_seq?: number;
  unread_count?: number;
  wake_mode?: "mentions" | "anything" | string;
  wait_since?: string | null;
  channels?: string[] | null;
  added_by?: string;
  workspace_mode?: "inherit" | "share" | "branch" | string;
  killed?: boolean;
  updated_at: string;
}

export interface NormalizedMembers {
  title: string;
  tier: MissionTier;
  phase: PhaseInfo;
  channels?: ChannelInfo[];
  members: MemberInfo[];
}

export interface AttentionAlert {
  id: string;
  kind: "429" | "stuck" | "escalation" | "event" | "warning" | "error" | string;
  title: string;
  detail?: string;
  agent?: string;
  seq?: number;
  resume_at?: string;
  ts?: string;
}

export interface WorkstreamCard {
  id: string;
  title: string;
  squad?: string;
  owner?: string;
  owners?: string[];
  model?: string;
  status: "queued" | "running" | "review" | "blocked" | "failed" | "done" | string;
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
  data_url?: string;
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

export interface StressTestSummary {
  reviewer: string;
  critiques: string[];
  pruned_complexity?: string[];
  recommended_base?: string;
}

export interface SynthesisSummary {
  synthesizer: string;
  base_winner: string;
  adopted_from_others?: Array<{ source: string; idea: string }>;
  frozen_contracts?: string[];
  summary: string;
}

export interface ProposalsSection {
  gemini?: ProposalCard | null;
  claude?: ProposalCard | null;
  gpt?: ProposalCard | null;
  stress_test?: StressTestSummary | null;
  synthesis?: SynthesisSummary | null;
}

export interface ReviewFinding {
  id: string;
  severity: "P0_CRITICAL" | "P1_BLOCKING" | "P2_ADVISORY" | "P3_NIT" | string;
  title: string;
  file?: string;
  line?: number;
  repro_scenario?: string;
  suggestion?: string;
  reviewer?: string;
  status?: "open" | "fixed" | "overruled" | "noted" | string;
  locked_r1?: boolean;
}

export interface ReviewerVerdict {
  reviewer: string;
  model: string;
  role?: string;
  verdict: "APPROVED" | "APPROVED_WITH_NOTES" | "CHANGES_REQUESTED" | "OVERRULE_AND_APPROVE" | string;
  summary?: string;
  p0_p1_count?: number;
  p2_p3_count?: number;
  ts?: string;
}

export interface ReviewsSection {
  round: number;
  max_rounds: number;
  status:
    | "PENDING"
    | "IN_REVIEW"
    | "APPROVED_WITH_NOTES"
    | "APPROVED"
    | "DELTA_FIX"
    | "OVERRULE_AND_APPROVE"
    | "USER_ESCALATION"
    | string;
  delta_lock_active?: boolean;
  overrule_reason?: string;
  locked_r1_issues: ReviewFinding[];
  findings: ReviewFinding[];
  verdicts: ReviewerVerdict[];
}

export interface RatchetRule {
  id?: string;
  title: string;
  rule: string;
  rationale?: string;
  target_file: string;
  source_issue?: string;
  adopted?: boolean;
  adopted_at?: string;
}

export interface NormalizedView {
  version: number;
  as_of_seq: number;
  headline: string;
  summary?: string;
  tier: MissionTier;
  phase: PhaseInfo;
  attention: AttentionAlert[];
  workstreams: WorkstreamCard[];
  screenshots: ScreenshotEntry[];
  proposals: ProposalsSection | null;
  reviews: ReviewsSection | null;
  ratchet: RatchetRule | null;
}

export interface BeadMissionState {
  objective?: string;
  frozen_contracts: string[];
  completed_slices: string[];
  active_failures: string[];
  review_round: number;
  locked_r1_issues: unknown[];
  next_decision_required?: string;
}

export interface OutboxEventItem {
  event_id: string;
  type:
    | "NEED_GEMINI_PROPOSAL"
    | "NEED_BROWSER_QA"
    | "NEED_IMAGE_GEN"
    | "NEED_SECURITY_AUDIT"
    | "PEER_BOARD_MENTION"
    | "USER_ESCALATION"
    | "MISSION_COMPLETE"
    | string;
  ts: string;
  payload: Record<string, unknown>;
  answered: boolean;
}

export interface RunSummaryEntry {
  mission_id: string;
  workspace: string;
  run_dir: string;
  title: string;
  tier: MissionTier;
  status: "running" | "paused" | "escalated" | "completed" | "aborted" | string;
  updated_at: string;
}

export interface BoardPollSnapshot {
  not_modified: boolean;
  etag: string;
  has_run: boolean;
  mission_id: string | null;
  workspace: string | null;
  run_dir: string | null;
  lock_active: boolean;
  mission_status: "idle" | "running" | "paused" | "escalated" | "completed" | "aborted";
  is_delta: boolean;
  total_messages: number;
  messages_offset: number;
  messages: BoardMessage[];
  channels: ChannelInfo[];
  configured_models: ConfiguredModelOption[];
  members_state: NormalizedMembers | null;
  view: NormalizedView | null;
  beads: BeadMissionState | null;
  pending_events: OutboxEventItem[];
  available_runs: RunSummaryEntry[];
  engine_installed: boolean;
  server_time: string;
}
