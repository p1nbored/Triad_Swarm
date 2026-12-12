import type { SwarmFrame } from "./types";

type FetchFrame = (path: string) => Promise<string>;
const cache = new Map<string, Promise<string>>();
const pending = new WeakMap<HTMLImageElement, Promise<string>>();
let registered = new Map<string, SwarmFrame>();
let fetchFrame: FetchFrame | null = null;

function key(frame: SwarmFrame) {
  return JSON.stringify([frame.seq, frame.path]);
}

export function setFrameSource(frames: SwarmFrame[], loader: FetchFrame | null) {
  fetchFrame = loader;
  registered = new Map(frames.map((f) => [key(f), f]));
  for (const k of cache.keys()) if (!registered.has(k)) cache.delete(k);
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
  let request = cache.get(id);
  if (!request) {
    request = fetchFrame(frame.path);
    cache.set(id, request);
  }
  pending.set(img, request);
  img.removeAttribute("src");
  request
    .then((url) => {
      if (pending.get(img) === request && registered.has(id)) img.src = url;
    })
    .catch(() => {
      if (cache.get(id) === request) cache.delete(id);
      if (pending.get(img) === request) img.alt = "Screenshot unavailable";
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
