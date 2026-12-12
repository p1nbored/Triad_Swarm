#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log(
    "watch_board.mjs --swarm-dir <path> [--since-seq <n>] [--wake-mode mentions|anything] [--timeout-sec 540]",
  );
} else {
  const cli = fileURLToPath(new URL("../../../engine/dist/swarm-engine.cjs", import.meta.url));
  const child = spawn(process.execPath, [cli, "watch", ...args], { stdio: "inherit" });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => child.kill(signal));
  child.once("exit", (code) => {
    process.exitCode = code ?? 1;
  });
}
