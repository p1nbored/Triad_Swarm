import { join } from "node:path";
import { atomicWriteJson, nowIso, readJson, sleep } from "./fsx";
import type { ControlDoc } from "./types";

/**
 * control.json is the human-intervention channel shared with agy-server:
 * `triad-engine intervene` (and agy-server's own mirror write) set `status`,
 * and the supervisor polls it.
 *
 *  - paused   no new agent or gate command starts; in-flight ones finish
 *  - aborted  every child process is killed and the run halts
 */

export class MissionAborted extends Error {
  constructor(message = "Mission aborted by human intervention") {
    super(message);
    this.name = "MissionAborted";
  }
}

export type ControlStatus = NonNullable<ControlDoc["status"]>;

export class ControlChannel {
  readonly file: string;
  private cached: ControlStatus = "running";
  private timer: NodeJS.Timeout | null = null;
  private readonly abortHandlers: Array<() => void> = [];
  private readonly changeHandlers: Array<(status: ControlStatus) => void> = [];

  constructor(runDir: string) {
    this.file = join(runDir, "control.json");
    this.cached = this.read().status ?? "running";
  }

  read(): ControlDoc {
    return readJson<ControlDoc>(this.file) ?? {};
  }

  write(patch: Partial<ControlDoc>): ControlDoc {
    const next: ControlDoc = { ...this.read(), ...patch, updated_at: nowIso() };
    atomicWriteJson(this.file, next);
    if (next.status) this.cached = next.status;
    return next;
  }

  status(): ControlStatus {
    return this.cached;
  }

  onAbort(handler: () => void): void {
    this.abortHandlers.push(handler);
  }

  onChange(handler: (status: ControlStatus) => void): void {
    this.changeHandlers.push(handler);
  }

  /** Re-reads control.json; fires handlers on a status transition. */
  refresh(): ControlStatus {
    const status = this.read().status ?? "running";
    if (status !== this.cached) {
      this.cached = status;
      for (const handler of this.changeHandlers) handler(status);
      if (status === "aborted") for (const handler of this.abortHandlers) handler();
    }
    return status;
  }

  startPolling(intervalMs = 400): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.refresh(), intervalMs);
    this.timer.unref();
  }

  stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Throws MissionAborted once the mission has been aborted. */
  check(): void {
    if (this.cached === "aborted") throw new MissionAborted();
  }

  /** Safe point: returns immediately while running, blocks while paused, throws on abort. */
  async gate(): Promise<void> {
    for (;;) {
      this.refresh();
      this.check();
      if (this.cached !== "paused") return;
      await sleep(300);
    }
  }
}
