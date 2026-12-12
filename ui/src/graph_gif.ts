const $ = (id: string) => document.getElementById(id);
let activeGifModalUrl: string | null = null;
let restore: HTMLElement | null = null;
export function closeGifModal() {
  const modal = $("gif-modal");
  if (modal) modal.classList.add("hidden");
  const img = $("gif-modal-img");
  if (img) img.removeAttribute("src");
  const open = $("gif-modal-open");
  if (open) open.removeAttribute("href");
  restore?.focus();
  restore = null;
  if (activeGifModalUrl) {
    try {
      URL.revokeObjectURL(activeGifModalUrl);
    } catch {}
    activeGifModalUrl = null;
  }
}

export function showGifModal(blob: Blob, filename: string, title: string, metaText: string) {
  closeGifModal();
  restore = document.activeElement as HTMLElement;
  const url = URL.createObjectURL(blob);
  activeGifModalUrl = url;
  const modal = $("gif-modal");
  if (!modal) {
    URL.revokeObjectURL(url);
    activeGifModalUrl = null;
    return false;
  }
  const titleEl = $("gif-modal-title");
  if (titleEl) titleEl.textContent = filename;
  const metaEl = $("gif-modal-meta");
  if (metaEl) metaEl.textContent = metaText;
  const img = $("gif-modal-img");
  if (img instanceof HTMLImageElement) {
    img.src = url;
    img.alt = `${title} graph replay`;
  }
  const open = $("gif-modal-open");
  if (open instanceof HTMLAnchorElement) open.href = url;
  modal.classList.remove("hidden");
  $("gif-modal-close")?.focus();
  return true;
}
