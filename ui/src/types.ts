// Public MCP App DTOs. Never spread a private engine member into a pane response.
import type { BoardMessage as StoredMessage, ChannelInfo, OverviewDoc, Runtime, TranscriptEvent } from "../../engine/src/types";

export type { ChannelInfo, OverviewDoc, Runtime, TranscriptEvent };
export type TabId = "overview" | "board" | "feed" | "members" | "graph" | "raw";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type WorkspaceMode = "inherit" | "share" | "branch";
export type BoardMessage = StoredMessage & { time?: string; via_channel?: string[] };
export interface ConfiguredModelOption {
  alias: string;
  slug: string;
  runtime: Runtime;
  provider: Runtime;
  display_name: string;
  board_model: string;
  reasoning_effort?: string;
  suggested: boolean;
}
export interface SwarmSummaryEntry {
  swarm_id: string;
  swarm_dir: string;
  workspace: string;
  title: string;
  status: "active" | "closed";
  created_at: string;
  updated_at: string;
}
export interface MemberInfo {
  name: string;
  role: string;
  status: string;
  model: string;
  model_alias?: string;
  model_display_name?: string;
  provider?: string;
  runtime?: string;
  reasoning_effort?: string | null;
  can_switch_model: boolean;
  killed?: boolean;
  added_by?: string;
  role_worker?: boolean;
  narrator?: boolean;
  workspace?: string;
  workspace_mode?: string;
  worktree_path?: string | null;
  channels?: string[] | null;
  wake_mode?: string;
  wait_since?: string | null;
  wait_since_seq?: number;
  last_read_seq: number;
  last_nudged_seq?: number;
  last_park_blocked_seq?: number;
  read_seqs?: number[];
  unread_count: number;
  posts: number;
  last_post_seq?: number;
  last_post_ts?: number | string | null;
  steps: number;
  activity: string;
  activity_kind?: string;
  replied?: boolean;
  reply_ask?: string;
  transcript_mtime?: number;
  failure?: { kind: string; text: string } | null;
  conversation_id?: string;
  owner?: { label: string };
  local?: boolean;
  last_seen?: number;
}
export interface SwarmPlan {
  goal: { title: string; line: string };
  tasks: Record<string, string>;
  threads: { id: string; title: string; goal: string; tasks: string[] }[];
}
export interface SwarmView {
  exists: boolean;
  dir?: string;
  json?: Record<string, unknown> | null;
  html?: string | null;
  json_mtime?: number;
  json_error?: string | null;
  html_error?: string | null;
  html_key?: string;
}
export interface SwarmFrame {
  path: string;
  caption?: string;
  agent?: string;
  seq: number;
  ts?: string | number;
}
export interface SystemAttention {
  id: string;
  kind: string;
  member: string;
  text: string;
  detail?: string;
  since?: number;
  conversation_id?: string;
  seq?: number;
}
export interface SwarmTarget {
  workspace_dir?: string;
  swarm_dir?: string;
  swarm_id?: string;
}
export type PaneRequest = SwarmTarget & { tab?: TabId; replay?: number };
export type PollRequest = SwarmTarget & (
  | { mode?: "snapshot"; etag?: string; since_seq?: number; known?: number; tail?: number; roster_key?: string; view_key?: string }
  | { mode: "history"; before: number; before_seq: number; roster_key: string; limit?: number; from_seq?: number }
  | { mode: "raw" }
);
export interface SwarmPollMeta {
  lead?: "lead" | null;
  external_coordinator?: "lead" | null;
  etag: string;
  workspace: string | null;
  swarm_dir: string | null;
  swarm_id: string | null;
  status: "active" | "closed" | "idle";
  daemon_alive: boolean;
  read_only?: boolean;
  server_time: string;
  member: string | null;
  initial_tab?: TabId;
  initial_replay?: number;
}
export type SwarmUnchanged = SwarmPollMeta & { not_modified: true };
export interface SwarmPollSnapshot extends SwarmPollMeta {
  not_modified: false;
  has_swarm: boolean;
  is_delta: boolean;
  head_seq: number;
  total_messages: number;
  messages_offset: number;
  messages: BoardMessage[];
  channels: ChannelInfo[];
  members_state: { title: string; channels?: ChannelInfo[]; members: MemberInfo[] } | null;
  default_model?: string;
  configured_models: ConfiguredModelOption[];
  roster_key: string;
  view_key?: string;
  first_unread_seq?: number;
  unseen?: number[];
  non_control_count?: number;
  first_post_ts?: number | string | null;
  channel_counts?: Record<string, number>;
  extra_posters?: string[];
  pinned_messages?: BoardMessage[];
  builtin_overview: boolean;
  graph_tab: boolean;
  raw_tab: boolean;
  plan?: SwarmPlan | null;
  overview?: OverviewDoc | null;
  view?: SwarmView | null;
  frames?: SwarmFrame[];
  system_attention: SystemAttention[];
  narrator?: { name: string; state: string; reason?: string; detail?: string; last_read_seq?: number; transcript_mtime?: number; conversation_id?: string } | null;
  source?: { state: string; label?: string; owners?: { label: string }[]; error?: string };
}
export type SwarmHistory = { swarm_id: string | null; roster_key: string } & (
  | { stale: true }
  | { not_found: true }
  | { offset: number; before: number; total_messages: number; messages: BoardMessage[] }
);
export interface SwarmRaw {
  swarm_id: string | null;
  raw: { members: string; board: string; view: string } | null;
}
export type PollResponse = SwarmPollSnapshot | SwarmUnchanged | SwarmHistory | SwarmRaw;
export type ManageRequest = SwarmTarget & (
  | { action: "doctor"; probe: false }
  | { action: "kill"; name: string }
  | ({ action: "add"; role?: "worker" | "lead" | "coordinator"; name: string; brief: string; workspace_mode?: WorkspaceMode; n?: number; tasks?: string[]; fork?: string }
    | { action: "model"; name: string }) & { model?: string; effort?: Effort; reasoning_effort?: Effort }
);
export interface DoctorResponse {
  ok: boolean;
  engine_version: string;
  checks: { id: string; ok: boolean; detail: string }[];
}
export interface PaneTools {
  swarm_pane: [PaneRequest, SwarmPollSnapshot];
  app_poll_swarm: [PollRequest, PollResponse];
  app_manage_swarm: [ManageRequest, DoctorResponse | { ok?: boolean; status?: string; error?: string; name?: string; names?: string[] }];
  app_get_transcript: [SwarmTarget & { member: string; since_index?: number; limit?: number },
    { ok: boolean; member: string; total: number; offset: number; events: TranscriptEvent[] }];
  app_load_media: [SwarmTarget & { path: string; offset?: number; max_bytes?: number },
    { ok: boolean; mime_type: string; data_url?: string; chunk_base64?: string; offset?: number; next_offset?: number; total_bytes?: number; complete?: boolean; mtime_ms?: number }];
}
