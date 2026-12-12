import type { SwarmFrame, PaneTools } from "./types";

type FetchFrame = (path: string, signal: AbortSignal) => Promise<string>;
type ReadPage = (page: { offset?: number; max_bytes?: number }) => Promise<PaneTools["app_load_media"][1]>;
const maxFrame = 8 * 1024 * 1024;
const maxSlice = 1_572_864; // Divisible by three, so only the last page can contain base64 padding.

function checkBase64(text: string, bytes: number) {
  const padding = (3 - (bytes % 3)) % 3;
  if (
    bytes < 1 ||
    bytes > maxSlice ||
    text.length !== 4 * Math.ceil(bytes / 3) ||
    !text.endsWith("=".repeat(padding)) ||
    /[^A-Za-z0-9+/]/.test(text.slice(0, text.length - padding))
  )
    throw new Error("Invalid screenshot data");
}

// The stdio envelope is smaller than a base64-encoded 8 MiB image. Read
// contiguous pages from the same revision, discarding the entire prefix if
// the file has been replaced. A second revision change terminates the read.
export async function readFrame(read: ReadPage, signal: AbortSignal): Promise<string> {
  retry: for (let attempt = 0; attempt < 2; attempt++) {
    const parts: string[] = [];
    let cursor = 0;
    let revision: { size: number; mtime: number; mime: string } | undefined;
    while (cursor < maxFrame) {
      signal.throwIfAborted();
      let page;
      try {
        page = await read(cursor ? { offset: cursor, max_bytes: maxSlice } : {});
      } catch (error) {
        signal.throwIfAborted();
        // A replacement can be observed by the server during a single read,
        // or between pages if the file shrank below the requested offset.
        if (!attempt && /frame changed|invalid media byte range/i.test(String(error))) continue retry;
        throw error;
      }
      signal.throwIfAborted();
      const {
        mime_type: mime,
        data_url,
        total_bytes: size,
        mtime_ms: mtime,
        next_offset: next,
        chunk_base64: chunk,
      } = page;
      if (!page.ok || !["image/png", "image/jpeg", "image/webp"].includes(mime))
        throw new Error("Unsupported screenshot");
      const prefix = "data:" + mime + ";base64,";
      if (cursor === 0 && typeof data_url === "string") {
        if (!data_url.startsWith(prefix) || page.complete === false)
          throw new Error("Invalid screenshot URL");
        const encoded = data_url.slice(prefix.length);
        const bytes = (encoded.length / 4) * 3 - (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);
        if (!Number.isSafeInteger(bytes) || (size !== undefined && bytes !== size))
          throw new Error("Invalid screenshot size");
        checkBase64(encoded, bytes);
        return data_url;
      }
      if (
        size === undefined ||
        !Number.isSafeInteger(size) ||
        size < 1 ||
        size > maxFrame ||
        mtime === undefined ||
        !Number.isFinite(mtime)
      )
        throw new Error("Invalid screenshot metadata");
      if (revision && (revision.size !== size || revision.mtime !== mtime || revision.mime !== mime))
        continue retry;
      revision = { size, mtime, mime };
      if (
        page.offset !== cursor ||
        next === undefined ||
        !Number.isSafeInteger(next) ||
        next <= cursor ||
        next > size ||
        page.complete !== (next === size) ||
        (!page.complete && (next - cursor) % 3 !== 0) ||
        typeof chunk !== "string"
      )
        throw new Error("Invalid screenshot page");
      checkBase64(chunk, next - cursor);
      parts.push(chunk);
      if (page.complete) return prefix + parts.join("");
      cursor = next;
    }
  }
  throw new Error("Screenshot changed during loading");
}

const cache = new Map<string, { request: Promise<string>; controller: AbortController }>();
const pending = new WeakMap<HTMLImageElement, Promise<string>>();
let registered = new Map<string, SwarmFrame>();
let fetchFrame: FetchFrame | null = null;

function key(frame: SwarmFrame) {
  return JSON.stringify([frame.seq, frame.path]);
}

export function setFrameSource(frames: SwarmFrame[], loader: FetchFrame | null) {
  fetchFrame = loader;
  registered = new Map(frames.map((f) => [key(f), f]));
  for (const [k, entry] of cache)
    if (!registered.has(k)) {
      cache.delete(k);
      entry.controller.abort();
    }
}

export function framesOf(snapshot: { frames: SwarmFrame[] }, view: { reel?: { frames?: SwarmFrame[] } }) {
  const list = view.reel?.frames;
  const byPath = new Map(snapshot.frames.map((f) => [f.path, f]));
  const frames = Array.isArray(list) && list.length ? list : snapshot.frames;
  const visible = frames
    .flatMap((f) => {
      const record = byPath.get(f?.path);
      if (!record) return [];
      return [
        {
          src: key(record),
          caption: String(f.caption || record.caption || "").slice(0, 90),
          seq: record.seq,
        },
      ];
    })
    .slice(0, 40);
  return visible.length >= 2 ? visible : null;
}

// Never treat a narrator path as a URL. Ignore late completions when scrubbing.
export function loadFrame(img: HTMLImageElement, id: string) {
  const frame = registered.get(id);
  if (!frame || !fetchFrame) return;
  let entry = cache.get(id);
  if (!entry) {
    const controller = new AbortController();
    entry = { request: fetchFrame(frame.path, controller.signal), controller };
    cache.set(id, entry);
  }
  const { request, controller } = entry;
  pending.set(img, request);
  img.removeAttribute("src");
  request
    .then((url) => {
      if (pending.get(img) === request && !controller.signal.aborted && registered.has(id)) img.src = url;
    })
    .catch(() => {
      if (cache.get(id) === entry) cache.delete(id);
      if (!controller.signal.aborted && pending.get(img) === request) img.alt = "Screenshot unavailable";
    });
}

let stripObserver: IntersectionObserver | undefined;
export function loadStrip(root: HTMLElement, frames: { src: string }[]) {
  stripObserver?.disconnect();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const img = e.target as HTMLImageElement;
        observer.unobserve(img);
        loadFrame(img, frames[Number(img.parentElement!.dataset.k)].src);
      }
    },
    { root: root.querySelector(".o2-tvstrip"), rootMargin: "96px" },
  );
  root.querySelectorAll(".o2-tvth img").forEach((img) => observer.observe(img));
  stripObserver = observer;
}
export function closeStrip() {
  stripObserver?.disconnect();
  stripObserver = undefined;
}
