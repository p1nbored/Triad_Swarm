import { esc } from "./utils.js";

/**
 * 22x18 integer-scaled pixel-art Bee sprite renderer (faithful to native Swarm hive.js).
 * Supports:
 *  - 2-frame flapping wings ("working" fast flap, "waiting_on" slow hover flap)
 *  - Folded wings ("landed" for still board avatars)
 *  - Folded wings + sleeping eyes + floating "Z" badge ("parked" for waiting members)
 *  - Golden royal crown with ruby center for coordinator / liaison bees
 */

export type BeeArtState = "working" | "waiting_on" | "parked" | "landed";

const HUE_PALETTE = [12, 150, 262, 330, 196, 228, 96, 28, 290, 175, 350, 60];

function hashName(s: string): number {
  let h = 7;
  for (let i = 0; i < s.length; i++) {
    h = (Math.imul(h, 31) + s.charCodeAt(i)) >>> 0;
  }
  return h;
}

export function isQueenMember(name: string, role?: string): boolean {
  const r = (role || "").toLowerCase();
  const n = (name || "").toLowerCase();
  return (
    r === "coordinator" ||
    r === "liaison" ||
    n === "coordinator" ||
    n.includes("master") ||
    n.includes("liaison")
  );
}

function hueOf(name: string, queen: boolean): number {
  if (queen) {
    return name.toLowerCase().includes("liaison") ? 214 : 46;
  }
  if (name === "user") return 196;
  if (name === "monitor") return 38;
  return HUE_PALETTE[hashName(String(name)) % HUE_PALETTE.length];
}

function hsl2hex(h: number, s: number, l: number): string {
  const hh = ((h % 360) + 360) % 360;
  const ss = s / 100;
  const ll = l / 100;
  const k = (n: number) => (n + hh / 30) % 12;
  const a = ss * Math.min(ll, 1 - ll);
  const f = (n: number) => ll - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return (
    "#" +
    [f(0), f(8), f(4)]
      .map((x) => Math.round(x * 255).toString(16).padStart(2, "0"))
      .join("")
  );
}

function shiftHue(h: number, target: number, amt: number): number {
  const d = ((target - h + 540) % 360) - 180;
  return h + d * amt;
}

interface ColorRamp {
  spec: string;
  hi: string;
  mid: string;
  sh: string;
  ol: string;
  skh: string;
  sk: string;
  skd: string;
}

function buildRamp(name: string, queen: boolean): ColorRamp {
  const h = hueOf(name, queen);
  return {
    spec: hsl2hex(shiftHue(h, 55, 0.28), 96, 90),
    hi: hsl2hex(shiftHue(h, 55, 0.18), 90, 74),
    mid: hsl2hex(h, 78, 60),
    sh: hsl2hex(shiftHue(h, 265, 0.22), 58, 44),
    ol: hsl2hex(shiftHue(h, 265, 0.35), 42, 19),
    skh: hsl2hex(shiftHue(h, 265, 0.15), 20, 30),
    sk: hsl2hex(shiftHue(h, 265, 0.3), 24, 18),
    skd: hsl2hex(shiftHue(h, 265, 0.45), 32, 10),
  };
}

export function beeAccentColor(name: string, role?: string): string {
  return hsl2hex(hueOf(name, isQueenMember(name, role)), 78, 60);
}

