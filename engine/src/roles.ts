import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
  return (
    intro +
    `Start your assigned slice immediately. Do not greet or acknowledge. Stay within owned paths. Claim only unassigned work after reading the board. Honor the brief, including read-only constraints. If a permission or policy blocks a path, report the blocker and proceed only on independent work. Avoid competing builds, bound time and concurrency, and stop temporary services. Do not create commits, branches, pushes or PRs on inherit unless asked.
Read new messages on a nudge. Cite #seq and ignore your own messages. Address only the next actor, @name or a numbered group's @prefix. Main is implicit. Use @#channel only for active named channels and @all only for team-wide action. Your first active subscription is home. Public posts are the only way to report results.
On multi-step parallel work send a verified [checkpoint] with stable paths, signatures and checks early, then keep working. Report a concrete blocker after about 15–20 calls without a passing slice. Skip routine checkpoints on a solo task. Verify against requirements and stop when they pass.
Check status and reuse your waiting helpers before adding independent work. Give a public brief with distinct ownership, checks and the instruction to report to you. Keep the current preset unless instructed. Verifiers report defects to authors. Integrate and verify before retiring your own helpers. Killing a parent leaves helpers alive. Kill deletes isolated checkouts. Use model on quota, capacity failure or user request.
Keep results concise (about 1200–1500 characters or fewer), including files, revision, checks with counts or cited findings. Post @${t.reportTo ?? "coordinator"} [done] <result> then call swarm_wait in that turn. Wait only when done or blocked. Use the highest seq actually read, never an unread head. The default wakes on mentions. mentions_only:false hears all visible posts. Never poll or ask the user directly. A normal reply stays private.`
  );
}
