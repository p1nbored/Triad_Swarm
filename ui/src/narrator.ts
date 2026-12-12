import bootstrap from "./narrator_bootstrap.txt?raw";
export { bootstrap };
export function narratorDocument(
  html: string,
  payload: unknown,
  tokens: Record<string, string>,
  scheme: string,
  csp: string,
) {
  const css =
    `:root{${Object.entries(tokens)
      .map(([k, v]) => `${k}:${v}`)
      .join(";")};color-scheme:${scheme}}` +
    "html,body{margin:0;background:var(--background);color:var(--foreground);font-family:var(--font-family,system-ui,sans-serif)}";
  // JSON in a <script> block: no "</script", no line separators.
  const data = JSON.stringify(payload)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const boot = bootstrap.replace(/<\/(script)/gi, "<\\/$1");
  // The CSP meta comes first so it governs everything after it. view.html
  // follows our head content directly, so a full document's own <head>
  // children still land in the head.
  return (
    `<!DOCTYPE html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<style>${css}</style>` +
    `<script type="application/json" id="narrator-data">${data}</script>` +
    `<script>${boot}</script>\n` +
    html
  );
}
