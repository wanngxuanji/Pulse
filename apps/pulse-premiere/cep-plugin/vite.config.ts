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
    name: "pulse-premiere-cep-assets",
    apply: "build",
    async buildStart() {
      await fs.rm(path.join(cepOutDir, "assets"), { recursive: true, force: true });
    },
    transformIndexHtml: {
      order: "post",
      handler(html) {
        return html.replace(/<(script|link)\b[^>]*>/gi, (tag) => {
          let next = tag.replace(/\s+crossorigin(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, "");
          if (/^<script\b/i.test(next) && /\s+type=(?:"module"|'module')/i.test(next)) {
            next = next.replace(/\s+type=(?:"module"|'module')/i, "");
            if (!/\s+defer(?:\s|=|>)/i.test(next)) {
              next = next.replace(/^<script\b/i, "<script defer");
            }
          }
          return next;
        });
      },
    },
    async closeBundle() {
      await fs.mkdir(path.dirname(manifestDest), { recursive: true });
      await fs.copyFile(manifestSrc, manifestDest);

      await esbuild({
        stdin: {
          contents: [
            'export { PremiereCepHostAdapter, PremierePanelRuntime } from "./src/index.ts";',
            'export { DEFAULT_PORTS, WindowsDpapiSecretStore, createPlatformSecretStore } from "@pulse/security";',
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
    target: "chrome99",
    outDir: cepOutDir,
    emptyOutDir: false,
    sourcemap: true,
    rollupOptions: {
      output: {
        format: "iife",
        inlineDynamicImports: true,
      },
    },
  },
  test: {
    root: pluginRoot,
    include: ["tests/**/*.test.ts"],
    environment: "node",
    globals: false,
    restoreMocks: true,
    clearMocks: true,
  },
});
