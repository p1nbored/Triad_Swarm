import { esc } from "./utils";
/* ---------- pixel bees ---------- */
const HUE: Record<string, number> = { coordinator: 46 };
function hsl2hex(h: number, s: number, l: number) {
  h = ((h % 360) + 360) % 360;
  s /= 100;
  l /= 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return (
    "#" +
    [f(0), f(8), f(4)]
      .map((x) =>
        Math.round(x * 255)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
const shiftHue = (h: number, target: number, amt: number) => {
  const d = ((target - h + 540) % 360) - 180;
  return h + d * amt;
};
function ramp(n: string) {
  const h = hueOf(n);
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
const tcol = (n: string) => hsl2hex(hueOf(n), 78, 60);
const hueOf = (n: string) =>
  Object.hasOwn(HUE, n)
    ? HUE[n]
    : [12, 150, 262, 330, 196, 228, 96, 28, 290, 175, 350, 60][hash(String(n)) % 12];
const hash = (s: string) => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
const HEXD = ((s: string) => encodeURIComponent(s).replace(/'/g, "%27"))(
  `<svg xmlns='http://www.w3.org/2000/svg' width='28' height='24.25' viewBox='0 0 28 24.25'><path d='M14 0l12.12 7v14l-12.12 7L1.88 21V7z' fill='none' stroke='rgba(255,255,255,0.08)' stroke-width='1.2'/></svg>`,
);
// Tiles tint the host card color so they work in light and dark themes.
const tileTint = (n: string) => `color-mix(in srgb, ${tcol(n)} 22%, var(--sw-card, #fff))`;
const hexBG = (n: string) =>
  n === "coordinator" ? `background:#1C1B22 url('data:image/svg+xml,${HEXD}')` : `background:${tileTint(n)}`;

function drawBee(cv: HTMLCanvasElement, name: string, state: string, frame: number) {
  const W = 22,
    H = 18;
  cv.width = W;
  cv.height = H;
  const c = cv.getContext("2d")!;
  c.imageSmoothingEnabled = false;
  c.clearRect(0, 0, W, H);
  const R = ramp(name),
    queen = name === "coordinator",
    landed = state === "parked" || state === "landed",
    asleep = state === "parked";
  const P = (x: number, y: number, col: string) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    c.fillStyle = col;
    c.fillRect(x, y, 1, 1);
  };
  const cx = 11,
    cy = 10.5,
    rx = 7.3,
    ry = 4.8;
  const inside = (x: number, y: number) => {
    const nx = (x + 0.5 - cx) / rx,
      ny = (y + 0.5 - cy) / ry;
    return nx * nx + ny * ny <= 1;
  };
  let L = [-0.42, -0.62, 0.66];
  const Ln = Math.hypot(...L);
  L = L.map((v) => v / Ln);
  const N4 = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  const rows = (spec: number[][]) => {
    const pts: number[][] = [];
    spec.forEach(([y, x0, x1]) => {
      for (let x = x0; x <= x1; x++) pts.push([x, y]);
    });
    return pts;
  };
  const drawWing = (pts: number[][], glint: boolean) => {
    const set = new Set(pts.map((p) => p.join(",")));
    pts.forEach(([x, y]) => {
      const edge = N4.some(([dx, dy]) => !set.has(x + dx + "," + (y + dy)));
      P(x, y, edge ? "rgba(140,160,192,0.9)" : "rgba(255,255,255,0.72)");
    });
    if (glint) {
      const tl = pts
        .filter(([x, y]) => !N4.some(([dx, dy]) => !set.has(x + dx + "," + (y + dy))))
        .sort((a, b) => a[1] - b[1] || a[0] - b[0]);
      if (tl[0]) P(tl[0][0], tl[0][1], "#FFFFFF");
    }
  };
  let back = null,
    front;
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
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      if (!inside(x, y)) continue;
      const nx = (x + 0.5 - cx) / rx,
        ny = (y + 0.5 - cy) / ry,
        rr = Math.min(1, nx * nx + ny * ny),
        nz = Math.sqrt(1 - rr);
      const I = nx * L[0] + ny * L[1] + nz * L[2];
      P(
        x,
        y,
        stripe(x, y)
          ? I > 0.8
            ? R.skh
            : I > 0.3
              ? R.sk
              : R.skd
          : I > 0.965
            ? R.spec
            : I > 0.78
              ? R.hi
              : I > 0.26
                ? R.mid
                : R.sh,
      );
    }
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      if (inside(x, y)) continue;
      const nbs = N4.filter(([dx, dy]) => inside(x + dx, y + dy));
      if (!nbs.length) continue;
      const nx = (x + 0.5 - cx) / rx,
        ny = (y + 0.5 - cy) / ry,
        n = Math.hypot(nx, ny);
      const d = (nx / n) * L[0] + (ny / n) * L[1];
      const nextToStripe = nbs.some(([dx, dy]) => stripe(x + dx, y + dy));
      P(x, y, d > 0.5 && !nextToStripe ? R.sh : R.ol);
    }
  // stinger
  P(19, 10, R.ol);
  P(20, 10, R.ol);
  // face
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
  // antennae or crown
  if (queen) {
    const g1 = "#F7CE5B",
      g2 = "#FFE9A6",
      g3 = "#C98A2B";
    [
      [5, 5],
      [6, 5],
      [7, 5],
      [8, 5],
      [9, 5],
    ].forEach(([x, y]) => P(x, y, g1));
    P(5, 4, g2);
    P(7, 4, g2);
    P(9, 4, g2);
    P(7, 3, g2);
    P(5, 5, g3);
    P(9, 5, g3);
    P(7, 5, "#E4566A");
  } else {
    [
      [7, 5],
      [6, 4],
      [5, 3],
    ].forEach(([x, y]) => P(x, y, R.ol));
    P(4, 3, R.sk);
    [
      [9, 5],
      [9, 4],
      [9, 3],
    ].forEach(([x, y]) => P(x, y, R.ol));
    P(8, 2, R.sk);
  }
  drawWing(front, true);
  if (asleep) {
    const z = "#8C90A6";
    [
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
    ].forEach(([x, y]) => P(x, y, z));
  }
}
// Cache each rendered 22x18 bee frame once in an offscreen canvas and blit via
// drawImage instead of re-running the per-pixel fillRect loops on every render.
const spriteCanvases = new Map<string, HTMLCanvasElement>();
function beeCanvas(n: string, st: string, frame: number) {
  const k = `${n}\0${st || ""}\0${frame}`;
  let cv = spriteCanvases.get(k);
  if (!cv) {
    if (spriteCanvases.size > 1024) spriteCanvases.clear();
    cv = document.createElement("canvas");
    drawBee(cv, n, st, frame);
    spriteCanvases.set(k, cv);
  }
  return cv;
}
function blitBee(dst: HTMLCanvasElement, n: string, st: string, frame: number) {
  const src = beeCanvas(n, st, frame);
  if (dst.width !== src.width) dst.width = src.width;
  if (dst.height !== src.height) dst.height = src.height;
  const c = dst.getContext("2d")!;
  c.imageSmoothingEnabled = false;
  c.clearRect(0, 0, src.width, src.height);
  c.drawImage(src, 0, 0);
}
const spriteTag = (n: string, state: string) =>
  `<span class="beebox" data-state="${esc(state || "working")}"><span class="beewrap" data-bee="${esc(n)}" data-state="${esc(state || "working")}"><canvas></canvas><canvas></canvas></span><i class="gsh"></i></span>`;
function paintSprites(el: Element) {
  el.querySelectorAll<HTMLElement>(".beewrap").forEach((w) => {
    const [a, b] = w.querySelectorAll("canvas");
    blitBee(a, w.dataset.bee!, w.dataset.state!, 0);
    blitBee(b, w.dataset.bee!, w.dataset.state!, 1);
  });
}

// Board avatars: one still (landed) bee per name, drawn once and reused as an <img>.
const beeImgs = new Map<string, string>();
function beeImg(n: string) {
  if (!beeImgs.has(n)) beeImgs.set(n, beeCanvas(n, "landed", 0).toDataURL());
  return beeImgs.get(n);
}

// Nudge each bee onto the device pixel grid so the sprites stay crisp. Reads
// all positions first (without the previous nudge), then writes.
function snapBees(root: Element) {
  const dpr = window.devicePixelRatio || 1;
  const boxes = [...root.querySelectorAll<HTMLElement>(".beebox")];
  const rects = boxes.map((b) => {
    const r = b.getBoundingClientRect();
    const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(b.style.transform || "");
    return { x: r.left - (m ? +m[1] : 0), y: r.top - (m ? +m[2] : 0) };
  });
  boxes.forEach((b, i) => {
    const fx = (rects[i].x * dpr) % 1,
      fy = (rects[i].y * dpr) % 1;
    const dx = (fx > 0.5 ? 1 - fx : -fx) / dpr,
      dy = (fy > 0.5 ? 1 - fy : -fy) / dpr;
    b.style.transform = Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01 ? `translate(${dx}px,${dy}px)` : "";
  });
}
let snapQueued = false;
const snapAll = () => {
  if (snapQueued) return;
  snapQueued = true;
  requestAnimationFrame(() => {
    snapQueued = false;
    document.querySelectorAll(".pane").forEach(snapBees);
  });
};
window.addEventListener("scroll", snapAll, { passive: true, capture: true });
window.addEventListener("resize", snapAll);
document.fonts?.addEventListener("loadingdone", snapAll);

export { beeImg, tcol, hexBG, spriteTag, paintSprites, snapBees };
