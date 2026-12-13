import type { MembersDoc } from "./types";

export const EXTERNAL_COORDINATOR = "lead";
export const APPOINTMENT_BOUNDARY = "New external coordinator appointment";

// A stopped or quota-paused lead keeps its appointment. Older runs can have
// an ordinary worker at the same address, so the role is also required.
export function externalLead(d: MembersDoc): string | undefined {
  const m = d.members[EXTERNAL_COORDINATOR];
  return m?.role === "coordinator" && !m.killed && m.status !== "killed" ? EXTERNAL_COORDINATOR : undefined;
}

export function canCoordinate(d: MembersDoc, name: string): boolean {
  if (d.status === "closed" || !Object.hasOwn(d.members, name)) return false;
  if (name !== "coordinator") return name === externalLead(d);
  const host = d.members.coordinator;
  return !host.killed && host.status !== "killed";
}
