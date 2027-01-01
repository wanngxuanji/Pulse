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
const assetsDir = path.join(cepOutDir, "assets");
const manifestSrc = path.join(pluginRoot, "CSXS", "manifest.xml");
const manifestDest = path.join(cepOutDir, "CSXS", "manifest.xml");
const runtimeBundleDest = path.join(cepOutDir, "panel-runtime.cjs");
const panelUiRoot = path.resolve(pluginRoot, "..", "..", "..", "packages", "panel-ui");

const KEEPALIVE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Pulse Keep-Alive — Premiere Pro</title>
  </head>
  <body style="margin: 0; background-color: #0f0f10">
    <script defer src="./assets/keepalive.js"></script>
  </body>
</html>
`;

const APPROVAL_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Pulse Approval — Premiere Pro</title>
    <link rel="stylesheet" href="./assets/tokens.css" />
  </head>
  <body style="margin: 0; background-color: #0f0f10; color: #ededed">
    <div id="root"></div>
    <script defer src="./assets/approval.js"></script>
  </body>
</html>
`;

async function resolveTokensCssPath(): Promise<string> {
  const distPath = path.join(panelUiRoot, "dist", "styles", "tokens.css");
  try {
    await fs.access(distPath);
    return distPath;
  } catch {
    return path.join(panelUiRoot, "src", "styles", "tokens.css");
  }
}

function cepAssetsPlugin(): Plugin {
  return {
    name: "pulse-premiere-cep-assets",
    apply: "build",
    async buildStart() {
      await fs.rm(assetsDir, { recursive: true, force: true });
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
      await fs.mkdir(assetsDir, { recursive: true });
      await fs.copyFile(manifestSrc, manifestDest);

      const tokensCssSrc = await resolveTokensCssPath();
      await fs.copyFile(tokensCssSrc, path.join(assetsDir, "tokens.css"));

      await esbuild({
        stdin: {
          contents: [
            'export { PremiereCepHostAdapter, PremierePanelRuntime } from "./src/index.ts";',
            'export { CEP_EXTENSION_IDS, KeepAliveIpcHost, createAdobeCepEventBus } from "@pulse/panel-ui";',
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

      await esbuild({
        entryPoints: [path.join(srcDir, "keepalive.ts")],
        bundle: true,
        platform: "browser",
        format: "iife",
        target: "chrome99",
        sourcemap: true,
        outfile: path.join(assetsDir, "keepalive.js"),
        logLevel: "warning",
      });
      await fs.writeFile(path.join(cepOutDir, "keepalive.html"), KEEPALIVE_HTML, "utf8");

      await esbuild({
        entryPoints: [path.join(srcDir, "approval.tsx")],
        bundle: true,
        platform: "browser",
        format: "iife",
        target: "chrome99",
        jsx: "automatic",
        sourcemap: true,
        define: {
          "process.env.NODE_ENV": '"production"',
        },
        outfile: path.join(assetsDir, "approval.js"),
        logLevel: "warning",
      });
      await fs.writeFile(path.join(cepOutDir, "approval.html"), APPROVAL_HTML, "utf8");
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