const HEX_BG_SVG = encodeURIComponent(
  `<svg xmlns='http://www.w3.org/2000/svg' width='28' height='24.25' viewBox='0 0 28 24.25'><path d='M14 0l12.12 7v14l-12.12 7L1.88 21V7z' fill='none' stroke='rgba(255,255,255,0.08)' stroke-width='1.2'/></svg>`
).replace(/'/g, "%27");

export function beeTileStyle(name: string, role?: string): string {
  const queen = isQueenMember(name, role);
  if (queen && !name.toLowerCase().includes("liaison")) {
    return `background:#1C1B22 url('data:image/svg+xml,${HEX_BG_SVG}')`;
  }
  const col = beeAccentColor(name, role);
  return `background:color-mix(in srgb, ${col} 22%, var(--sw-card, #ffffff))`;
}

function drawBeeToCanvas(
  cv: HTMLCanvasElement,
  name: string,
  queen: boolean,
  state: BeeArtState,
  frame: 0 | 1
): void {
  const W = 22;
  const H = 18;
  cv.width = W;
  cv.height = H;
  const c = cv.getContext("2d");
  if (!c) return;
  c.imageSmoothingEnabled = false;
  c.clearRect(0, 0, W, H);

  const R = buildRamp(name, queen);
  const landed = state === "parked" || state === "landed";
  const asleep = state === "parked";

  const P = (x: number, y: number, col: string) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    c.fillStyle = col;
    c.fillRect(x, y, 1, 1);
  };

  const cx = 11;
  const cy = 10.5;
  const rx = 7.3;
  const ry = 4.8;
  const inside = (x: number, y: number) => {
    const nx = (x + 0.5 - cx) / rx;
    const ny = (y + 0.5 - cy) / ry;
    return nx * nx + ny * ny <= 1;
  };

  const rawL = [-0.42, -0.62, 0.66];
  const Ln = Math.hypot(rawL[0], rawL[1], rawL[2]);
  const L = rawL.map((v) => v / Ln);
  const N4: Array<[number, number]> = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  const rows = (spec: Array<[number, number, number]>): Array<[number, number]> => {
    const pts: Array<[number, number]> = [];
    for (const [y, x0, x1] of spec) {
      for (let x = x0; x <= x1; x++) pts.push([x, y]);
    }
    return pts;
  };

  const drawWing = (pts: Array<[number, number]>, glint: boolean) => {
    const set = new Set(pts.map((p) => `${p[0]},${p[1]}`));
    for (const [x, y] of pts) {
      const edge = N4.some(([dx, dy]) => !set.has(`${x + dx},${y + dy}`));
      P(x, y, edge ? "rgba(140,160,192,0.9)" : "rgba(255,255,255,0.74)");
    }
    if (glint) {
      const inner = pts
        .filter(([x, y]) => !N4.some(([dx, dy]) => !set.has(`${x + dx},${y + dy}`)))
        .sort((a, b) => a[1] - b[1] || a[0] - b[0]);
      if (inner[0]) P(inner[0][0], inner[0][1], "#FFFFFF");
    }
  };

  let back: Array<[number, number]> | null = null;
  let front: Array<[number, number]>;
  if (landed) {
    front = rows([
      [5, 14, 17],
      [6, 13, 18],
    ]);
  } else if (frame === 0) {
    back = rows([
      [1, 16, 17],
      [2, 16, 18],
      [3, 15, 18],
      [4, 15, 17],
      [5, 15, 16],
    ]);
    front = rows([
      [0, 13, 14],
      [1, 12, 15],
      [2, 11, 15],
      [3, 11, 14],
      [4, 11, 13],
      [5, 11, 12],
    ]);
  } else {
    back = rows([
      [3, 16, 18],
      [4, 15, 19],
      [5, 16, 18],
    ]);
    front = rows([
      [3, 13, 16],
      [4, 12, 17],
      [5, 12, 17],
      [6, 13, 15],
    ]);
  }

  if (back) drawWing(back, false);

  const stripe = (x: number, y: number) => {
    const ny = (y + 0.5 - cy) / ry;
    const u = x + 0.5 + 1.15 * ny * ny;
    return (u > 10.6 && u < 12.5) || (u > 14.3 && u < 16.1) || u > 17.9;
  };

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!inside(x, y)) continue;
      const nx = (x + 0.5 - cx) / rx;
      const ny = (y + 0.5 - cy) / ry;
      const rr = Math.min(1, nx * nx + ny * ny);
      const nz = Math.sqrt(1 - rr);
      const I = nx * L[0] + ny * L[1] + nz * L[2];
      if (stripe(x, y)) {
        P(x, y, I > 0.8 ? R.skh : I > 0.3 ? R.sk : R.skd);
      } else {
        P(x, y, I > 0.965 ? R.spec : I > 0.78 ? R.hi : I > 0.26 ? R.mid : R.sh);
      }
    }
  }

  // Body outline
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (inside(x, y)) continue;
      const nbs = N4.filter(([dx, dy]) => inside(x + dx, y + dy));
      if (!nbs.length) continue;
      const nx = (x + 0.5 - cx) / rx;
      const ny = (y + 0.5 - cy) / ry;
      const n = Math.hypot(nx, ny) || 1;
      const d = (nx / n) * L[0] + (ny / n) * L[1];
      const nextToStripe = nbs.some(([dx, dy]) => stripe(x + dx, y + dy));
      P(x, y, d > 0.5 && !nextToStripe ? R.sh : R.ol);
    }
  }

  // Stinger
  P(19, 10, R.ol);
  P(20, 10, R.ol);

  // Face & blush
  if (asleep) {
    P(6, 10, R.ol);
    P(7, 10, R.ol);
  } else {
    P(6, 9, "#FFFFFF");
    P(7, 9, R.skd);
    P(6, 10, R.skd);
    P(7, 10, R.skd);
  }
  P(5, 11, "rgba(255,128,150,0.55)");
  P(4, 11, "rgba(255,128,150,0.35)");

  // Royal crown (coordinator / liaison) or antennae (workers)
  if (queen) {
    const g1 = "#F7CE5B";
    const g2 = "#FFE9A6";
    const g3 = "#C98A2B";
    for (const [x, y] of [
      [5, 5],
      [6, 5],
      [7, 5],
      [8, 5],
      [9, 5],
    ]) {
      P(x, y, g1);
    }
    P(5, 4, g2);
    P(7, 4, g2);
    P(9, 4, g2);
    P(7, 3, g2);
    P(5, 5, g3);
    P(9, 5, g3);
    P(7, 5, "#E4566A");
  } else {
    for (const [x, y] of [
      [7, 5],
      [6, 4],
      [5, 3],
    ]) {
      P(x, y, R.ol);
    }
    P(4, 3, R.sk);
    for (const [x, y] of [
      [9, 5],
      [9, 4],
      [9, 3],
    ]) {
      P(x, y, R.ol);
    }
    P(8, 2, R.sk);
  }

  drawWing(front, true);

  // Floating "Z" sleep pixel badge when parked
  if (asleep) {
    const zCol = "#8C90A6";
    for (const [x, y] of [
      [0, 0],
      [1, 0],
      [2, 0],
      [3, 0],
      [2, 1],
      [1, 2],
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 3],
    ]) {
      P(x, y, zCol);
    }
  }
}

