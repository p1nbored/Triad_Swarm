export const ICONS = {
  search: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.25"/><path d="m10.25 10.25 3.25 3.25"/></svg>`,
  filter: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5h11M4.5 8h7M6.5 11.5h3"/></svg>`,
  arrowRight: `<svg class="icon" style="width:11px;height:11px" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h9.5M9 4.5 12.5 8 9 11.5"/></svg>`,
  play: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path class="fill" d="M5 3.6v8.8a.5.5 0 0 0 .76.43l7-4.4a.5.5 0 0 0 0-.86l-7-4.4A.5.5 0 0 0 5 3.6z"/></svg>`,
  pause: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><rect class="fill" x="4" y="3.5" width="2.75" height="9" rx=".75"/><rect class="fill" x="9.25" y="3.5" width="2.75" height="9" rx=".75"/></svg>`,
  start: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 3.5v9"/><path class="fill" d="M12.5 3.8v8.4a.4.4 0 0 1-.62.33L6.3 8.33a.4.4 0 0 1 0-.66l5.58-4.2a.4.4 0 0 1 .62.33z"/></svg>`,
  prev: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5"/></svg>`,
  next: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg>`,
  file: `<svg class="icon" style="width:12px;height:12px" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5h5.5L12.5 5.5v8a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"/><path d="M9.5 2.5v3h3"/></svg>`,
  download: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v7.5M5 7.5 8 10.5l3-3"/><path d="M3 12.5h10"/></svg>`,
  close: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`,
  plus: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h9M8 3.5v9"/></svg>`,
  minus: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h9"/></svg>`,
  fit: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 6V3h3M10 3h3v3M13 10v3h-3M6 13H3v-3"/></svg>`,
  chat: `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.5h10a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1H6.5L3 13.5v-10z"/></svg>`,
  triadHero: `<svg width="64" height="64" viewBox="0 0 256 256" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id="ts-hero-gem" x1="88" y1="36" x2="168" y2="116" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#60A5FA"/>
        <stop offset="100%" stop-color="#2563EB"/>
      </linearGradient>
      <linearGradient id="ts-hero-cla" x1="34" y1="126" x2="122" y2="214" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#E88868"/>
        <stop offset="100%" stop-color="#C86140"/>
      </linearGradient>
      <linearGradient id="ts-hero-gpt" x1="134" y1="126" x2="222" y2="214" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#34D399"/>
        <stop offset="100%" stop-color="#059669"/>
      </linearGradient>
    </defs>
    <path d="M128 78 L78 168 L178 168 Z" stroke="#94A3B8" stroke-opacity="0.55" stroke-width="5" stroke-dasharray="7 6" stroke-linejoin="round"/>
    <polygon points="128,34 166,56 166,100 128,122 90,100 90,56" fill="url(#ts-hero-gem)" stroke="#1E293B" stroke-width="6" stroke-linejoin="round"/>
    <polygon points="128,46 155,62 155,94 128,110 101,94 101,62" stroke="#FFFFFF" stroke-opacity="0.35" stroke-width="2.5" stroke-linejoin="round"/>
    <path d="M128 58 C130.5 69.5 136.5 75.5 148 78 C136.5 80.5 130.5 86.5 128 98 C125.5 86.5 119.5 80.5 108 78 C119.5 75.5 125.5 69.5 128 58 Z" fill="#FFFFFF"/>
    <polygon points="78,124 116,146 116,190 78,212 40,190 40,146" fill="url(#ts-hero-cla)" stroke="#1E293B" stroke-width="6" stroke-linejoin="round"/>
    <polygon points="78,136 105,152 105,184 78,200 51,184 51,152" stroke="#FFFFFF" stroke-opacity="0.35" stroke-width="2.5" stroke-linejoin="round"/>
    <g transform="translate(57.6, 147.6) scale(1.7)">
      <path fill="#FFFFFF" d="m4.714 15.956l4.718-2.648l.079-.23l-.08-.128h-.23l-.79-.048l-2.695-.073l-2.337-.097l-2.265-.122l-.57-.121l-.535-.704l.055-.353l.48-.321l.685.06l1.518.104l2.277.157l1.651.098l2.447.255h.389l.054-.158l-.133-.097l-.103-.098l-2.356-1.596l-2.55-1.688l-1.336-.972l-.722-.491L2 6.223l-.158-1.008l.656-.722l.88.06l.224.061l.893.686l1.906 1.476l2.49 1.833l.364.304l.146-.104l.018-.072l-.164-.274l-1.354-2.446l-1.445-2.49l-.644-1.032l-.17-.619a3 3 0 0 1-.103-.729L6.287.133L6.7 0l.995.134l.42.364l.619 1.415L9.735 4.14l1.555 3.03l.455.898l.243.832l.09.255h.159V9.01l.127-1.706l.237-2.095l.23-2.695l.08-.76l.376-.91l.747-.492l.583.28l.48.685l-.067.444l-.286 1.851l-.558 2.903l-.365 1.942h.213l.243-.242l.983-1.306l1.652-2.064l.728-.82l.85-.904l.547-.431h1.032l.759 1.129l-.34 1.166l-1.063 1.347l-.88 1.142l-1.263 1.7l-.79 1.36l.074.11l.188-.02l2.853-.606l1.542-.28l1.84-.315l.832.388l.09.395l-.327.807l-1.967.486l-2.307.462l-3.436.813l-.043.03l.049.061l1.548.146l.662.036h1.62l3.018.225l.79.522l.473.638l-.08.485l-1.213.62l-1.64-.389l-3.825-.91l-1.31-.329h-.183v.11l1.093 1.068l2.003 1.81l2.508 2.33l.127.578l-.321.455l-.34-.049l-2.204-1.657l-.85-.747l-1.925-1.62h-.127v.17l.443.649l2.343 3.521l.122 1.08l-.17.353l-.607.213l-.668-.122l-1.372-1.924l-1.415-2.168l-1.141-1.943l-.14.08l-.674 7.254l-.316.37l-.728.28l-.607-.461l-.322-.747l.322-1.476l.388-1.924l.316-1.53l.285-1.9l.17-.632l-.012-.042l-.14.018l-1.432 1.967l-2.18 2.945l-1.724 1.845l-.413.164l-.716-.37l.066-.662l.401-.589l2.386-3.036l1.439-1.882l.929-1.086l-.006-.158h-.055L4.138 18.56l-1.13.146l-.485-.456l.06-.746l.231-.243l1.907-1.312Z"/>
    </g>
    <polygon points="178,124 216,146 216,190 178,212 140,190 140,146" fill="url(#ts-hero-gpt)" stroke="#1E293B" stroke-width="6" stroke-linejoin="round"/>
    <polygon points="178,136 205,152 205,184 178,200 151,184 151,152" stroke="#FFFFFF" stroke-opacity="0.35" stroke-width="2.5" stroke-linejoin="round"/>
    <g transform="translate(158.8, 148.8) scale(1.6)">
      <path fill="#FFFFFF" d="M22.282 9.821a6 6 0 0 0-.516-4.91a6.05 6.05 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a6 6 0 0 0-3.998 2.9a6.05 6.05 0 0 0 .743 7.097a5.98 5.98 0 0 0 .51 4.911a6.05 6.05 0 0 0 6.515 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.772-4.206a6 6 0 0 0 3.997-2.9a6.06 6.06 0 0 0-.747-7.073M13.26 22.43a4.48 4.48 0 0 1-2.876-1.04l.141-.081l4.779-2.758a.8.8 0 0 0 .392-.681v-6.737l2.02 1.168a.07.07 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085l4.783 2.759a.77.77 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646M2.34 7.896a4.5 4.5 0 0 1 2.366-1.973V11.6a.77.77 0 0 0 .388.677l5.815 3.354l-2.02 1.168a.08.08 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.08.08 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667m2.01-3.023l-.141-.085l-4.774-2.782a.78.78 0 0 0-.785 0L9.409 9.23V6.897a.07.07 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.8.8 0 0 0-.393.681zm1.097-2.365l2.602-1.5l2.607 1.5v2.999l-2.597 1.5l-2.607-1.5Z"/>
    </g>
  </svg>`,
};

export type ModelFamily = "gemini" | "claude" | "codex" | "human";

export function detectModelFamily(modelOrAgent = "", provider = ""): ModelFamily {
  const s = `${modelOrAgent} ${provider}`.toLowerCase();
  if (s.includes("human") || modelOrAgent.toLowerCase() === "user") return "human";
  if (s.includes("gemini") || s.includes("google") || s.includes("antigravity")) {
    return "gemini";
  }
  if (s.includes("codex") || s.includes("openai") || s.includes("gpt") || s.includes("o1") || s.includes("o3") || s.includes("o4")) {
    return "codex";
  }
  return "claude";
}
