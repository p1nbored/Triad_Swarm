import { build } from "esbuild";
import { chmodSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const withTests = process.argv.includes("--tests");

const common = {
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  sourcemap: false,
  logLevel: "warning",
};

// The CLI bundle is committed so the plugin runs without an install step.
mkdirSync(resolve(root, "dist"), { recursive: true });
const cliOut = resolve(root, "dist", "triad-engine.cjs");
await build({ ...common, entryPoints: [resolve(root, "src", "main.ts")], outfile: cliOut });
chmodSync(cliOut, 0o755);
chmodSync(resolve(root, "bin", "triad-engine"), 0o755);

if (withTests) {
  // Test bundles sit beside dist/ so `__dirname/..` is the engine root in both.
  const outDir = resolve(root, ".test-build");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const testDir = resolve(root, "test");
  for (const file of readdirSync(testDir).filter((f) => f.endsWith(".test.ts"))) {
    await build({
      ...common,
      entryPoints: [resolve(testDir, file)],
      outfile: resolve(outDir, file.replace(/\.ts$/, ".cjs")),
    });
  }
}
