// Size in axial coordinates so both replay and live layout use the same zoom clamp.
export function fitHive(W: number, slots: [number, number][], K: number, requested: number) {
  const ux = (q: number) => 1.5 * q,
    uy = (q: number, r: number) => 2 * K * (r + q / 2);
  const xs = [0, ...slots.map(([q]) => ux(q))],
    ys = [0, ...slots.map(([q, r]) => uy(q, r))];
  const spanX = Math.max(...xs) - Math.min(...xs) + 2,
    spanY = Math.max(...ys) - Math.min(...ys) + 2 * K;
  const fit = (W - 8) / spanX,
    gap = fit < 44 ? 3 : 7;
  // Zoom scales the hexagons; past the pane's width the map scrolls, and bigger
  // cells bring back their names, counts and bees.
  const Rfit = Math.max(12, Math.min(108, fit - gap / 2)),
    zmax = 108 / Rfit;
  const zoom = Math.max(1, Math.min(zmax, requested));
  const R = Math.min(108, Rfit * zoom),
    G = R + gap / 2;
  const mode = R >= 76 ? "full" : R >= 40 ? "mid" : "tiny";
  const CW = Math.max(W, Math.ceil(spanX * G + 8));
  const ox = CW / 2 - ((Math.max(...xs) + Math.min(...xs)) / 2) * G,
    oy = 4 + K * R - Math.min(...ys) * G,
    H = Math.ceil(spanY * G + 8);
  return { ux, uy, spanX, spanY, gap, Rfit, zmax, zoom, R, G, mode, CW, ox, oy, H };
}
