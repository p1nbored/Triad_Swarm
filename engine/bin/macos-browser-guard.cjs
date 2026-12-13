"use strict";

// macOS may show a crash dialog before Chrome can initialize its own crash
// handler. Catch the direct Node launches used by Playwright and Puppeteer
// before creating a process. This is a worker convenience, not a sandbox.
const { basename } = require("node:path");
const child = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");

function check(file, args) {
  if (typeof file !== "string" || process.env.SWARM_ALLOW_HEADLESS_CHROME === "1") return;
  const name = basename(file);
  const shell = /^(?:chrome-headless-shell|headless_shell)$/i.test(name);
  const desktop = /^(?:Google Chrome(?: for Testing)?|chrome|chromium)$/i.test(name);
  if (!shell && !desktop) return;
  const flags = Array.isArray(args) ? args : [];
  if (flags.some((arg) => arg === "--version" || arg === "--help")) return;
  if (desktop && !flags.some((arg) => /^--headless(?:=|$)/.test(arg))) return;
  throw Object.assign(
    new Error(
      "Triad skipped a headless Chrome launch to avoid a macOS worker crash. " +
        "Reuse a running browser or another renderer. Report this once without retrying.",
    ),
    { code: "ERR_TRIAD_HEADLESS_CHROME" },
  );
}

// Async spawn, execFile and promisified execFile all reach this entry point.
// Keep function properties and receiver semantics for unrelated commands.
child.ChildProcess.prototype.spawn = new Proxy(child.ChildProcess.prototype.spawn, {
  apply(target, self, args) {
    check(args[0]?.file, args[0]?.args);
    return Reflect.apply(target, self, args);
  },
});
for (const method of ["spawnSync", "execFileSync"]) {
  child[method] = new Proxy(child[method], {
    apply(target, self, args) {
      check(args[0], args[1]);
      return Reflect.apply(target, self, args);
    },
  });
}
syncBuiltinESMExports();
