import { detectModelFamily } from "./icons.js";
import { beeAccentColor, beeCanvas, memberStatusToBeeState } from "./pixel_bee.js";
import type { BoardMessage, BoardPollSnapshot, MemberInfo } from "./types.js";
import { fmtTime } from "./utils.js";

/**
 * Self-contained zero-dependency GIF89a animated encoder + Canvas replay frame renderer.
 * Features:
 *  - Exact-palette fast path for <=255 unique RGB colors
 *  - 5-bit RGB histogram median-cut quantizer fallback
 *  - Dirty bounding-box delta cropping with disposal=1 & transparent index
 *  - Variable-width LSB-first GIF LZW encoder
 */

const HASH_SIZE = 5003;

class ByteWriter {
  private buf: Uint8Array;
  private len = 0;

  constructor(cap = 65536) {
    this.buf = new Uint8Array(cap);
  }

  private ensure(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let next = this.buf.length;
    while (next < this.len + n) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.len));
    this.buf = grown;
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.len++] = v & 0xff;
  }

  u16(v: number): void {
    this.ensure(2);
    this.buf[this.len++] = v & 0xff;
    this.buf[this.len++] = (v >> 8) & 0xff;
  }

  ascii(s: string): void {
    this.ensure(s.length);
    for (let i = 0; i < s.length; i++) {
      this.buf[this.len++] = s.charCodeAt(i) & 0xff;
    }
  }

  bytes(arr: Uint8Array): void {
    this.ensure(arr.length);
    this.buf.set(arr, this.len);
    this.len += arr.length;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

interface QuantizedPalette {
  palette: Uint8Array;
  colorBits: number;
  tableSize: number;
  transparentIndex: number;
  mapFrame: (rgba: Uint8ClampedArray | Uint8Array, out: Uint8Array) => void;
}

interface HistBucket {
  r: number;
  g: number;
  b: number;
  c: number;
  sr: number;
  sg: number;
  sb: number;
}

interface MedianBox {
  items: HistBucket[];
  total: number;
  axis: "r" | "g" | "b";
  score: number;
}

function quantizeFrames(
  rgbaFrames: Array<Uint8ClampedArray | Uint8Array>,
  maxColors = 255,
  reserveTransparent = true
): QuantizedPalette {
  const limit = Math.max(2, Math.min(reserveTransparent ? 255 : 256, maxColors | 0));
  const exact = new Map<number, number>();
  let overflow = false;

  for (let f = 0; f < rgbaFrames.length && !overflow; f++) {
    const data = rgbaFrames[f];
    let lastRgb = -1;
    for (let i = 0; i < data.length; i += 4) {
      const rgb = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
      if (rgb === lastRgb) continue;
      lastRgb = rgb;
      if (!exact.has(rgb)) {
        if (exact.size >= limit) {
          overflow = true;
          break;
        }
        exact.set(rgb, exact.size);
      }
    }
  }

  if (!overflow) {
    const count = Math.max(1, exact.size);
    const needed = count + (reserveTransparent ? 1 : 0);
    const colorBits = Math.max(1, Math.min(8, Math.ceil(Math.log2(Math.max(2, needed)))));
    const tableSize = 1 << colorBits;
    const palette = new Uint8Array(tableSize * 3);
    for (const [rgb, idx] of exact) {
      palette[idx * 3] = (rgb >> 16) & 0xff;
      palette[idx * 3 + 1] = (rgb >> 8) & 0xff;
      palette[idx * 3 + 2] = rgb & 0xff;
    }
    const transparentIndex = reserveTransparent ? count : -1;
    const nearestExact = (r: number, g: number, b: number): number => {
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < count; i++) {
        const dr = r - palette[i * 3];
        const dg = g - palette[i * 3 + 1];
        const db = b - palette[i * 3 + 2];
        const d = dr * dr + dg * dg + db * db;
        if (d < bestDist) {
          bestDist = d;
          best = i;
          if (d === 0) break;
        }
      }
      return best;
    };
    const mapFrame = (rgba: Uint8ClampedArray | Uint8Array, out: Uint8Array) => {
      let lastRgb = -1;
      let lastIdx = 0;
      for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
        const r = rgba[i];
        const g = rgba[i + 1];
        const b = rgba[i + 2];
        const rgb = (r << 16) | (g << 8) | b;
        if (rgb !== lastRgb) {
          lastRgb = rgb;
          let idx = exact.get(rgb);
          if (idx === undefined) {
            idx = nearestExact(r, g, b);
            exact.set(rgb, idx);
          }
          lastIdx = idx;
        }
        out[p] = lastIdx;
      }
    };
    return { palette, colorBits, tableSize, transparentIndex, mapFrame };
  }

  // 5-bit RGB histogram + median cut
  const counts = new Uint32Array(32768);
  const sumR = new Float64Array(32768);
  const sumG = new Float64Array(32768);
  const sumB = new Float64Array(32768);
  let totalPixels = 0;
  for (const f of rgbaFrames) totalPixels += f.length >>> 2;
  const stride = Math.max(1, Math.floor(totalPixels / 3000000));
  const byteStep = stride * 4;

  for (let f = 0; f < rgbaFrames.length; f++) {
    const data = rgbaFrames[f];
    const offset = (f % stride) * 4;
    for (let i = offset; i < data.length; i += byteStep) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const q = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      counts[q]++;
      sumR[q] += r;
      sumG[q] += g;
      sumB[q] += b;
    }
  }

  const buckets: HistBucket[] = [];
  for (let q = 0; q < 32768; q++) {
    const c = counts[q];
    if (!c) continue;
    buckets.push({
      r: (q >> 10) & 31,
      g: (q >> 5) & 31,
      b: q & 31,
      c,
      sr: sumR[q],
      sg: sumG[q],
      sb: sumB[q],
    });
  }

  const makeBox = (items: HistBucket[]): MedianBox => {
    let rMin = 31;
    let rMax = 0;
    let gMin = 31;
    let gMax = 0;
    let bMin = 31;
    let bMax = 0;
    let total = 0;
    for (const it of items) {
      if (it.r < rMin) rMin = it.r;
      if (it.r > rMax) rMax = it.r;
      if (it.g < gMin) gMin = it.g;
      if (it.g > gMax) gMax = it.g;
      if (it.b < bMin) bMin = it.b;
      if (it.b > bMax) bMax = it.b;
      total += it.c;
    }
    const rRange = rMax - rMin;
    const gRange = gMax - gMin;
    const bRange = bMax - bMin;
    const span = Math.max(rRange, gRange, bRange);
    const axis: "r" | "g" | "b" = span === rRange ? "r" : span === gRange ? "g" : "b";
    return { items, total, axis, score: items.length > 1 ? span * Math.sqrt(total) : -1 };
  };

  const boxes: MedianBox[] = buckets.length ? [makeBox(buckets)] : [];
  while (boxes.length < limit) {
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].score > bestScore) {
        bestScore = boxes[i].score;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    const box = boxes[bestIdx];
    box.items.sort((a, b) => a[box.axis] - b[box.axis]);
    const half = box.total / 2;
    let acc = 0;
    let split = 1;
    for (let i = 0; i < box.items.length - 1; i++) {
      acc += box.items[i].c;
      if (acc >= half) {
        split = i + 1;
        break;
      }
    }
    boxes[bestIdx] = makeBox(box.items.slice(0, split));
    boxes.push(makeBox(box.items.slice(split)));
  }

  const count = Math.max(1, boxes.length);
  const needed = count + (reserveTransparent ? 1 : 0);
  const colorBits = Math.max(1, Math.min(8, Math.ceil(Math.log2(Math.max(2, needed)))));
  const tableSize = 1 << colorBits;
  const palette = new Uint8Array(tableSize * 3);
  for (let i = 0; i < boxes.length; i++) {
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let sc = 0;
    for (const it of boxes[i].items) {
      sr += it.sr;
      sg += it.sg;
      sb += it.sb;
      sc += it.c;
    }
    palette[i * 3] = Math.round(sr / sc);
    palette[i * 3 + 1] = Math.round(sg / sc);
    palette[i * 3 + 2] = Math.round(sb / sc);
  }

  const transparentIndex = reserveTransparent ? count : -1;
  const lut = new Int16Array(32768).fill(-1);
  const nearest = (r: number, g: number, b: number): number => {
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < count; i++) {
      const dr = r - palette[i * 3];
      const dg = g - palette[i * 3 + 1];
      const db = b - palette[i * 3 + 2];
      const d = dr * dr + dg * dg + db * db;
      if (d < bestDist) {
        bestDist = d;
        best = i;
        if (d === 0) break;
      }
    }
    return best;
  };

  const mapFrame = (rgba: Uint8ClampedArray | Uint8Array, out: Uint8Array) => {
    let lastQ = -1;
    let lastIdx = 0;
    for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
      const r = rgba[i];
      const g = rgba[i + 1];
      const b = rgba[i + 2];
      const q = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      if (q !== lastQ) {
        lastQ = q;
        let idx = lut[q];
        if (idx < 0) {
          const c = counts[q];
          idx =
            c > 0
              ? nearest(sumR[q] / c, sumG[q] / c, sumB[q] / c)
              : nearest((q >> 10) * 8 + 4, ((q >> 5) & 31) * 8 + 4, (q & 31) * 8 + 4);
          lut[q] = idx;
        }
        lastIdx = idx;
      }
      out[p] = lastIdx;
    }
  };

  return { palette, colorBits, tableSize, transparentIndex, mapFrame };
}

