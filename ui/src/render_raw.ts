import { esc, plural } from "./utils";
import type { SwarmRaw } from "./types";
const $ = (id: string) => document.getElementById(id)!;
export function fmtBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

interface Source {
  raw?: SwarmRaw["raw"];
  dir: string;
  view?: { dir?: string };
}
export function paintRaw(s: Source, kind: keyof NonNullable<SwarmRaw["raw"]>, loading: boolean, error = "") {
  const text = s.raw?.[kind] ?? "";
  const file = { members: "members.json", board: "board.jsonl", view: "view.json" }[kind] || "";
  const lines = text ? text.split("\n").filter(Boolean).length : 0;
  const dir = kind === "view" ? s.view?.dir || s.dir : s.dir;
  const path = dir ? `${dir}/${file}` : file;
  // The path ellipsizes from the left (dir=rtl) so the file name stays visible.
  $("raw-meta").innerHTML =
    `<span class="path" title="${esc(path)}"><span dir="ltr">${esc(path)}</span></span>` +
    (error
      ? ""
      : `<span class="size">· ${esc(fmtBytes(new TextEncoder().encode(text).byteLength))}${kind === "board" ? ` · ${plural(lines, "line")}` : ""}</span>`);
  ($("raw-copy") as HTMLButtonElement).disabled = !!error || loading;
  const shown = error || text || (loading ? "Loading…" : "(empty)");
  // Avoid resetting the user's text selection when nothing changed.
  if ($("raw").textContent !== shown) $("raw").textContent = shown;
  document.querySelectorAll<HTMLElement>(".raw-btn").forEach((b) => {
    const on = b.dataset.raw === kind;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  });
}
