import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicWriteJson, ensureDir, nowIso, readJson, sleep } from "./fsx";
import type { SchemaRegistry } from "./schema";
import type { EventRequest, EventType } from "./types";

/**
 * Bidirectional event mailbox (PLAN.md Section 4.2 item 5).
 *
 *   events/outbox/<event_id>.req.json   engine -> AGY
 *   events/inbox/<event_id>.res.json    AGY -> engine
 *
 * Requests are written atomically, so watch_outbox.mjs only ever sees a
 * complete envelope. AGY marks reply-less events with <event_id>.ack.json.
 */

export const EVENT_TYPES: EventType[] = [
  "NEED_GEMINI_PROPOSAL",
  "NEED_BROWSER_QA",
  "NEED_IMAGE_GEN",
  "NEED_SECURITY_AUDIT",
  "PEER_BOARD_MENTION",
  "USER_ESCALATION",
  "MISSION_COMPLETE",
];

const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

export interface PendingEvent extends EventRequest {
  file: string;
  answered: boolean;
}

export class Mailbox {
  readonly outbox: string;
  readonly inbox: string;

  constructor(
    runDir: string,
    private readonly missionId: string,
    private readonly schemas: SchemaRegistry
  ) {
    this.outbox = ensureDir(join(runDir, "events", "outbox"));
    this.inbox = ensureDir(join(runDir, "events", "inbox"));
  }

  private requestFile(eventId: string): string {
    return join(this.outbox, `${eventId}.req.json`);
  }

  responseFile(eventId: string): string {
    return join(this.inbox, `${eventId}.res.json`);
  }

  list(): PendingEvent[] {
    const out: PendingEvent[] = [];
    for (const name of readdirSync(this.outbox).filter((f) => f.endsWith(".req.json")).sort()) {
      const file = join(this.outbox, name);
      const req = readJson<EventRequest>(file);
      if (!req || typeof req.type !== "string") continue;
      const eventId = name.slice(0, -".req.json".length);
      out.push({
        ...req,
        event_id: eventId,
        file,
        answered: existsSync(this.responseFile(eventId)) || existsSync(join(this.inbox, `${eventId}.ack.json`)),
      });
    }
    return out;
  }

  /** Ids sort in emission order: 0003-need-browser-qa. */
  emit(type: EventType, payload: Record<string, unknown>, expectsReply = true): EventRequest {
    const taken = readdirSync(this.outbox).filter((f) => f.endsWith(".req.json")).length;
    let n = taken + 1;
    let eventId = "";
    do {
      eventId = `${String(n).padStart(4, "0")}-${type.toLowerCase().replace(/_/g, "-")}`;
      n += 1;
    } while (existsSync(this.requestFile(eventId)));

    const request: EventRequest = {
      event_id: eventId,
      type,
      ts: nowIso(),
      mission_id: this.missionId,
      expects_reply: expectsReply,
      payload,
    };
    this.schemas.assert("event_request", request);
    atomicWriteJson(this.requestFile(eventId), request);
    return request;
  }

  request(eventId: string): EventRequest | null {
    if (!EVENT_ID_RE.test(eventId)) return null;
    return readJson<EventRequest>(this.requestFile(eventId));
  }

  /**
   * The fulfilled payload, or null while unanswered. AGY wraps replies as
   * `{event_id, submitted_at, result}`; a bare object is accepted as the result.
   */
  response(eventId: string): Record<string, unknown> | null {
    const raw = readJson<Record<string, unknown>>(this.responseFile(eventId));
    if (!raw || typeof raw !== "object") return null;
    const result = raw.result;
    if (result && typeof result === "object" && !Array.isArray(result)) return result as Record<string, unknown>;
    return raw;
  }

  /**
   * Waits for a reply without spending tokens. Returns null on timeout so the
   * caller can degrade (for example, run the RFC arena with two proposals).
   * `check` is called every poll and throws to abandon the wait on abort.
   */
  async awaitResponse(
    eventId: string,
    opts: { timeoutMs?: number; pollMs?: number; check?: () => void } = {}
  ): Promise<Record<string, unknown> | null> {
    const deadline = opts.timeoutMs === undefined ? Infinity : Date.now() + opts.timeoutMs;
    const pollMs = opts.pollMs ?? 400;
    for (;;) {
      opts.check?.();
      const res = this.response(eventId);
      if (res) return res;
      if (Date.now() >= deadline) return null;
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  /**
   * `triad-engine reply-event`: validates and files a response. agy-server
   * writes the inbox file itself and then passes that same path as --file, so
   * source and destination are often identical.
   */
  deliver(eventId: string, sourceFile: string): { request: EventRequest | null; inboxFile: string; wrapped: boolean } {
    if (!EVENT_ID_RE.test(eventId)) throw new Error(`Invalid event id "${eventId}"`);
    // A reply nobody asked for is still filed: agy-server has usually written
    // the inbox file already, and refusing it would not take it back. The
    // caller is told that no request matched.
    const request = this.request(eventId);

    const source = resolve(sourceFile);
    const body = readJson<unknown>(source);
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new Error(`${source} is missing or is not a JSON object`);
    }
    const record = body as Record<string, unknown>;
    const isEnvelope = record.result !== undefined && typeof record.result === "object" && record.result !== null;
    const envelope = isEnvelope
      ? { ...record, event_id: eventId }
      : { event_id: eventId, submitted_at: nowIso(), result: record };
    this.schemas.assert("event_response", envelope);

    const inboxFile = this.responseFile(eventId);
    if (source !== resolve(inboxFile) || !isEnvelope) atomicWriteJson(inboxFile, envelope);
    return { request, inboxFile, wrapped: !isEnvelope };
  }
}
