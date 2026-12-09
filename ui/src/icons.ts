export const ICONS = {
  search: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.25"/><path d="m10.25 10.25 3.25 3.25"/></svg>`,
  filter: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5h11M4.5 8h7M6.5 11.5h3"/></svg>`,
  arrowRight: `<svg class="icon" style="width:11px;height:11px" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h9.5M9 4.5 12.5 8 9 11.5"/></svg>`,
  play: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path class="fill" d="M5 3.6v8.8a.5.5 0 0 0 .76.43l7-4.4a.5.5 0 0 0 0-.86l-7-4.4A.5.5 0 0 0 5 3.6z"/></svg>`,
  pause: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><rect class="fill" x="4" y="3.5" width="2.75" height="9" rx=".75"/><rect class="fill" x="9.25" y="3.5" width="2.75" height="9" rx=".75"/></svg>`,
  stop: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><rect class="fill" x="4" y="4" width="8" height="8" rx="1.2"/></svg>`,
  start: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 3.5v9"/><path class="fill" d="M12.5 3.8v8.4a.4.4 0 0 1-.62.33L6.3 8.33a.4.4 0 0 1 0-.66l5.58-4.2a.4.4 0 0 1 .62.33z"/></svg>`,
  prev: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5"/></svg>`,
  next: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg>`,
  file: `<svg class="icon" style="width:12px;height:12px" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5h5.5L12.5 5.5v8a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"/><path d="M9.5 2.5v3h3"/></svg>`,
  download: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v7.5M5 7.5 8 10.5l3-3"/><path d="M3 12.5h10"/></svg>`,
  close: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`,
  shield: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2 3 4.2v3.6c0 3.1 2.1 5.6 5 6.4 2.9-.8 5-3.3 5-6.4V4.2L8 2z"/></svg>`,
  plus: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h9M8 3.5v9"/></svg>`,
  minus: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h9"/></svg>`,
  fit: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 6V3h3M10 3h3v3M13 10v3h-3M6 13H3v-3"/></svg>`,
  chat: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.5h10a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1H6.5L3 13.5v-10z"/></svg>`,
  film: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3.5" width="11" height="9" rx="1.2"/><path d="M5.5 3.5v9M10.5 3.5v9M2.5 6.5h3M10.5 6.5h3M2.5 9.5h3M10.5 9.5h3"/></svg>`,
  triadHero: `<svg width="56" height="56" viewBox="0 0 96 96" fill="none" aria-hidden="true">
    <path d="M48 24 L24 66 L72 66 Z" stroke="currentColor" stroke-opacity="0.3" stroke-width="2" stroke-dasharray="3 4"/>
    <polygon points="48,11 60,18 60,32 48,39 36,32 36,18" fill="rgba(37,99,235,0.16)" stroke="#3b82f6" stroke-width="2"/>
    <polygon points="24,53 36,60 36,74 24,81 12,74 12,60" fill="rgba(217,119,6,0.16)" stroke="#f59e0b" stroke-width="2"/>
    <polygon points="72,53 84,60 84,74 72,81 60,74 60,60" fill="rgba(5,150,105,0.16)" stroke="#10b981" stroke-width="2"/>
    <circle cx="48" cy="52" r="5" fill="currentColor" fill-opacity="0.75"/>
  </svg>`,
};

export type ModelFamily = "gemini" | "claude" | "codex" | "human";

export function detectModelFamily(modelOrAgent = "", provider = ""): ModelFamily {
  const s = `${modelOrAgent} ${provider}`.toLowerCase();
  if (s.includes("human") || modelOrAgent.toLowerCase() === "user") return "human";
  if (s.includes("gemini") || s.includes("google") || s.includes("antigravity") || s.includes("liaison")) {
    return "gemini";
  }
  if (s.includes("codex") || s.includes("openai") || s.includes("gpt") || s.includes("o1") || s.includes("o3") || s.includes("o4")) {
    return "codex";
  }
  return "claude";
}

export function familyGlyphSvg(family: ModelFamily): string {
  if (family === "gemini") {
    return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 3C13.2 8.8 15.2 10.8 21 12C15.2 13.2 13.2 15.2 12 21C10.8 15.2 8.8 13.2 3 12C8.8 10.8 10.8 8.8 12 3Z" fill="currentColor"/>
    </svg>`;
  }
  if (family === "codex") {
    return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M7 8L11 12L7 16M13 16H17" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`;
  }
  if (family === "human") {
    return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="8" r="3.5" stroke="currentColor" stroke-width="2"/>
      <path d="M5.5 19.5C6.8 16.3 9.2 15 12 15C14.8 15 17.2 16.3 18.5 19.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
    </svg>`;
  }
  return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="3.2" fill="currentColor"/>
    <path d="M12 4V6.8M12 17.2V20M4 12H6.8M17.2 12H20M6.3 6.3L8.3 8.3M15.7 15.7L17.7 17.7M17.7 6.3L15.7 8.3M8.3 15.7L6.3 17.7" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
  </svg>`;
}
