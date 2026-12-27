import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build as esbuild } from "esbuild";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

const __filename = fileURLToPath(import.meta.url);
const pluginRoot = path.dirname(__filename);
const srcDir = path.join(pluginRoot, "src");
const cepOutDir = path.join(pluginRoot, "dist", "cep");
const manifestSrc = path.join(pluginRoot, "CSXS", "manifest.xml");
const manifestDest = path.join(cepOutDir, "CSXS", "manifest.xml");
const runtimeBundleDest = path.join(cepOutDir, "panel-runtime.cjs");

function cepAssetsPlugin(): Plugin {
  return {
    name: "pulse-cep-assets",
    apply: "build",
    async closeBundle() {
      await fs.mkdir(path.dirname(manifestDest), { recursive: true });
      await fs.copyFile(manifestSrc, manifestDest);

      await esbuild({
        stdin: {
          contents: [
            'export { AeCepHostAdapter, AePanelRuntime } from "./src/index.ts";',
            'export { DEFAULT_PORTS, WindowsDpapiSecretStore } from "@pulse/security";',
          ].join("\n"),
          resolveDir: pluginRoot,
          loader: "ts",
        },
        bundle: true,
        platform: "node",
        format: "cjs",
        target: "node16",
        external: ["bufferutil", "utf-8-validate"],
        outfile: runtimeBundleDest,
        logLevel: "warning",
      });
    },
  };
}

export default defineConfig({
  root: srcDir,
  base: "./",
  plugins: [react(), cepAssetsPlugin()],
  build: {
    outDir: cepOutDir,
    emptyOutDir: false,
    sourcemap: true,
  },
  test: {
    root: pluginRoot,
    include: ["tests/**/*.test.ts"],
  },
});
