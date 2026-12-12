import type { MembersDoc, MemberRecord, OverviewDoc, BoardMessage, Runtime } from "../../engine/src/types";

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
export type MemberInfo = MemberRecord & { name: string; unread_count: number };
export type SwarmSummaryEntry = Pick<
  MembersDoc,
  "swarm_id" | "workspace" | "title" | "status" | "created_at" | "updated_at"
> & { swarm_dir: string };
export type TabId = "overview" | "board" | "members" | "graph";

export interface SwarmPollSnapshot {
  not_modified: boolean;
  etag: string;
  has_swarm: boolean;
  workspace: string | null;
  swarm_dir: string | null;
  swarm_id: string | null;
  status: MembersDoc["status"] | "idle";
  daemon_alive: boolean;
  is_delta: boolean;
  head_seq: number;
  total_messages: number;
  messages_offset: number;
  messages: BoardMessage[];
  channels: MembersDoc["channels"];
  members_state: (Pick<MembersDoc, "title" | "channels"> & { members: MemberInfo[] }) | null;
  overview: OverviewDoc | null;
  default_model?: string;
  configured_models: ConfiguredModelOption[];
  available_swarms: SwarmSummaryEntry[];
  server_time: string;
  initial_tab?: TabId;
}

export type {
  OverviewDoc,
  OverviewGroup,
  OverviewScreenshot,
  AttentionAlert,
  BoardMessage,
  ChannelInfo,
  TranscriptEvent,
} from "../../engine/src/types";
