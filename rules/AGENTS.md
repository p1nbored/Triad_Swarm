When the user invokes `/triad`, requests a Claude Code or Codex CLI coordinator or workers, or continues an active Triad task, follow `skills/triad/SKILL.md`. Use the tools from the `triad_swarm` server for that run. Observer skills apply only to workers assigned those roles.

For a request such as “用astra作为协调者，你只负责跟我交互”, Antigravity appoints `@lead` via `swarm({action:"add",swarm_dir:board,role:"coordinator",model:"astra",brief})` after checking status. Reuse a matching `external_coordinator`. The host stays `@coordinator`, handles user communication, watches the board and relays requests to the named lead. That lead manages the plan and team using its own run-bound tools. For replacement or handback follow the triad skill. Only the host appoints or retires a coordinator.

Ordinary requests and direct edits proceed independently.