function writeLzw(
  writer: ByteWriter,
  indices: Uint8Array,
  minCodeSize: number,
  hashKeys: Int32Array,
  hashVals: Uint16Array
): void {
  const lzwMin = Math.max(2, minCodeSize);
  writer.u8(lzwMin);

  const clearCode = 1 << lzwMin;
  const eoiCode = clearCode + 1;
  let nextCode = eoiCode + 1;
  let codeSize = lzwMin + 1;
  let maxForSize = 1 << codeSize;
  hashKeys.fill(-1);

  const sub = new Uint8Array(255);
  let subLen = 0;
  let bitBuf = 0;
  let bitCount = 0;

  const flushSub = () => {
    if (subLen === 0) return;
    writer.u8(subLen);
    writer.bytes(sub.subarray(0, subLen));
    subLen = 0;
  };

  const emit = (code: number, bits: number) => {
    bitBuf |= code << bitCount;
    bitCount += bits;
    while (bitCount >= 8) {
      sub[subLen++] = bitBuf & 0xff;
      if (subLen === 255) flushSub();
      bitBuf >>>= 8;
      bitCount -= 8;
    }
  };

  emit(clearCode, codeSize);
  if (indices.length > 0) {
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      let h = (Math.imul(key, 2654435761) >>> 0) % HASH_SIZE;
      let found = -1;
      while (hashKeys[h] !== -1) {
        if (hashKeys[h] === key) {
          found = hashVals[h];
          break;
        }
        h = h + 1 === HASH_SIZE ? 0 : h + 1;
      }
      if (found >= 0) {
        prefix = found;
      } else {
        emit(prefix, codeSize);
        if (nextCode < 4096) {
          if (nextCode === maxForSize && codeSize < 12) {
            codeSize++;
            maxForSize = 1 << codeSize;
          }
          hashKeys[h] = key;
          hashVals[h] = nextCode++;
        } else {
          emit(clearCode, codeSize);
          hashKeys.fill(-1);
          nextCode = eoiCode + 1;
          codeSize = lzwMin + 1;
          maxForSize = 1 << codeSize;
        }
        prefix = k;
      }
    }
    emit(prefix, codeSize);
    if (nextCode === maxForSize && codeSize < 12) {
      codeSize++;
    }
  }
  emit(eoiCode, codeSize);
  if (bitCount > 0) {
    sub[subLen++] = bitBuf & 0xff;
  }
  flushSub();
  writer.u8(0);
}