const canvasCache = new Map<string, HTMLCanvasElement>();
const dataUrlCache = new Map<string, string>();

export function beeCanvas(
  name: string,
  role: string | undefined,
  state: BeeArtState,
  frame: 0 | 1
): HTMLCanvasElement {
  const queen = isQueenMember(name, role);
  const key = `${name}\0${queen ? "q" : "w"}\0${state}\0${frame}`;
  let cv = canvasCache.get(key);
  if (!cv) {
    if (canvasCache.size > 1024) {
      canvasCache.clear();
      dataUrlCache.clear();
    }
    cv = document.createElement("canvas");
    drawBeeToCanvas(cv, name, queen, state, frame);
    canvasCache.set(key, cv);
  }
  return cv;
}

export function beeDataUrl(
  name: string,
  role: string | undefined,
  state: BeeArtState,
  frame: 0 | 1
): string {
  const queen = isQueenMember(name, role);
  const key = `${name}\0${queen ? "q" : "w"}\0${state}\0${frame}`;
  let url = dataUrlCache.get(key);
  if (!url) {
    url = beeCanvas(name, role, state, frame).toDataURL("image/png");
    dataUrlCache.set(key, url);
  }
  return url;
}

export function memberStatusToBeeState(status?: string, killed?: boolean): BeeArtState {
  if (killed) return "landed";
  const st = (status || "waiting").toLowerCase();
  if (st === "working" || st === "running" || st === "active") return "working";
  if (st === "waiting_on" || st === "paused") return "waiting_on";
  if (st === "waiting" || st === "parked" || st === "stopped") return "parked";
  return "landed";
}

/**
 * Renders a 2-frame integer-scaled pixel bee (`sz-1x` = 22x18, `sz-2x` = 44x36, `sz-3x` = 66x54).
 */
export function renderBeeSpriteHtml(
  name: string,
  role?: string,
  artState: BeeArtState = "landed",
  sizeCls: "sz-1x" | "sz-2x" | "sz-3x" = "sz-2x"
): string {
  const f0 = beeDataUrl(name, role, artState, 0);
  const animated = artState === "working" || artState === "waiting_on";
  const f1 = animated ? beeDataUrl(name, role, artState, 1) : "";
  return `<span class="bee-sprite ${sizeCls}" data-bee-state="${esc(artState)}" aria-hidden="true">
    <img class="bee-f0" src="${f0}" alt="" />
    ${animated ? `<img class="bee-f1" src="${f1}" alt="" />` : ""}
  </span>`;
}

export function renderBeeBoardAvatarHtml(name: string, role?: string, title?: string): string {
  const style = beeTileStyle(name, role);
  const src = beeDataUrl(name, role, "landed", 0);
  return `<div class="msg-av bee" style="${esc(style)}" title="${esc(title || name)}" aria-hidden="true">
    <img src="${src}" alt="" width="22" height="18" style="image-rendering:pixelated" />
  </div>`;
}

export function renderBeeWorkerChipHtml(
  name: string,
  role?: string,
  isWorking = false
): string {
  const art: BeeArtState = isWorking ? "working" : "landed";
  return `<span class="bee-wchip" data-member-filter="${esc(name)}" title="Filter board by @${esc(name)}">
    ${renderBeeSpriteHtml(name, role, art, "sz-1x")}
    <span>@${esc(name)}</span>
  </span>`;
}
