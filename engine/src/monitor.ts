import type { BoardMessage, MemberRecord, MembersDoc } from "./types";
import { externalLead } from "./lead";
import { mentionsOfRoster } from "./channels";

export const TICK_MS = 180000;
export function observer(name: string) {
  return /^(monitor|narrator)(?:-\d+)?$/.exec(name)?.[1];
}
// The named lead can address its closing summary to the user relay. An
// ordinary worker reporting [done] to its parent never closes the team.
function completed(d: MembersDoc, last?: BoardMessage) {
  if (!last || last.channel !== "main" || last.all || last.channel_mentions?.length) return false;
  const lead = externalLead(d);
  if (last.agent !== (lead ?? "coordinator")) return false;
  if (
    mentionsOfRoster(last.text, Object.keys(d.members)).mentions.some(
      (name) => !lead || name !== "coordinator",
    )
  )
    return false;
  return /^\s*(?:@coordinator\s+)?\[done\]/i.test(last.text);
}

export function stalled(d: MembersDoc, name: string, rows: BoardMessage[]) {
  const others = Object.entries(d.members).filter(([n, m]) => n !== name && !m.killed);
  const finished = rows.filter((p) => !p.control && !observer(p.agent)).at(-1);
  return (
    !completed(d, finished) &&
    others.some(([n]) => observer(n) !== "narrator") &&
    others.every(([, m]) => ["waiting", "stopped"].includes(m.status))
  );
}

export function monitorDue(m: MemberRecord, now = Date.now()) {
  return (
    m.role === "monitor" &&
    !!m.monitor &&
    !m.monitor.dormant &&
    m.monitor.next <= now &&
    m.quota_paused_at === undefined &&
    !m.killed
  );
}
// Timer ownership stays with the daemon. Scheduling never produces board posts.
export function prepareTick(d: MembersDoc, name: string, rows: BoardMessage[], now = Date.now()) {
  const m = d.members[name];
  const peers = Object.entries(d.members).filter(([n, p]) => n !== name && !p.killed);
  const last = rows.filter((p) => !p.control && !observer(p.agent)).at(-1);
  const signature = JSON.stringify([last?.seq, peers.map(([n, p]) => [n, p.status])]);
  const clock = (m.monitor ??= {
    next: 0,
    idle: 0,
    tick: 0,
    signature: "",
    alerts: 0,
    lastAlert: -3,
    dormant: false,
  });
  clock.next = (Math.floor(now / TICK_MS) + 1) * TICK_MS;
  clock.tick++;
  if (clock.signature !== signature) {
    clock.idle = 0;
    clock.alerts = 0;
    clock.lastAlert = -3;
  } else if (peers.every(([, p]) => p.status !== "working")) clock.idle++;
  clock.signature = signature;
  clock.dormant =
    completed(d, last) ||
    !peers.some(([n]) => observer(n) !== "narrator") ||
    (clock.idle >= 5 && (!clock.alerts || clock.alerts >= 3));
  m.wake_mode = clock.dormant ? "anything" : "mentions";
  return !clock.dormant;
}
export function authorizeAlert(d: MembersDoc, name: string, text: string, rows: BoardMessage[]) {
  const c = d.members[name].monitor;
  const targets = mentionsOfRoster(text, Object.keys(d.members));
  const who = targets.mentions[0];
  if (
    !c ||
    c.dormant ||
    !stalled(d, name, rows) ||
    c.alerts >= 3 ||
    c.tick - c.lastAlert < 3 ||
    !/^@[a-z0-9_-]+\s+\[stall\]/i.test(text) ||
    !/#\d+\b/.test(text) ||
    text.split("@").length !== 2 ||
    targets.all ||
    targets.mentions.length !== 1 ||
    observer(who) ||
    d.members[who].killed
  )
    throw Error("Monitor may only address one live member about a new whole-team stall, citing #seq");
  c.alerts++;
  c.lastAlert = c.tick;
}
