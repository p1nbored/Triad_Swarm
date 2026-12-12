import { watch } from "node:fs";
import { BoardStore, readMembersDoc } from "./board_store";
import { inbox } from "./channels";
import type { WakeMode } from "./types";
export async function watchBoard(dir: string, baseline: number | undefined, mode: WakeMode, timeout: number) {
  const deadline = Date.now() + timeout * 1000;
  const board = new BoardStore(dir);
  const check = () => {
    const d = readMembersDoc(dir),
      m = d.members.coordinator;
    const all = board.readAll();
    baseline ??= m.last_read_seq;
    const { waking, unread } = inbox(
      "coordinator",
      { ...m, last_read_seq: Math.min(m.last_read_seq, baseline), wake_mode: mode },
      all,
    );
    const status =
      d.status === "closed"
        ? "swarm_closed"
        : waking.length
          ? mode
          : Date.now() >= deadline
            ? "watch_window_elapsed"
            : null;
    return status
      ? { status, head_seq: all.at(-1)?.seq ?? 0, swarm_dir: dir, unread_messages: unread }
      : null;
  };
  const initial = check();
  if (initial) return initial;
  return new Promise((resolve, reject) => {
    const timer = setInterval(poll, 600),
      alarm = setTimeout(poll, Math.max(0, deadline - Date.now()));
    let subscription: ReturnType<typeof watch> | undefined;
    function stop() {
      clearInterval(timer);
      clearTimeout(alarm);
      subscription?.close();
    }
    function poll() {
      try {
        const r = check();
        if (r) {
          stop();
          resolve(r);
        }
      } catch (e) {
        stop();
        reject(e);
      }
    }
    try {
      subscription = watch(dir, poll);
      subscription.on("error", () => subscription?.close());
    } catch {
      /* fallback timer */
    }
    poll();
  });
}
