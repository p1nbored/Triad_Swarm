import { build } from "esbuild";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const outDir = resolve(root, "dist");

mkdirSync(outDir, { recursive: true });

const targets = [
  { entry: "src/index.ts", out: "dist/index.cjs" },
  { entry: "src/hook_pre_tool.ts", out: "dist/hook_pre_tool.cjs" },
  { entry: "src/hook_stop.ts", out: "dist/hook_stop.cjs" },
];

for (const t of targets) {
  const outfile = resolve(root, t.out);
  await build({
    entryPoints: [resolve(root, t.entry)],
    outfile,
    bundle: true,
    platform: "node",
    target: "node20",
    format: "cjs",
    sourcemap: false,
    logLevel: "info",
  });
  chmodSync(outfile, 0o755);
}
