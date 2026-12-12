type NodeEntry = { id: string; row: number };
type Point = { x: number; y: number };
type Box = Point & { w: number; h: number };
// Pill width that fits status dot + label (12px medium is ~6.8px a character).
// A node holds the member's bee (28px with its gap) and its name.
// The coordinator's name is never shortened, however narrow the pane.
const pillWidth = (id: string, maxW: number) => {
  const full = Math.max(72, 54 + Math.ceil(String(id).length * 6.8));
  return id === "coordinator" ? full : Math.min(maxW, full);
};

export function layout(nodes: NodeEntry[], width: number) {
  // Up to ~16 nodes: an ellipse with the coordinator at the top, so worker-to-worker
  // edges are chords rather than running through neighbours. Bigger swarms wrap in rows.
  const nodeH = 28;
  if (nodes.length <= 16) {
    const pos = new Map<string, Box>();
    const n = nodes.length;
    const w = Math.min(162, Math.max(116, width / Math.max(4, Math.ceil(n / 2) + 1) - 10));
    const rx = Math.max(60, width / 2 - w / 2 - 14);
    const ry = n <= 2 ? 60 : Math.min(220, Math.max(110, n * 20));
    const cx = width / 2,
      cy = ry + nodeH / 2 + 20;
    nodes.forEach((node, i) => {
      const a = -Math.PI / 2 + (2 * Math.PI * i) / n;
      pos.set(node.id, {
        x: cx + rx * Math.cos(a),
        y: cy + ry * Math.sin(a),
        w: pillWidth(node.id, w),
        h: nodeH,
      });
    });
    return { pos, height: cy + ry + nodeH / 2 + 20 };
  }
  // Coordinator row on top, workers below (wrapping), outsiders last.
  const rows = new Map<number, NodeEntry[]>();
  for (const n of nodes) {
    if (!rows.has(n.row)) rows.set(n.row, []);
    rows.get(n.row)!.push(n);
  }
  const pos = new Map<string, Box>();
  const minNodeW = 114,
    lineH = 64,
    rowGap = 40;
  const perLine = Math.max(1, Math.floor(width / (minNodeW + 12)));
  let y = 32;
  for (const [, list] of [...rows.entries()].sort((a, b) => a[0] - b[0])) {
    for (let i = 0; i < list.length; i += perLine) {
      const line = list.slice(i, i + perLine);
      const gap = width / (line.length + 1);
      const w = Math.min(158, Math.max(minNodeW, gap - 12));
      // Stagger alternate nodes on wide lines so edges between neighbours stay visible.
      line.forEach((n, j) =>
        pos.set(n.id, {
          x: gap * (j + 1),
          y: y + (line.length > 3 && j % 2 ? 14 : 0),
          w: pillWidth(n.id, Math.min(w, gap - 8)),
          h: nodeH,
        }),
      );
      y += lineH;
    }
    y += rowGap;
  }
  return { pos, height: y - rowGap + 14 };
}
export function edgeGeom(a: Box, b: Box) {
  const dx = b.x - a.x,
    dy = b.y - a.y,
    len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len,
    ny = dx / len,
    bend = 24;
  const mx = (a.x + b.x) / 2 + nx * bend,
    my = (a.y + b.y) / 2 + ny * bend;
  // Trim ends at the box border (plus a small gap) so arrowheads stay visible.
  const trim = (p: Box, q: Point) => {
    const tx = q.x - p.x,
      ty = q.y - p.y,
      l = Math.hypot(tx, ty) || 1;
    const ux = tx / l,
      uy = ty / l;
    const toBorder = Math.min(ux ? p.w / 2 / Math.abs(ux) : Infinity, uy ? p.h / 2 / Math.abs(uy) : Infinity);
    const t = Math.min(0.45 * l, toBorder + 4);
    return { x: p.x + ux * t, y: p.y + uy * t };
  };
  const s1 = trim(a, { x: mx, y: my }),
    e1 = trim(b, { x: mx, y: my });
  return { d: `M${s1.x},${s1.y} Q${mx},${my} ${e1.x},${e1.y}`, start: s1, mx, my, end: e1 };
}
