#!/usr/bin/env node
import { readFileSync, statSync, watch } from "node:fs";
import { resolve, join } from "node:path";
import { parseArgs } from "node:util";

function main() {
  const { values: args } = parseArgs({
    options: {
      "swarm-dir": { type: "string" },
      "since-seq": { type: "string" },
      "wake-mode": { type: "string", default: "mentions" },
      "timeout-sec": { type: "string", default: "540" },
      help: { type: "boolean" },
    },
  });
  if (args.help)
    return console.log(
      "watch_board.mjs --swarm-dir <path> [--since-seq <n>] [--wake-mode mentions|anything] [--timeout-sec 540]",
    );
  if (!args["swarm-dir"]) throw Error("Missing --swarm-dir");
  const dir = resolve(args["swarm-dir"]);
  let since = args["since-seq"] === undefined ? undefined : Number(args["since-seq"]);
  const timeout = Number(args["timeout-sec"]);
  if (
    (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) ||
    !Number.isFinite(timeout) ||
    timeout < 0 ||
    !["mentions", "anything"].includes(args["wake-mode"])
  )
    throw Error("Invalid watcher arguments");
  const deadline = Date.now() + timeout * 1000;
  let working = new Set();
  let observedSettle = false;
  let stamp = "";
  let posts = [];
  let done = false;
  let watcher, timer, alarm;
  function finish() {
    done = true;
    watcher?.close();
    clearInterval(timer);
    clearTimeout(alarm);
  }
  function check() {
    if (done) return;
    try {
      const doc = JSON.parse(readFileSync(join(dir, "members.json"), "utf8"));
      since ??= doc.members.coordinator?.last_read_seq ?? 0;
      const workers = Object.entries(doc.members)
        .filter(([, m]) => m.model_alias || ["claude", "codex"].includes(m.provider))
        .map(([name, m]) => ({ name, status: m.status }));
      if (workers.some((w) => working.has(w.name) && ["waiting", "stopped", "killed"].includes(w.status)))
        observedSettle = true;
      working = new Set(workers.filter((w) => w.status === "working").map((w) => w.name));
      const file = join(dir, "board.jsonl");
      const { size, mtimeMs } = statSync(file);
      const version = size + ":" + mtimeMs;
      if (stamp !== version) {
        posts = readFileSync(file, "utf8")
          .split("\n")
          .slice(0, -1)
          .flatMap((line) => {
            try {
              return [JSON.parse(line)];
            } catch {
              return [];
            }
          });
        stamp = version;
      }
      const head_seq = posts.at(-1)?.seq ?? 0;
      const unread_messages = posts.filter(
        (m) => m.seq > since && m.agent !== "coordinator" && !m.control && m.kind !== "control",
      );
      // Replay channel lifetimes. The coordinator subscribes to every active channel.
      const active = new Set(["main"]);
      const addressed = new Set();
      for (const m of posts) {
        if (m.control?.op === "archive") active.delete(m.control.channel);
        else if (m.channel) active.add(m.channel);
        if (m.channel_mentions?.some((ch) => active.has(ch))) addressed.add(m.seq);
      }
      const wake = unread_messages.some(
        (m) =>
          m.kind !== "system" &&
          (args["wake-mode"] === "anything" ||
            addressed.has(m.seq) ||
            m.all ||
            m.mentions?.includes("coordinator") ||
            /(?<![\p{L}\p{Nd}_-])@(?:coordinator|all)(?![\p{L}\p{Nd}_-])/iu.test(m.text) ||
            (["monitor", "system"].includes(m.agent) && m.text.startsWith("[stall]"))),
      );
      const settled =
        workers.length &&
        !working.size &&
        (observedSettle ||
          unread_messages.some((m) => m.kind !== "system" && workers.some((w) => w.name === m.agent)));
      const status =
        doc.status === "closed"
          ? "swarm_closed"
          : wake
            ? args["wake-mode"] === "anything"
              ? "anything"
              : "mentions"
            : settled
              ? "workers_settled"
              : Date.now() >= deadline
                ? "watch_window_elapsed"
                : null;
      if (status) {
        finish();
        console.log(JSON.stringify({ status, swarm_dir: dir, head_seq, unread_messages, workers }));
      }
    } catch (err) {
      finish();
      console.error(err.message);
      process.exitCode = 1;
    }
  }
  check();
  if (done) return;
  try {
    watcher = watch(dir, (_, name) => {
      if (!name || name === "board.jsonl" || name === "members.json") check();
    });
    watcher.on("error", () => watcher.close());
  } catch {
    /* Some sandbox filesystems only support the interval fallback. */
  }
  timer = setInterval(check, 600);
  alarm = setTimeout(check, Math.max(0, deadline - Date.now()));
  check();
}
try {
  main();
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
