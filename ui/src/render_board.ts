import { esc } from "./utils";
type Decorate = (html: string) => string;
// Minimal, escape-first markdown renderer (headings, lists, code, bold, italics) + mentions + #seq citations.
export function markdown(src: string, highlightCitations: Decorate, highlightMentions: Decorate) {
  const lines = String(src || "").split("\n");
  let out = "",
    inCode = false,
    code: string[] = [],
    inList = false;
  const inline = (t: string) =>
    highlightCitations(
      highlightMentions(
        esc(t)
          .replace(/`([^`]+)`/g, "<code>$1</code>")
          .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
          .replace(/(^|\W)\*([^*]+)\*(?=\W|$)/g, "$1<em>$2</em>"),
      ),
    );
  const closeList = () => {
    if (inList) {
      out += "</ul>";
      inList = false;
    }
  };
  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      if (inCode) {
        out += `<pre>${esc(code.join("\n"))}</pre>`;
        code = [];
        inCode = false;
      } else {
        closeList();
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      code.push(line);
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      closeList();
      out += `<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`;
      continue;
    }
    const li = line.match(/^\s*(?:[-*]|\d+\.)\s+(.*)$/);
    if (li) {
      if (!inList) {
        out += "<ul>";
        inList = true;
      }
      out += `<li>${inline(li[1])}</li>`;
      continue;
    }
    closeList();
    if (line.trim()) out += `<p>${inline(line)}</p>`;
  }
  if (inCode) out += `<pre>${esc(code.join("\n"))}</pre>`;
  closeList();
  return out;
}
// The row header already names the recipients, so a post's leading
// "@a @b" is dropped from its preview.
export function stripLeadingMentions(text: string) {
  const t = String(text || "");
  const rest = t.replace(/^(\s*@[A-Za-z0-9_.-]+[,:]?)+\s*/, "");
  return rest || t;
}
