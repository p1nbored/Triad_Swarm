export function esc(val: unknown): string {
  return String(val ?? "").replace(/[&<>"']/g, (c) => {
    switch (c) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return c;
    }
  });
}

const clockFmt = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});
const dayClockFmt = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

export function fmtTime(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return (sameDay ? clockFmt : dayClockFmt).format(d);
}

/**
 * Lightweight safe Markdown + @mention + @#channel + #seq formatter for Board messages.
 */
export function renderSafeMarkdown(text: string): string {
  if (!text) return "";

  const codeBlocks: string[] = [];
  const withPlaceholders = text.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_m, _lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code>${esc(code.replace(/\n$/, ""))}</code></pre>`);
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  let html = esc(withPlaceholders);

  const inlineCodes: string[] = [];
  html = html.replace(/`([^`\n]+)`/g, (_m, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code>${code}</code>`);
    return `\u0000INLINECODE_${idx}\u0000`;
  });

  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

  // @#channel broadcast mentions
  html = html.replace(
    /(^|[^\w-])@#([a-zA-Z0-9_-]{1,32})/g,
    '$1<span class="mention chan">@#$2</span>'
  );

  // @member and @all mentions
  html = html.replace(/(^|[^\w-])@([a-zA-Z0-9_-]{2,32})/g, (_m, pre, target) => {
    const cls = target === "all" ? "mention all" : "mention";
    return `${pre}<span class="${cls}">@${target}</span>`;
  });

  // #seq references (#1, #24)
  html = html.replace(
    /(^|[^\w&#@])#(\d{1,5})\b/g,
    '$1<button type="button" class="seq-pill" data-jump-seq="$2">#$2</button>'
  );

  const lines = html.split("\n");
  const out: string[] = [];
  let inList = false;

  for (const line of lines) {
    const bulletMatch = line.match(/^\s*[-*•]\s+(.+)$/);
    if (bulletMatch) {
      if (!inList) {
        out.push('<ul class="prop-list">');
        inList = true;
      }
      out.push(`<li>${bulletMatch[1]}</li>`);
    } else {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      if (line.trim()) {
        out.push(`<p style="margin:0 0 4px">${line}</p>`);
      }
    }
  }
  if (inList) out.push("</ul>");

  let joined = out.join("");
  joined = joined.replace(/\u0000INLINECODE_(\d+)\u0000/g, (_m, i) => inlineCodes[Number(i)] || "");
  joined = joined.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, i) => codeBlocks[Number(i)] || "");
  return joined;
}

export function toFileUri(workspace: string | null, filePath: string): string {
  const clean = filePath.trim();
  if (clean.startsWith("file://")) return clean;
  const abs = clean.startsWith("/")
    ? clean
    : workspace
      ? `${workspace.replace(/\/+$/, "")}/${clean.replace(/^\.?\//, "")}`
      : clean;
  return `file://${encodeURI(abs)}`;
}
