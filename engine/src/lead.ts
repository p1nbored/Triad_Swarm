import type { MembersDoc } from "./types";

export const LEAD = "lead";
// Older callers and transcript history use the original coordinator terminology.
export const EXTERNAL_COORDINATOR = LEAD;
export const APPOINTMENT_BOUNDARY = "New lead appointment";
export function isAppointmentBoundary(title?: string) {
  return title === APPOINTMENT_BOUNDARY || title === "New external coordinator appointment";
}

// "coordinator" is accepted only as a legacy add argument or on the fixed slot.
export function isLeadRole(role: unknown): role is "lead" | "coordinator" {
  return role === "lead" || role === "coordinator";
}

export function canonicalRole(name: string, role?: string): string {
  if (name === LEAD && isLeadRole(role)) return "lead";
  return role ?? (name === "coordinator" ? "coordinator" : "worker");
}

// A stopped or quota-paused lead keeps its appointment. Older runs can have
// an ordinary worker at the same address, so the role is also required.
export function externalLead(d: MembersDoc): typeof LEAD | undefined {
  const m = d.members[LEAD];
  return m && isLeadRole(m.role) && !m.killed && m.status !== "killed" ? LEAD : undefined;
}

export function canCoordinate(d: MembersDoc, name: string): boolean {
  if (d.status !== "active" || !Object.hasOwn(d.members, name)) return false;
  const m = d.members[name];
  return name === (externalLead(d) ?? "coordinator") && !m.killed && m.status !== "killed";
}

// Both status transports show the active commander first. Preserve the original
// member order when the host coordinates, including retired appointments.
export function statusRoster(d: MembersDoc) {
  const lead = externalLead(d) ?? null;
  const members = Object.entries(d.members);
  if (lead) members.sort(([a], [b]) => Number(b === lead) - Number(a === lead));
  return { lead, members };
}
