import { ICONS } from "./icons.js";
import {
  type BeeArtState,
  beeDataUrl,
  isQueenMember,
  renderBeeSpriteHtml,
} from "./pixel_bee.js";
import type { BoardMessage, BoardPollSnapshot, MemberInfo, WorkstreamCard } from "./types.js";
import { esc } from "./utils.js";

export interface HiveUiState {
  zoom: number;
  selectedCellId: string | null;
}

type HiveMemberStatus =
  | "working"
  | "wait"
  | "needs"
  | "issue"
  | "done"
  | "idle"
  | "retired"
  | "unborn";

interface MemberHiveRuntime {
  st: HiveMemberStatus;
  who: string | null;
  info: MemberInfo;
}

interface HiveCell {
  id: string;
  title: string;
  subtitle: string;
  bees: string[];
  done: number;
  total: number;
  workstreams: WorkstreamCard[];
}

const HV_RING: Array<[number, number]> = [
  [0, -1],
  [1, -1],
  [1, 0],
  [0, 1],
  [-1, 1],
  [-1, 0],
];

const HV_FEW: Record<number, number[]> = {
  1: [0],
  2: [5, 1],
  3: [0, 2, 4],
  4: [5, 1, 4, 2],
  5: [5, 0, 1, 4, 2],
};

const ASK_RE = /\?|could you|can you|please|ping me|waiting on|need|review/i;

function computeAxialSlots(count: number): Array<[number, number]> {
  if (count < 1) return [];
  if (count < 6) {
    return (HV_FEW[count] || []).map((idx) => HV_RING[idx]);
  }
  const out: Array<[number, number]> = [];
  const dirs: Array<[number, number]> = [
    [1, 0],
    [0, 1],
    [-1, 1],
    [-1, 0],
    [0, -1],
    [1, -1],
  ];
  for (let ring = 1; out.length < count; ring++) {
    let q = 0;
    let r = -ring;
    for (const [dq, dr] of dirs) {
      for (let step = 0; step < ring; step++) {
        out.push([q, r]);
        q += dq;
        r += dr;
      }
    }
  }
  return out.slice(0, count);
}

