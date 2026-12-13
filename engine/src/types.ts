export type Runtime = "claude" | "codex";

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
  time?: string;
  via_channel?: string[];
  request_id?: string;
  agent: string;
  role?: string;
  model?: string;
  text: string;
  mentions: string[];
  channel_mentions?: string[];
  all?: boolean;
  refs: number[];
  channel: string;
  kind?: "post" | "brief" | "system" | "control";
  control?: ChannelControl | null;
}

// Both add entry points accept the legacy alias. MemberRecord also supports
// observer and legacy roles that callers cannot select directly.
export const ADD_ROLES = ["worker", "lead", "coordinator"] as const;
export type AddRole = (typeof ADD_ROLES)[number];
export type MemberStatus = "working" | "waiting" | "stopped" | "killed";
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
  conversation_id?: string;
  last_park_blocked_seq?: number;
  wait_since_seq?: number;
  claimed_seq?: number;
  delivered_seq?: number;
  retry_after_seq?: number;
  pending_run?: string;
  parked_turn?: boolean;
  monitor?: {
    next: number;
    idle: number;
    signature: string;
    dormant: boolean;
    alerts: number;
    lastAlert: number;
    tick: number;
  };
  cleanup_pending?: boolean;
  turns?: number;
  brief_seq?: number;
  read_seqs?: number[];
  quota_paused_at?: number;
  wake_mode?: WakeMode;
  wait_since?: string | null;
  channels?: string[] | null;
  added_by?: string;
  workspace_mode?: WorkspaceMode;
  worktree_path?: string | null;
  branch_name?: string | null;
  model_alias?: string;
  reasoning_effort?: string | null;
  session_id?: string | null;
  session_runtime?: Runtime | null;
  forked_from?: string | null;
  pending_fork_session?: { runtime: Runtime; session_id: string } | null;
  active_pid?: number | null;
  error?: string | null;
  brief?: string;
  killed?: boolean;
  updated_at: string;
}

export interface MembersDoc {
  swarm_id: string;
  workspace: string;
  title: string;
  status: "active" | "closed";
  format_version?: number;
  daemon_pid?: number | null;
  codex_server_pid?: number | null;
  created_at: string;
  updated_at: string;
  channels: ChannelInfo[];
  members: Record<string, MemberRecord>;
}

export interface OverviewGroup {
  id: string;
  title: string;
  status: "queued" | "running" | "done" | "blocked";
  owners: string[];
  summary?: string;
  files?: string[];
  refs?: number[];
}

export interface OverviewScreenshot {
  id: string;
  path: string;
  caption: string;
  route?: string;
  ts?: string;
  agent?: string;
  seq?: number;
}

export interface AttentionAlert {
  id: string;
  kind: string;
  title: string;
  detail?: string;
  agent?: string;
  seq?: number;
  ts: string;
}

export interface OverviewDoc {
  version: 1;
  as_of_seq: number;
  goal: string;
  summary?: string;
  groups: OverviewGroup[];
  screenshots: OverviewScreenshot[];
  attention: AttentionAlert[];
  updated_at: string;
}

export interface TranscriptEvent {
  ts: string;
  kind: "prompt" | "thinking" | "tool_use" | "command" | "file_change" | "text" | "error" | "system";
  title?: string;
  text: string;
  turn?: number;
  type?: "USER_INPUT" | "PLANNER_RESPONSE" | "GENERIC" | "ERROR_MESSAGE";
  status?: "DONE" | "RUNNING" | "ERROR";
  step_index?: number;
  background?: boolean;
}
