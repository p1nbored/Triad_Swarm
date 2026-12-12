// A cursor is the number of visible non-control messages. Sequence numbers can have gaps.
export function createReplay() {
  return {
    idx: null as number | null,
    playing: false,
    timer: null as number | null,
    animatedSeq: null as number | null,
  };
}
type Timed = { ts: number };
export function replayDelay(all: Timed[], idx: number) {
  const speed = Number((document.getElementById("replay-speed") as HTMLSelectElement).value) || 1;
  const timing = (document.getElementById("replay-timing") as HTMLSelectElement).value;
  if (timing === "even" || idx <= 0 || idx >= all.length) return 1400 / speed;
  const gap = all[idx].ts - all[idx - 1].ts;
  return Math.min(4000, Math.max(250, (gap || 0) / 60 / speed));
}