export function encodeGif89a(params: {
  width: number;
  height: number;
  frames: Array<{ rgba: Uint8ClampedArray | Uint8Array; delayMs: number }>;
  repeat?: number;
}): Uint8Array {
  const { width, height, frames, repeat = 0 } = params;
  const pixelCount = width * height;
  const useDelta = frames.length > 1;
  const { palette, colorBits, transparentIndex, mapFrame } = quantizeFrames(
    frames.map((f) => f.rgba),
    255,
    useDelta
  );

  const out = new ByteWriter(Math.max(16384, pixelCount));
  out.ascii("GIF89a");
  out.u16(width);
  out.u16(height);
  out.u8(0x80 | ((colorBits - 1) << 4) | (colorBits - 1));
  out.u8(0);
  out.u8(0);
  out.bytes(palette);

  if (repeat >= 0) {
    out.u8(0x21);
    out.u8(0xff);
    out.u8(0x0b);
    out.ascii("NETSCAPE2.0");
    out.u8(0x03);
    out.u8(0x01);
    out.u16(repeat & 0xffff);
    out.u8(0x00);
  }

  const cur = new Uint8Array(pixelCount);
  const prev = new Uint8Array(pixelCount);
  const hashKeys = new Int32Array(HASH_SIZE);
  const hashVals = new Uint16Array(HASH_SIZE);
  let subBuf: Uint8Array | null = null;

  for (let frameIdx = 0; frameIdx < frames.length; frameIdx++) {
    const f = frames[frameIdx];
    mapFrame(f.rgba, cur);
    const delayCs = Math.max(2, Math.min(65535, Math.round((f.delayMs || 100) / 10)));

    let left = 0;
    let top = 0;
    let fw = width;
    let fh = height;
    let pixels: Uint8Array = cur;
    let hasTrans = false;

    if (frameIdx === 0 || transparentIndex < 0) {
      prev.set(cur);
    } else {
      let minX = width;
      let minY = height;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0, p = 0; y < height; y++) {
        for (let x = 0; x < width; x++, p++) {
          if (cur[p] !== prev[p]) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      hasTrans = true;
      if (maxX < minX) {
        left = 0;
        top = 0;
        fw = 1;
        fh = 1;
        pixels = new Uint8Array([transparentIndex]);
      } else {
        left = minX;
        top = minY;
        fw = maxX - minX + 1;
        fh = maxY - minY + 1;
        const need = fw * fh;
        if (!subBuf || subBuf.length < need) subBuf = new Uint8Array(need);
        let q = 0;
        for (let y = minY; y <= maxY; y++) {
          let p = y * width + minX;
          for (let x = minX; x <= maxX; x++, p++, q++) {
            if (cur[p] === prev[p]) {
              subBuf[q] = transparentIndex;
            } else {
              subBuf[q] = cur[p];
              prev[p] = cur[p];
            }
          }
        }
        pixels = subBuf.subarray(0, need);
      }
    }

    out.u8(0x21);
    out.u8(0xf9);
    out.u8(0x04);
    out.u8((1 << 2) | (hasTrans ? 1 : 0));
    out.u16(delayCs);
    out.u8(hasTrans ? transparentIndex : 0);
    out.u8(0x00);

    out.u8(0x2c);
    out.u16(left);
    out.u16(top);
    out.u16(fw);
    out.u16(fh);
    out.u8(0x00);

    writeLzw(out, pixels, colorBits, hashKeys, hashVals);
  }

  out.u8(0x3b);
  return out.finish();
}

export interface GifReplayResult {
  bytes: Uint8Array;
  blobUrl: string;
  frameCount: number;
  width: number;
  height: number;
  fileName: string;
  pacing: "even" | "realtime";
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

export function renderSwarmReplayGif(
  snap: BoardPollSnapshot,
  opts: {
    pacing: "even" | "realtime";
    hideInactive: boolean;
    expandAll: boolean;
    darkTheme: boolean;
  }
): GifReplayResult {
  const msgs = snap.messages;
  const rosterMap = new Map<string, MemberInfo>();
  for (const m of snap.members_state?.members ?? []) {
    rosterMap.set(m.name, m);
  }
  for (const msg of msgs) {
    if (!rosterMap.has(msg.agent)) {
      rosterMap.set(msg.agent, {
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
    for (const t of msg.mentions) {
      if (t !== "all" && !rosterMap.has(t)) {
        rosterMap.set(t, {
          name: t,
          role: "worker",
          model: t,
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

  let nodesList = Array.from(rosterMap.values());
  if (opts.hideInactive && msgs.length > 0) {
    const seen = new Set<string>();
    for (const m of msgs) {
      seen.add(m.agent);
      for (const t of m.mentions) seen.add(t);
    }
    nodesList = nodesList.filter((n) => n.status === "working" || seen.has(n.name));
  }
  if (nodesList.length === 0) {
    nodesList = [
      {
        name: "coordinator",
        role: "coordinator",
        model: "coordinator",
        provider: "",
        status: "waiting",
        activity: "",
        steps: 0,
        last_read_seq: 0,
        updated_at: snap.server_time,
      },
    ];
  }

  const width = 640;
  const topTier = nodesList.filter(
    (n) =>
      n.role === "liaison" ||
      n.role === "coordinator" ||
      n.name.includes("liaison") ||
      n.name.includes("master")
  );
  const bottomTier = nodesList.filter((n) => !topTier.includes(n));
  const cols = Math.min(4, Math.max(1, bottomTier.length));
  const rowsCount = Math.max(1, Math.ceil(bottomTier.length / cols));
  const height = Math.max(300, 175 + rowsCount * 78);

  const positioned = new Map<string, { info: MemberInfo; x: number; y: number }>();
  topTier.forEach((n, i) => {
    positioned.set(n.name, {
      info: n,
      x: ((i + 1) / (topTier.length + 1)) * width,
      y: 78,
    });
  });
  bottomTier.forEach((n, i) => {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const inRow = Math.min(cols, bottomTier.length - row * cols);
    positioned.set(n.name, {
      info: n,
      x: ((col + 1) / (inRow + 1)) * width,
      y: (topTier.length > 0 ? 168 : 92) + row * 76,
    });
  });

  // Select up to 60 step indices so large runs encode fast
  const stepCounts: number[] = [];
  if (msgs.length === 0) {
    stepCounts.push(0);
  } else if (msgs.length <= 60) {
    for (let k = 1; k <= msgs.length; k++) stepCounts.push(k);
  } else {
    const maxFrames = 60;
    for (let f = 0; f < maxFrames; f++) {
      const idx = Math.max(1, Math.round(((f + 1) / maxFrames) * msgs.length));
      if (stepCounts[stepCounts.length - 1] !== idx) stepCounts.push(idx);
    }
  }

  const dark = opts.darkTheme;
  const bgCol = dark ? "#141619" : "#f7f7f8";
  const cardCol = dark ? "#1c1f24" : "#ffffff";
  const borderCol = dark ? "#2f353d" : "#dcdfe4";
  const fgCol = dark ? "#eceeef" : "#1d1f21";
  const mutedCol = dark ? "#8c959e" : "#5d676f";
  const edgeBaseCol = dark ? "rgba(236,238,239,0.28)" : "rgba(29,31,33,0.25)";

  const famHex = (modelOrAgent: string, provider = ""): string => {
    const f = detectModelFamily(modelOrAgent, provider);
    if (f === "gemini") return dark ? "#60a5fa" : "#2563eb";
    if (f === "codex") return dark ? "#34d399" : "#059669";
    if (f === "human") return dark ? "#c084fc" : "#7c3aed";
    return dark ? "#fbbf24" : "#d97706";
  };

  const cv = document.createElement("canvas");
  cv.width = width;
  cv.height = height;
  const ctx = cv.getContext("2d");
  if (!ctx) {
    throw new Error("2D canvas context unavailable for GIF export.");
  }

  const title =
    snap.members_state?.title || snap.view?.headline || snap.mission_id || "Triad Swarm";
  const frames: Array<{ rgba: Uint8ClampedArray; delayMs: number }> = [];

  stepCounts.forEach((limit, stepIdx) => {
    const slice = msgs.slice(0, limit);
    const curMsg: BoardMessage | undefined = slice[slice.length - 1];

    ctx.imageSmoothingEnabled = true;
    ctx.fillStyle = bgCol;
    ctx.fillRect(0, 0, width, height);

    // Header bar
    ctx.fillStyle = cardCol;
    ctx.fillRect(0, 0, width, 36);
    ctx.strokeStyle = borderCol;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, 36.5);
    ctx.lineTo(width, 36.5);
    ctx.stroke();

    ctx.fillStyle = fgCol;
    ctx.font = "600 13px system-ui, -apple-system, sans-serif";
    const clippedTitle = title.length > 44 ? `${title.slice(0, 43)}…` : title;
    ctx.fillText(clippedTitle, 14, 23);

    ctx.fillStyle = mutedCol;
    ctx.font = "500 11px ui-monospace, monospace";
    const rightMeta = curMsg
      ? `#${curMsg.seq} (${limit}/${msgs.length}) · ${fmtTime(curMsg.ts)}`
      : "0 posts";
    const metaW = ctx.measureText(rightMeta).width;
    ctx.fillText(rightMeta, width - metaW - 14, 23);

    // Aggregate edges up to limit
    const edges = new Map<
      string,
      { from: string; to: string; count: number; isCurrent: boolean }
    >();
    for (const m of slice) {
      const isCur = curMsg?.seq === m.seq;
      const targets = [...m.mentions];
      if (opts.expandAll && (m.all || targets.includes("all"))) {
        for (const peer of positioned.keys()) {
          if (peer !== m.agent && !targets.includes(peer)) targets.push(peer);
        }
      }
      for (const t of targets) {
        if (t === "all" || t === m.agent) continue;
        if (!positioned.has(m.agent) || !positioned.has(t)) continue;
        const key = `${m.agent}->${t}`;
        const prev = edges.get(key);
        edges.set(key, {
          from: m.agent,
          to: t,
          count: (prev?.count ?? 0) + 1,
          isCurrent: Boolean(prev?.isCurrent || isCur),
        });
      }
    }

    // Draw edges
    for (const e of edges.values()) {
      const a = positioned.get(e.from);
      const b = positioned.get(e.to);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const mx = (a.x + b.x) / 2 - dy * 0.14;
      const my = (a.y + b.y) / 2 + dx * 0.08;
      const accent = famHex(a.info.model || a.info.name, a.info.provider);

      ctx.save();
      ctx.strokeStyle = e.isCurrent ? accent : edgeBaseCol;
      ctx.lineWidth = Math.min(4, 1.3 + Math.log2(e.count + 1) * 0.85);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.quadraticCurveTo(mx, my, b.x, b.y);
      ctx.stroke();

      // Arrowhead near target pill border
      const hl = Math.hypot(b.x - mx, b.y - my) || 1;
      const tx = (b.x - mx) / hl;
      const ty = (b.y - my) / hl;
      const tipX = b.x - tx * 24;
      const tipY = b.y - ty * 20;
      ctx.fillStyle = e.isCurrent ? accent : mutedCol;
      ctx.beginPath();
      ctx.moveTo(tipX, tipY);
      ctx.lineTo(tipX - tx * 7 - ty * 3.6, tipY - ty * 7 + tx * 3.6);
      ctx.lineTo(tipX - tx * 7 + ty * 3.6, tipY - ty * 7 - tx * 3.6);
      ctx.closePath();
      ctx.fill();

      // Midpoint beam pulse on active edge
      if (e.isCurrent) {
        const bx = 0.25 * a.x + 0.5 * mx + 0.25 * b.x;
        const by = 0.25 * a.y + 0.5 * my + 0.25 * b.y;
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.arc(bx, by, 4.2, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // Draw nodes with pixel-bee sprites
    for (const { info, x, y } of positioned.values()) {
      const isHot = Boolean(
        curMsg &&
          (curMsg.agent === info.name ||
            curMsg.mentions.includes(info.name) ||
            (opts.expandAll && curMsg.all))
      );
      const label =
        info.name.length > 14 ? `${info.name.slice(0, 13)}…` : info.name;
      ctx.font = "600 11.5px system-ui, -apple-system, sans-serif";
      const textW = ctx.measureText(`@${label}`).width;
      const boxW = Math.max(108, textW + 44);
      const boxH = 34;
      const bx = x - boxW / 2;
      const by = y - boxH / 2;

      roundRectPath(ctx, bx, by, boxW, boxH, 17);
      ctx.fillStyle = cardCol;
      ctx.fill();
      ctx.lineWidth = isHot ? 2 : 1.1;
      ctx.strokeStyle = isHot
        ? beeAccentColor(info.name, info.role)
        : borderCol;
      ctx.stroke();

      // Blit 22x18 pixel bee cleanly
      const art = isHot
        ? "working"
        : memberStatusToBeeState(info.status, info.killed);
      const beeFrame: 0 | 1 = isHot && stepIdx % 2 === 1 ? 1 : 0;
      const beeCv = beeCanvas(info.name, info.role, art, beeFrame);
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(beeCv, Math.round(bx + 9), Math.round(y - 9), 22, 18);
      ctx.restore();

      ctx.fillStyle = fgCol;
      ctx.fillText(`@${label}`, bx + 35, y + 4);
    }

    // Footer caption bar
    const footY = height - 40;
    ctx.fillStyle = cardCol;
    ctx.fillRect(0, footY, width, 40);
    ctx.strokeStyle = borderCol;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, footY + 0.5);
    ctx.lineTo(width, footY + 0.5);
    ctx.stroke();

    if (curMsg) {
      const arrowTargets = curMsg.all
        ? " -> @all"
        : curMsg.mentions.length > 0
          ? ` -> ${curMsg.mentions.map((m) => `@${m}`).join(" ")}`
          : "";
      const cleanBody = curMsg.text.replace(/\s+/g, " ").trim();
      const summary = `@${curMsg.agent}${arrowTargets}: ${cleanBody}`;
      const clipped = summary.length > 84 ? `${summary.slice(0, 83)}…` : summary;
      ctx.fillStyle = fgCol;
      ctx.font = "500 11.5px system-ui, -apple-system, sans-serif";
      ctx.fillText(clipped, 14, footY + 24);
    } else {
      ctx.fillStyle = mutedCol;
      ctx.font = "500 11.5px system-ui, -apple-system, sans-serif";
      ctx.fillText("Waiting for first board post…", 14, footY + 24);
    }

    // Frame delay calculation
    let delayMs = 420;
    const isLast = stepIdx === stepCounts.length - 1;
    if (isLast) {
      delayMs = 1400;
    } else if (opts.pacing === "realtime" && curMsg) {
      const nextMsg = msgs[stepCounts[stepIdx + 1] - 1];
      const dt =
        nextMsg && curMsg
          ? Date.parse(nextMsg.ts) - Date.parse(curMsg.ts)
          : 420;
      if (Number.isFinite(dt) && dt > 0) {
        delayMs = Math.max(180, Math.min(1500, Math.round(dt * 0.25)));
      }
    }

    const imgData = ctx.getImageData(0, 0, width, height);
    frames.push({ rgba: new Uint8ClampedArray(imgData.data), delayMs });
  });

  const bytes = encodeGif89a({ width, height, frames, repeat: 0 });
  const blob = new Blob([bytes as unknown as BlobPart], { type: "image/gif" });
  const blobUrl = URL.createObjectURL(blob);

  return {
    bytes,
    blobUrl,
    frameCount: frames.length,
    width,
    height,
    fileName: `triad-swarm-${snap.mission_id || "replay"}.gif`,
    pacing: opts.pacing,
  };
}
