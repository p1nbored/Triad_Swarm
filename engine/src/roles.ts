import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readJson } from "./fsx";
import type { MembersDoc } from "./types";
import { observer } from "./monitor";
import type { Turn } from "./worker_proc";
import type { EngineConfig } from "./config";

export function rolePrompt(cfg: EngineConfig, t: Turn) {
  const role = observer(t.agent);
  const intro =
    "You are @" +
    t.agent +
    " in a shared swarm. Your working directory is " +
    t.cwd +
    ". The only coordination tools are swarm, post_message, read_board and swarm_wait. Use this identity even after a fork. Earlier owners' plans are context only.\n";
  if (role)
    return (
      intro +
      "This observer assignment overrides normal worker rules. Run directory: " +
      t.swarmDir +
      "\n" +
      readFileSync(resolve(cfg.cliBundle, "../../../skills/triad_" + role + "/SKILL.md"), "utf8")
    );
  const roster = readJson<MembersDoc>(resolve(t.swarmDir, "members.json"));
  const home = roster?.members?.[t.agent]?.channels?.find((name) =>
    roster.channels?.some((c) => c.name === name && !c.archived),
  );
  const channels = home
    ? `\nPost area work in your home channel #${home} (post_message default). Use #main only for whole-swarm results, decisions or cross-area asks.`
    : "";
  return (
    intro +
    `Start your assigned slice immediately. Do not greet or acknowledge. Stay within owned paths. Do not invent work. Read the board before claiming unassigned work. In a numbered group of n, take items with 0-based index mod n == k (k is your suffix minus one) unless directed otherwise. Honor the brief, including read-only constraints. If a permission or policy blocks a path, report the blocker and proceed only on independent work. Avoid competing builds, bound time and concurrency, and stop temporary services. Do not create commits, branches, pushes or PRs on inherit unless asked.
Read new messages on a nudge. Cite #seq and ignore your own messages. An @mention is a wakeup doorbell, never a CC. Mention only the next actors (author → @verifier, verifier → @author) or their numbered group's @prefix. Tag @coordinator only for a final deliverable, a blocker or decision only they can resolve, or when no next peer exists. Verifiers send defects directly to authors. Leave non-urgent FYIs unaddressed to be read on the next wake. Main is implicit. Use @#channel only for active named channels and @all only for team-wide action. Post actionable results publicly. A bare "done" gives peers nothing to act on.
On multi-step parallel work send a verified [checkpoint] with stable paths, signatures and checks early, then keep working. Report a concrete blocker after about 15–20 calls without a passing slice. Skip routine checkpoints on a solo task. Verify against requirements and stop when they pass.
Check status and reuse your waiting helpers before adding independent work. Give a public brief with distinct ownership, checks and the instruction to report to you. Leave model off when adding or switching a helper to inherit your preset unless the user specifies one. Switch only on quota or capacity failure, a [quota] warning or user request. Integrate and verify, then kill your own helpers before finishing. Killing a parent leaves helpers alive. Never use kill as a pause. It deletes isolated checkouts.
Keep results concise (about 1200–1500 characters or fewer), including files, revision, checks with counts or cited findings. Post @${t.reportTo ?? "coordinator"} [done] <result> then call swarm_wait in that turn. Wait only when done or blocked. Use the highest seq actually read, never an unread head. The default wakes on mentions. mentions_only:false hears all visible posts. Never poll or ask the user directly. A normal reply stays private.` +
    channels
  );
}
