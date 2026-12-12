import { resolve } from "node:path";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig({
  plugins: [viteSingleFile()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    assetsInlineLimit: 10000000,
    cssMinify: false,
    cssCodeSplit: false,
    rollupOptions: {
      input: resolve(__dirname, "board.html"),
    },
  },
});
