import { readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson, withFileLock } from "./fsx";
import { canCoordinate, externalLead } from "./lead";
import { readMembersDoc } from "./board_store";

export interface Plan {
  goal: { title: string; line: string };
  tasks: Record<string, string>;
  threads: { id: string; title: string; goal: string; tasks: string[] }[];
}
const nonempty = (s: unknown): s is string => typeof s === "string" && !!s.trim();
function exact(v: unknown, keys: string[]) {
  return (
    !!v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.keys(v).length === keys.length &&
    keys.every((k) => Object.hasOwn(v, k))
  );
}
export function validatePlan(v: unknown): Plan {
  const p = v as Plan;
  if (Buffer.byteLength(JSON.stringify(v, null, 2) + "\n") > 65536) throw Error("Plan exceeds 64 KiB");
  if (
    !exact(p, ["goal", "tasks", "threads"]) ||
    !exact(p.goal, ["title", "line"]) ||
    !nonempty(p.goal.title) ||
    !nonempty(p.goal.line) ||
    !p.tasks ||
    typeof p.tasks !== "object" ||
    Array.isArray(p.tasks) ||
    !Object.entries(p.tasks).every(([name, s]) => /^[a-z0-9][a-z0-9_-]{0,23}$/.test(name) && nonempty(s)) ||
    !Array.isArray(p.threads) ||
    p.threads.length > 6
  )
    throw Error("Invalid plan");
  const ids = new Set(),
    names = new Set();
  for (const t of p.threads) {
    if (
      !exact(t, ["id", "title", "goal", "tasks"]) ||
      !nonempty(t.id) ||
      ids.has(t.id) ||
      !nonempty(t.title) ||
      !nonempty(t.goal) ||
      !Array.isArray(t.tasks) ||
      !t.tasks.length
    )
      throw Error("Invalid plan thread");
    ids.add(t.id);
    for (const n of t.tasks) {
      if (!nonempty(n) || !Object.hasOwn(p.tasks, n) || names.has(n))
        throw Error("Invalid or duplicate plan task");
      names.add(n);
    }
  }
  if (names.size !== Object.keys(p.tasks).length) throw Error("Unassigned plan task");
  return p;
}
export function writePlan(dir: string, v: unknown, agent: string) {
  // Serialize authorization and task coverage with retirement and roster changes.
  return withFileLock(join(dir, "members.json.lock"), () => {
    const d = readMembersDoc(dir);
    if (d.format_version !== 2 || d.status !== "active") throw Error("Requires an active run");
    if (!canCoordinate(d, agent))
      throw Error(
        externalLead(d)
          ? "Only @lead can write the plan. Relay user requests from @coordinator to @lead."
          : "Only @coordinator can write the plan.",
      );
    const plan = validatePlan(v);
    for (const n of Object.keys(plan.tasks))
      if (!Object.hasOwn(d.members, n) || d.members[n].role !== "worker")
        throw Error("Unknown task worker: " + n);
    for (const [name, m] of Object.entries(d.members))
      if (!m.killed && m.role === "worker" && !Object.hasOwn(plan.tasks, name))
        throw Error("Missing plan worker: " + name);
    atomicWriteJson(join(dir, "plan.json"), plan);
    return { status: "planned" };
  });
}
export function readSmall(dir: string, name: string) {
  const file = join(dir, name);
  try {
    if (realpathSync(file) !== file) return null;
    const s = statSync(file);
    if (!s.isFile() || s.size > 65536) return null;
    return { text: readFileSync(file, "utf8"), mtime: s.mtimeMs };
  } catch {
    return null;
  }
}
export function readPlan(dir: string) {
  try {
    return validatePlan(JSON.parse(readSmall(dir, "plan.json")?.text ?? ""));
  } catch {
    return null;
  }
}
