import {
  readdirSync,
  unlinkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

let tmpCounter = 0;

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Replace the file atomically so readers always see a complete document. */
export function atomicWriteFile(target: string, data: string): void {
  ensureDir(dirname(target));
  tmpCounter += 1;
  const tmp = join(dirname(target), `${basename(target)}.tmp.${process.pid}.${tmpCounter}`);
  try {
    writeFileSync(tmp, data, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function atomicWriteJson(target: string, value: unknown): void {
  atomicWriteFile(target, JSON.stringify(value, null, 2) + "\n");
}

/** Missing or unparseable files read as null; callers decide whether that is fatal. */
export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));

export function sleepSync(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

export interface LockOptions {
  /** Give up after this long. */
  timeoutMs?: number;
  /** A lock older than this was left by a crashed holder and is taken over. */
  staleMs?: number;
}

/**
 * Cross-process mutex built on mkdir, which is atomic on every filesystem the
 * run directory can live on. Critical sections are a few synchronous file
 * operations, so a short sleep-and-retry is enough.
 */
export function withFileLock<T>(lockDir: string, fn: () => T, opts: LockOptions = {}): T {
  const timeoutMs = opts.timeoutMs ?? 30000;
  const staleMs = opts.staleMs ?? 10000;
  const deadline = Date.now() + timeoutMs;
  // A unique owner file prevents concurrent reapers from unlinking a new holder's lock.
  const owner = join(lockDir, process.pid + "-" + ++tmpCounter);
  ensureDir(dirname(lockDir));
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(owner, "");
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        const [holder] = readdirSync(lockDir);
        if (holder && !isPidAlive(Number(holder.split("-")[0]))) {
          unlinkSync(join(lockDir, holder));
          rmdirSync(lockDir);
          continue;
        }
        // An empty lock may be between mkdir and owner publication, or between
        // unlink and rmdir. Reap it only if both transitions have timed out.
        if (!holder && Date.now() - statSync(lockDir).mtimeMs > staleMs) {
          rmdirSync(lockDir);
          continue;
        }
      } catch (race) {
        if (!["ENOENT", "ENOTEMPTY"].includes((race as NodeJS.ErrnoException).code ?? "")) throw race;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock ${lockDir}`);
      sleepSync(5 + Math.floor(Math.random() * 10));
    }
  }
  try {
    return fn();
  } finally {
    unlinkSync(owner);
    rmdirSync(lockDir);
  }
}

export function truncate(text: string, max: number, marker = "…"): string {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - marker.length)) + marker;
}

/** Keep the end of a log: the failure is almost always in the last lines. */
export function tail(text: string, max: number): string {
  if (text.length <= max) return text;
  return "…" + text.slice(text.length - max + 1);
}

export function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim());
  return (line ?? "").trim();
}

export function isPidAlive(pid: number | undefined | null): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function killProcessTree(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(-pid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    try {
      process.kill(pid, signal);
    } catch (single) {
      if ((single as NodeJS.ErrnoException).code !== "ESRCH") throw single;
    }
  }
}
