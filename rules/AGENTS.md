When the user invokes `/triad`, requests a Claude Code or Codex CLI coordinator or workers, or continues an active Triad task, read and follow `~/.gemini/config/plugins/triad-swarm/skills/triad/SKILL.md` (relative path in plugin root: `skills/triad/SKILL.md`). Use the tools from the `triad_swarm` server for that run. Observer skills (`triad_monitor`, `triad_narrator`) apply only to workers assigned those roles.

By default Antigravity is `@coordinator` and directs the whole team, maintains the plan and talks to the user. Do not create a lead unless the user asks for one.

For a request such as “用astra作为协调者，你只负责跟我交互”, check `swarm({action:"status",swarm_dir:board})`. Reuse the active `lead` or appoint one with `swarm({action:"add",swarm_dir:board,role:"lead",model:"astra",brief})`. During delegation, `@lead` directs workers and observers, manages channels, title and plan, integrates changes and verifies the result. Antigravity stays `@coordinator`, reports progress to the user, and forwards user input and decisions to `@lead`. Only the host can appoint or retire the lead or close the run. Follow the triad skill for switching models and returning control.

Ordinary requests and direct edits proceed independently.
