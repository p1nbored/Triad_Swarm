import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { buildWorkerEnv, loadConfig } from "../src/config";

const guard = resolve(__dirname, "../bin/macos-browser-guard.cjs");

test("macOS headless protection stays local to workers and preserves Node options", () => {
  const before = process.env.NODE_OPTIONS;
  const cfg = loadConfig(resolve(__dirname, ".."));
  const worker = buildWorkerEnv(cfg);
  const enabled = process.platform === "darwin" && process.env.SWARM_ALLOW_HEADLESS_CHROME !== "1";
  if (enabled) assert.ok(worker.NODE_OPTIONS?.includes("--require=" + JSON.stringify(guard)));
  else assert.equal(worker.NODE_OPTIONS, before);
  if (before) assert.ok(worker.NODE_OPTIONS?.includes(before));
  assert.equal(buildWorkerEnv(cfg, true).NODE_OPTIONS, before);
  assert.equal(process.env.NODE_OPTIONS, before);
});

test("worker rejects Chrome launch attempts before exec, preserving unrelated commands", (t) => {
  const root = mkdtempSync(join(tmpdir(), "triad browser "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "bin"));
  const preload = join(root, "bin", "macos-browser-guard.cjs");
  copyFileSync(guard, preload);
  const browser = join(root, "Google Chrome");
  const shell = join(root, "chrome-headless-shell");
  const marker = join(root, "launched");
  for (const path of [browser, shell, join(root, "other")]) {
    writeFileSync(path, '#!/bin/sh\nprintf "started" >> "$MARKER"\n', { mode: 0o755 });
  }
  const cfg = loadConfig(resolve(__dirname, ".."));
  cfg.cliBundle = join(root, "dist", "swarm-engine.cjs");
  const before = { ...process.env };
  let env: NodeJS.ProcessEnv;
  try {
    process.env.NODE_OPTIONS = "--no-warnings";
    process.env.SWARM_ALLOW_HEADLESS_CHROME = "1";
    assert.equal(buildWorkerEnv(cfg).NODE_OPTIONS, "--no-warnings");
    process.env.SWARM_ALLOW_HEADLESS_CHROME = "0";
    env = buildWorkerEnv(cfg);
  } finally {
    for (const key of ["NODE_OPTIONS", "SWARM_ALLOW_HEADLESS_CHROME"]) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
  env.MARKER = marker;
  // Exercise the same preload on non-macOS CI without enabling it in production.
  if (process.platform !== "darwin") env.NODE_OPTIONS += " --require=" + JSON.stringify(preload);
  const script = `
    import { spawn, execFile, spawnSync, execFileSync } from "node:child_process";
    import { promisify } from "node:util";
    import assert from "node:assert/strict";
    const [chrome, shell] = process.argv.slice(1);
    const blocked = { code: "ERR_TRIAD_HEADLESS_CHROME" };
    assert.throws(() => spawn(chrome, ["--headless=new"]), blocked);
    assert.throws(() => execFile(chrome, ["--headless"]), blocked);
    assert.throws(() => spawnSync(shell), blocked);
    assert.throws(() => execFileSync(shell, ["--remote-debugging-pipe"]), blocked);
    await assert.rejects(async () => promisify(execFile)(shell, []), blocked);
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script, browser, shell], { env });
  assert.equal(existsSync(marker), false);
  const control = `
    const { execFileSync } = require("node:child_process");
    const [chrome, shell, other] = process.argv.slice(1);
    execFileSync(chrome, ["--version"]);
    execFileSync(chrome, []);
    execFileSync(shell, ["--help"]);
    execFileSync(other, ["--headless"]);
    process.env.SWARM_ALLOW_HEADLESS_CHROME = "1";
    execFileSync(shell, []);
  `;
  execFileSync(
    process.execPath,
    ["--input-type=commonjs", "-e", control, browser, shell, join(root, "other")],
    { env },
  );
  assert.equal(readFileSync(marker, "utf8"), "started".repeat(5));
});
