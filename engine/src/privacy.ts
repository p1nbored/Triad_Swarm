import type { TranscriptEvent } from "./types";
import { truncate } from "./fsx";

export function redact(value: string) {
  return value
    .replace(/\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[\w.-]+/gi, "[redacted]")
    .replace(/(\bBearer\s+)[^\s"']+/gi, "$1[redacted]")
    .replace(
      /(["']?\b[\w-]*(?:api[_-]?key|token|secret|password|authorization|session[_-]?id|thread[_-]?id|cookie)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,}]+)/gi,
      '$1"[redacted]"',
    );
}

export function safeEvent(e: TranscriptEvent): TranscriptEvent {
  const kind =
    e.kind ??
    (e.type === "USER_INPUT"
      ? "prompt"
      : e.type === "ERROR_MESSAGE"
        ? "error"
        : e.type === "PLANNER_RESPONSE"
          ? "text"
          : "system");
  const hidden = kind === "thinking" || kind === "prompt" || e.type === "USER_INPUT";
  const raw = e as TranscriptEvent & { error?: string };
  const type =
    e.type ??
    (e.kind === "error"
      ? "ERROR_MESSAGE"
      : e.kind === "prompt"
        ? "USER_INPUT"
        : e.kind === "text"
          ? "PLANNER_RESPONSE"
          : "GENERIC");
  return {
    ts: e.ts,
    kind,
    turn: e.turn,
    step_index: e.step_index,
    type,
    status: e.status ?? (e.kind === "error" ? "ERROR" : "DONE"),
    background: e.background,
    title: !hidden && e.title ? truncate(redact(e.title), 160) : undefined,
    text: hidden ? "[private]" : truncate(redact(String(e.text ?? raw.error ?? "")), 8192),
  };
}