function hexPath(cx: number, cy: number, radius: number, startAngleDeg = 0): string {
  let d = "";
  for (let k = 0; k < 6; k++) {
    const rad = ((startAngleDeg + 60 * k) * Math.PI) / 180;
    const x = cx + radius * Math.cos(rad);
    const y = cy + radius * Math.sin(rad);
    d += `${k === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
  }
  return `${d}Z`;
}

function wrapCellTitle(title: string, maxChars: number): string[] {
  const words = String(title || "").trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    if (cur && `${cur} ${w}`.length > maxChars) {
      lines.push(cur);
      cur = w;
    } else {
      cur = cur ? `${cur} ${w}` : w;
    }
  }
  if (cur) lines.push(cur);
  if (lines.length > 2) {
    lines.length = 2;
    lines[1] = `${lines[1].slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  return lines.length > 0 ? lines : ["Cell"];
}

function collectRoster(snap: BoardPollSnapshot): Map<string, MemberInfo> {
  const map = new Map<string, MemberInfo>();
  for (const m of snap.members_state?.members ?? []) {
    if (m.name === "monitor" || m.name === "user") continue;
    map.set(m.name, m);
  }
  for (const msg of snap.messages) {
    if (msg.agent === "monitor" || msg.agent === "user" || msg.agent === "system") continue;
    if (!map.has(msg.agent)) {
      map.set(msg.agent, {
        name: msg.agent,
        role: msg.role || "worker",
        model: msg.model || msg.agent,
        provider: "",
        status: "waiting",
        activity: "",
        steps: 0,
        last_read_seq: msg.seq,
        updated_at: msg.ts,
      });
    }
    for (const target of msg.mentions) {
      if (target === "all" || target === "monitor" || target === "user") continue;
      if (!map.has(target)) {
        map.set(target, {
          name: target,
          role: "worker",
          model: target,
          provider: "",
          status: "waiting",
          activity: "",
          steps: 0,
          last_read_seq: 0,
          updated_at: msg.ts,
        });
      }
    }
  }
  return map;
}

function computeHiveRuntime(
  snap: BoardPollSnapshot,
  slice: BoardMessage[],
  isLive: boolean
): {
  members: Map<string, MemberHiveRuntime>;
  leaders: string[];
  workers: string[];
  beam: BoardMessage | null;
} {
  const roster = collectRoster(snap);
  const leaders: string[] = [];
  const workers: string[] = [];

  for (const m of roster.values()) {
    if (isQueenMember(m.name, m.role)) leaders.push(m.name);
    else workers.push(m.name);
  }
  if (leaders.length === 0) {
    const fallbackLeader: MemberInfo = {
      name: "fable-master",
      role: "coordinator",
      model: "coordinator",
      provider: "",
      status: snap.mission_status === "running" ? "working" : "waiting",
      activity: snap.view?.headline || "Coordinating swarm",
      steps: 0,
      last_read_seq: 0,
      updated_at: snap.server_time,
    };
    roster.set(fallbackLeader.name, fallbackLeader);
    leaders.push(fallbackLeader.name);
  }

  const lastPostIdx = new Map<string, number>();
  const lastInIdx = new Map<string, number>();
  const born = new Set<string>(leaders);

  slice.forEach((msg, idx) => {
    born.add(msg.agent);
    lastPostIdx.set(msg.agent, idx);
    for (const t of msg.mentions) {
      if (t !== "all") {
        born.add(t);
        lastInIdx.set(t, idx);
      }
    }
  });

  const finished = snap.mission_status === "completed" || snap.mission_status === "aborted";
  const needsUser =
    !finished &&
    (snap.mission_status === "escalated" ||
      snap.pending_events.some((e) => e.type === "USER_ESCALATION"));

  const wsList = snap.view?.workstreams ?? [];
  const runtime = new Map<string, MemberHiveRuntime>();

  for (const [name, info] of roster.entries()) {
    const lp = lastPostIdx.get(name) ?? -1;
    const li = lastInIdx.get(name) ?? -1;
    let st: HiveMemberStatus = "idle";
    let who: string | null = null;

    if (!isLive && !born.has(name)) {
      st = "unborn";
    } else if (info.killed || info.status === "killed") {
      st = "retired";
    } else if (isLive) {
      const raw = (info.status || "waiting").toLowerCase();
      const owned = wsList.filter(
        (w) => w.owner === name || (w.owners && w.owners.includes(name))
      );
      if (isQueenMember(name, info.role) && needsUser) {
        st = "needs";
      } else if (finished) {
        st = isQueenMember(name, info.role) ? "idle" : "done";
      } else if (raw === "working" || raw === "running" || raw === "active") {
        st = "working";
        if (li >= 0 && slice[li]?.agent && slice[li].agent !== name) {
          who = slice[li].agent;
        }
      } else if (raw === "blocked" || raw === "failed" || raw === "error") {
        st = "issue";
      } else if (
        lp >= 0 &&
        slice[lp].mentions.length > 0 &&
        ASK_RE.test(slice[lp].text) &&
        (lastPostIdx.get(slice[lp].mentions[0]) ?? -1) <= lp
      ) {
        st = "wait";
        who = slice[lp].mentions[0];
      } else if ((info.unread_count ?? 0) > 0 && li >= 0) {
        st = "wait";
        who = slice[li].agent;
      } else if (
        !isQueenMember(name, info.role) &&
        owned.length > 0 &&
        owned.every((w) => w.status === "done" || w.status === "completed")
      ) {
        st = "done";
      } else {
        st = "idle";
      }
    } else {
      // Historical timeline replay cursor inference
      if (li > lp) {
        st = "working";
        who = slice[li]?.agent || null;
      } else if (
        lp >= 0 &&
        slice[lp].mentions.length > 0 &&
        ASK_RE.test(slice[lp].text) &&
        (lastPostIdx.get(slice[lp].mentions[0]) ?? -1) <= lp
      ) {
        st = "wait";
        who = slice[lp].mentions[0];
      } else if (lp >= 0 && slice.length - 1 - lp <= 2) {
        st = "working";
      } else if (lp >= 0 && !isQueenMember(name, info.role)) {
        st = "idle";
      }
    }

    if (who === name) who = null;
    runtime.set(name, { st, who, info });
  }

  const beam = slice.length > 0 ? slice[slice.length - 1] : null;
  return { members: runtime, leaders, workers, beam };
}

function buildHiveCells(
  snap: BoardPollSnapshot,
  rt: { members: Map<string, MemberHiveRuntime>; workers: string[] }
): HiveCell[] {
  const wsList = snap.view?.workstreams ?? [];
  const cells: HiveCell[] = [];

  if (wsList.length > 0) {
    const homed = new Set<string>();
    for (const w of wsList.slice(0, 24)) {
      const owners = Array.from(
        new Set([
          ...(w.owner ? [w.owner] : []),
          ...(Array.isArray(w.owners) ? w.owners : []),
        ])
      ).filter((n) => rt.workers.includes(n));
      const bees: string[] = [];
      for (const o of owners) {
        if (!homed.has(o)) {
          bees.push(o);
          homed.add(o);
        }
      }
      const isDone = w.status === "done" || w.status === "completed";
      cells.push({
        id: `ws:${w.id}`,
        title: w.title || w.id,
        subtitle: w.summary || (w.squad ? `Squad: ${w.squad}` : ""),
        bees,
        done: isDone ? 1 : 0,
        total: 1,
        workstreams: [w],
      });
    }
    const rest = rt.workers.filter((n) => !homed.has(n));
    if (rest.length > 0) {
      const settled = rest.filter((n) => {
        const st = rt.members.get(n)?.st;
        return st === "done" || st === "retired";
      }).length;
      cells.push({
        id: "_other",
        title: "Peer & Review",
        subtitle: "Swarm helpers, reviewers, and on-board peers",
        bees: rest,
        done: settled,
        total: rest.length,
        workstreams: [],
      });
    }
    return cells;
  }

  // Check if custom #channels exist with subscribed workers
  const customChannels = (snap.channels ?? []).filter((c) => c.name !== "main" && !c.archived);
  if (customChannels.length > 0 && rt.workers.length > 0) {
    const homed = new Set<string>();
    for (const ch of customChannels) {
      const subbed = rt.workers.filter((n) => {
        const chans = rt.members.get(n)?.info.channels;
        return Array.isArray(chans) && chans.includes(ch.name);
      });
      for (const s of subbed) homed.add(s);
      cells.push({
        id: `ch:${ch.name}`,
        title: `#${ch.name}`,
        subtitle: ch.topic || `Channel created by @${ch.created_by}`,
        bees: subbed,
        done: subbed.filter((n) => rt.members.get(n)?.st === "done").length,
        total: Math.max(1, subbed.length),
        workstreams: [],
      });
    }
    const mainBees = rt.workers.filter((n) => !homed.has(n));
    if (mainBees.length > 0) {
      cells.push({
        id: "ch:main",
        title: "#main",
        subtitle: "Default swarm coordination channel",
        bees: mainBees,
        done: mainBees.filter((n) => rt.members.get(n)?.st === "done").length,
        total: mainBees.length,
        workstreams: [],
      });
    }
    return cells;
  }

  // Group workers by live honeycomb state (matches native Swarm fallback)
  const buckets: Array<{ id: string; title: string; sub: string; pick: (st: HiveMemberStatus) => boolean }> = [
    {
      id: "_Working",
      title: "Working",
      sub: "Actively executing tasks or responding to @mentions",
      pick: (st) => st === "working",
    },
    {
      id: "_Waiting",
      title: "Waiting",
      sub: "Awaiting peer @mention reply or review",
      pick: (st) => st === "wait" || st === "issue",
    },
    {
      id: "_Resting",
      title: "Parked",
      sub: "Sleeping at 0 tokens until woken by @mention",
      pick: (st) => st === "idle",
    },
    {
      id: "_Done",
      title: "Done",
      sub: "Completed or retired workers",
      pick: (st) => st === "done" || st === "retired",
    },
  ];

  for (const b of buckets) {
    const bees = rt.workers.filter((n) => b.pick(rt.members.get(n)?.st || "idle"));
    if (bees.length > 0) {
      cells.push({
        id: b.id,
        title: b.title,
        subtitle: b.sub,
        bees,
        done: b.id === "_Done" ? bees.length : 0,
        total: bees.length,
        workstreams: [],
      });
    }
  }

  if (cells.length === 0) {
    cells.push({
      id: "_Standby",
      title: "Squad Bay",
      subtitle: "Spawn workers from Members tab or dispatch /triad slices",
      bees: [],
      done: 0,
      total: 1,
      workstreams: [],
    });
  }

  return cells;
}

function statusLabel(st: HiveMemberStatus, who: string | null): string {
  switch (st) {
    case "working":
      return who ? `Working for @${who}` : "Working";
    case "wait":
      return who ? `Waiting on @${who}` : "Waiting";
    case "needs":
      return "Needs your input";
    case "issue":
      return "Blocked / Issue";
    case "done":
      return "Done";
    case "retired":
      return "Retired";
    case "unborn":
      return "Not started yet";
    default:
      return "Parked (0 tokens)";
  }
}

export function renderHiveMapHtml(
  snap: BoardPollSnapshot,
  hiveState: HiveUiState,
  slice: BoardMessage[],
  isLive: boolean
): string {
  const rt = computeHiveRuntime(snap, slice, isLive);
  const cells = buildHiveCells(snap, rt);
  const slots = computeAxialSlots(cells.length);

  const K = Math.sqrt(3) / 2;
  const ux = (q: number) => 1.5 * q;
  const uy = (q: number, r: number) => 2 * K * (r + q / 2);

  const xs = [0, ...slots.map(([q]) => ux(q))];
  const ys = [0, ...slots.map(([q, r]) => uy(q, r))];
  const spanX = Math.max(...xs) - Math.min(...xs) + 2;
  const spanY = Math.max(...ys) - Math.min(...ys) + 2 * K;

  const baseWidth = 640;
  const fit = (baseWidth - 16) / Math.max(2, spanX);
  const gap = fit < 48 ? 4 : 8;
  const rFit = Math.max(26, Math.min(102, fit - gap / 2));
  const zoom = Math.max(1, Math.min(2.8, hiveState.zoom || 1));
  const R = Math.min(112, rFit * zoom);
  const G = R + gap / 2;
  const mode: "full" | "mid" | "tiny" = R >= 74 ? "full" : R >= 42 ? "mid" : "tiny";

  const stageW = Math.max(baseWidth, Math.ceil(spanX * G + 24));
  const stageH = Math.max(250, Math.ceil(spanY * G + 24));
  const ox = stageW / 2 - ((Math.max(...xs) + Math.min(...xs)) / 2) * G;
  const oy = 12 + K * R - Math.min(...ys) * G;

  const selCell = cells.find((c) => c.id === hiveState.selectedCellId) ?? null;

  const allDone = cells.reduce((acc, c) => acc + c.done, 0);
  const allTotal = Math.max(1, cells.reduce((acc, c) => acc + c.total, 0));
  const hubNeeds = rt.leaders.some((l) => rt.members.get(l)?.st === "needs");

  const cellPaths: string[] = [];
  const textEls: string[] = [];
  let selRingSvg = "";

  const beePositions = new Map<
    string,
    { x: number; y: number; size: "sz-3x" | "sz-2x" | "sz-1x" }
  >();

  const pushHexCell = (
    cx: number,
    cy: number,
    frac: number,
    cls: string,
    cellId: string,
    tip: string
  ) => {
    const clamped = Math.max(0, Math.min(1, frac));
    const fullCls = clamped >= 1 && !/busy|warn|bad/.test(cls) ? " full" : "";
    cellPaths.push(
      `<path class="hv-cell${fullCls}${cls ? ` ${cls}` : ""}" data-hive-cell="${esc(cellId)}" d="${hexPath(cx, cy, R, 0)}"><title>${esc(tip)}</title></path>`
    );
    if (clamped > 0) {
      cellPaths.push(
        `<path class="hv-prog" pathLength="1" stroke-dasharray="${clamped.toFixed(3)} 1" d="${hexPath(cx, cy, R - 2.2, -120)}" />`
      );
    }
  };

  // Center (0, 0) Coordinator Hub
  pushHexCell(
    ox,
    oy,
    allDone / allTotal,
    "hub",
    "__hub__",
    `Command Hub · ${allDone}/${allTotal} done`
  );

  rt.leaders.forEach((leader, idx) => {
    const spread = rt.leaders.length > 1 ? (idx - (rt.leaders.length - 1) / 2) * (mode === "full" ? 38 : 26) : 0;
    beePositions.set(leader, {
      x: ox + spread,
      y: oy - (mode === "full" ? R * 0.14 : 6),
      size: mode === "full" && rt.leaders.length === 1 ? "sz-3x" : "sz-2x",
    });
  });

  if (mode === "full") {
    textEls.push(
      `<text class="hv-t" x="${ox.toFixed(1)}" y="${(oy + R * 0.44).toFixed(1)}">Command</text>`,
      `<text class="hv-n${hubNeeds ? " warn" : ""}" x="${ox.toFixed(1)}" y="${(oy + R * 0.44 + 14).toFixed(1)}">${
        hubNeeds ? "Needs you" : `${allDone} of ${allTotal} done`
      }</text>`
    );
  } else {
    textEls.push(
      `<text class="hv-n sm${hubNeeds ? " warn" : ""}" x="${ox.toFixed(1)}" y="${(oy + R * 0.6).toFixed(1)}">${
        hubNeeds ? "Needs you" : `${allDone}/${allTotal}`
      }</text>`
    );
  }

  // Surrounding spiral cells
  cells.forEach((cell, idx) => {
    const [q, r] = slots[idx];
    const cx = ox + ux(q) * G;
    const cy = oy + uy(q, r) * G;

    const states = cell.bees.map((n) => rt.members.get(n)?.st || "idle");
    const tint = states.includes("issue")
      ? "bad"
      : states.includes("wait")
        ? "warn"
        : states.includes("working")
          ? "busy"
          : "";
    const isSel = selCell?.id === cell.id;
    const frac = cell.total > 0 ? cell.done / cell.total : 0;
    const tip = `${cell.title} · ${cell.done}/${cell.total} done${
      cell.bees.length ? ` · ${cell.bees.map((b) => `@${b}`).join(", ")}` : ""
    }`;

    pushHexCell(
      cx,
      cy,
      frac,
      `${mode === "tiny" ? tint : ""}${isSel ? " sel" : ""}`.trim(),
      cell.id,
      tip
    );

    if (isSel) {
      selRingSvg = `<path class="hv-selring" d="${hexPath(cx, cy, R + 2, 0)}" />`;
    }

    const bornBees = cell.bees.filter((n) => rt.members.get(n)?.st !== "unborn");
    if (mode === "full") {
      const lines = wrapCellTitle(cell.title, R >= 90 ? 15 : 12);
      const ty = cy - K * R + (lines.length > 1 ? 21 : 26);
      lines.forEach((ln, li) => {
        textEls.push(
          `<text class="hv-t" x="${cx.toFixed(1)}" y="${(ty + li * 13.5).toFixed(1)}">${esc(ln)}</text>`
        );
      });
      textEls.push(
        `<text class="hv-n" x="${cx.toFixed(1)}" y="${(ty + lines.length * 13.5).toFixed(1)}">${cell.done}/${cell.total}</text>`
      );

      const perRow = Math.min(3, Math.max(2, Math.floor((1.6 * R) / 48)));
      const maxShown = perRow * 2;
      const shown = bornBees.slice(0, maxShown);
      const rows =
        shown.length > perRow ? [shown.slice(0, perRow), shown.slice(perRow)] : [shown];
      const slotW = Math.min(50, (1.55 * R) / perRow);
      const rowGap = 38;
      const centerY = cy + R * 0.16;
      rows.forEach((rw, ri) => {
        rw.forEach((bName, j) => {
          const bx = cx + (j - (rw.length - 1) / 2) * slotW;
          const by = centerY + (ri - (rows.length - 1) / 2) * rowGap;
          beePositions.set(bName, { x: bx, y: by, size: "sz-2x" });
        });
      });
      if (bornBees.length > shown.length) {
        textEls.push(
          `<text class="hv-n sm" x="${(cx + R * 0.52).toFixed(1)}" y="${(cy + R * 0.52).toFixed(1)}">+${
            bornBees.length - shown.length
          }</text>`
        );
      }
    } else if (mode === "mid") {
      const shortTitle =
        cell.title.length > 11 ? `${cell.title.slice(0, 10).trimEnd()}…` : cell.title;
      const ty = cy - K * R + 16;
      textEls.push(
        `<text class="hv-t sm" x="${cx.toFixed(1)}" y="${ty.toFixed(1)}">${esc(shortTitle)}</text>`,
        `<text class="hv-n sm" x="${cx.toFixed(1)}" y="${(ty + 11).toFixed(1)}">${cell.done}/${cell.total}</text>`
      );
      const shown = bornBees.slice(0, 3);
      shown.forEach((bName, j) => {
        beePositions.set(bName, {
          x: cx + (j - (shown.length - 1) / 2) * 22,
          y: cy + R * 0.28,
          size: "sz-1x",
        });
      });
    } else if (bornBees[0]) {
      beePositions.set(bornBees[0], { x: cx, y: cy, size: "sz-1x" });
    }
  });

  // Waiting arrows & message beam links
  const linkEls: string[] = [];
  const padFor = (sz: "sz-3x" | "sz-2x" | "sz-1x") =>
    sz === "sz-3x" ? 32 : sz === "sz-2x" ? 22 : 13;

  const drawCurvedLink = (fromName: string, toName: string, kind: "wait" | "beam") => {
    const a = beePositions.get(fromName);
    const b = beePositions.get(toName);
    if (!a || !b) return;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy) || 1;
    const pa = padFor(a.size);
    const pb = padFor(b.size);
    if (dist < pa + pb + 8) return;

    const vx = dx / dist;
    const vy = dy / dist;
    const x1 = a.x + vx * pa;
    const y1 = a.y + vy * pa;
    const x2 = b.x - vx * pb;
    const y2 = b.y - vy * pb;
    const bend = Math.min(24, (dist - pa - pb) * 0.18);
    const mx = (x1 + x2) / 2 - vy * bend;
    const my = (y1 + y2) / 2 + vx * bend;
    const d = `M${x1.toFixed(1)} ${y1.toFixed(1)} Q${mx.toFixed(1)} ${my.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;

    linkEls.push(`<path class="hv-ln ${kind}" d="${d}" />`);
    if (kind === "wait") {
      const hl = Math.hypot(x2 - mx, y2 - my) || 1;
      const tx = (x2 - mx) / hl;
      const ty = (y2 - my) / hl;
      const bx = x2 - tx * 8;
      const by = y2 - ty * 8;
      linkEls.push(
        `<path class="hv-ah" d="M${x2.toFixed(1)} ${y2.toFixed(1)} L${(bx - ty * 3.5).toFixed(1)} ${(by + tx * 3.5).toFixed(1)} L${(bx + ty * 3.5).toFixed(1)} ${(by - tx * 3.5).toFixed(1)} Z" />`
      );
    } else {
      linkEls.push(
        `<circle class="hv-bd" r="3">
          <animateMotion dur="0.85s" repeatCount="indefinite" path="${d}" />
        </circle>`
      );
    }
  };

  for (const [name, m] of rt.members.entries()) {
    if (m.st === "wait" && m.who && beePositions.has(name) && beePositions.has(m.who)) {
      drawCurvedLink(name, m.who, "wait");
    }
  }

  if (rt.beam && beePositions.has(rt.beam.agent)) {
    const targets = rt.beam.all
      ? Array.from(beePositions.keys()).filter((n) => n !== rt.beam!.agent)
      : rt.beam.mentions;
    for (const t of targets) {
      if (beePositions.has(t) && t !== rt.beam.agent) {
        drawCurvedLink(rt.beam.agent, t, "beam");
      }
    }
  }

  // Positioned pixel-bee buttons
  const beeNodesHtml = Array.from(beePositions.entries())
    .map(([name, pos]) => {
      const m = rt.members.get(name);
      if (!m || m.st === "unborn") return "";
      const art: BeeArtState =
        m.st === "working"
          ? "working"
          : m.st === "wait"
            ? "waiting_on"
            : m.st === "idle"
              ? "parked"
              : "landed";
      const dims =
        pos.size === "sz-3x" ? [66, 54] : pos.size === "sz-2x" ? [44, 36] : [22, 18];
      const left = Math.round(pos.x - dims[0] / 2);
      const top = Math.round(pos.y - dims[1] / 2);
      const lbl = statusLabel(m.st, m.who);
      const tip = `@${name} (${m.info.model}) · ${lbl}`;

      return `<button type="button"
        class="hv-bee ${m.st} ${pos.size}"
        data-member-filter="${esc(name)}"
        style="transform:translate(${left}px, ${top}px)"
        title="${esc(tip)}">
        ${renderBeeSpriteHtml(name, m.info.role, art, pos.size)}
        <i class="hv-dot"></i>
        ${mode === "full" && !isQueenMember(name, m.info.role) ? `<span class="hv-nm">@${esc(name)}</span>` : ""}
      </button>`;
    })
    .join("");

  // Selected cell inspection card
  const detailCardHtml = selCell
    ? `<section class="hv-card">
        <div class="hv-card-head">
          <div>
            <strong class="hv-card-title">${esc(selCell.title)}</strong>
            ${selCell.subtitle ? `<div class="hv-card-sub">${esc(selCell.subtitle)}</div>` : ""}
          </div>
          <span class="phase-step-badge">${selCell.bees.length} bee${selCell.bees.length === 1 ? "" : "s"} · ${selCell.done}/${selCell.total} done</span>
          <button type="button" class="icon-btn" id="hive-close-cell" title="Close cell details">${ICONS.close}</button>
        </div>
        ${
          selCell.bees.length > 0
            ? `<div class="hv-bee-rows">
                ${selCell.bees
                  .map((n) => {
                    const m = rt.members.get(n);
                    if (!m) return "";
                    const lbl = statusLabel(m.st, m.who);
                    return `<div class="hv-bee-row">
                      <img src="${beeDataUrl(n, m.info.role, m.st === "idle" ? "parked" : "landed", 0)}" width="44" height="36" alt="" style="image-rendering:pixelated;flex:none" />
                      <div style="flex:1;min-width:0">
                        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                          <strong>@${esc(n)}</strong>
                          <span class="model-badge">${esc(m.info.model)}</span>
                          <span class="prov-badge">${esc(m.info.role)}</span>
                        </div>
                        <div class="ts" style="margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">
                          ${esc(m.info.activity || lbl)}
                        </div>
                      </div>
                      <span class="hv-status-tag ${m.st}">${esc(lbl)}</span>
                      <button type="button" class="ghost-btn" data-msg-member="${esc(n)}" title="Message @${esc(n)} on Board">
                        ${ICONS.chat}<span>@Ping</span>
                      </button>
                    </div>`;
                  })
                  .join("")}
              </div>`
            : `<p style="margin:8px 0 0;font-size:var(--text-xs);color:var(--sw-fg-muted)">No worker bees assigned to this cell yet.</p>`
        }
      </section>`
    : "";

  return `<div>
    <div class="hv-viewport ${zoom > 1.01 ? "zoomed" : ""}" id="hive-viewport">
      <div class="hv-stage" style="width:${stageW}px;height:${stageH}px">
        <svg id="triad-graph-svg" class="hv-svg" viewBox="0 0 ${stageW} ${stageH}" xmlns="http://www.w3.org/2000/svg">
          ${cellPaths.join("\n")}
          ${selRingSvg}
          ${linkEls.join("\n")}
          ${textEls.join("\n")}
        </svg>
        <div class="hv-bees-layer">${beeNodesHtml}</div>
      </div>
    </div>

    <div class="hv-legend">
      <span><i class="hv-key-line done"></i>Tasks done</span>
      <span><i class="hv-key-line beam"></i>Message beam</span>
      <span><i class="hv-key-line wait"></i>Waiting on @peer</span>
      <span class="spacer"></span>
      <span class="ts">Click any honeycomb cell to inspect its bees</span>
    </div>

    ${detailCardHtml}
  </div>`;
}
