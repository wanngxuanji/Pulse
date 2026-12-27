import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const hostDir = path.dirname(__filename);
const pluginRoot = path.resolve(hostDir, "..");
const entryPoint = path.join(hostDir, "src", "entry.ts");
const outFile = path.join(pluginRoot, "dist", "cep", "host", "pulse-ae-host.jsx");

const footerJs = [
  "function __pulseAeDispatch(jsonPayload) {",
  "  return __pulseAeDispatchImpl(jsonPayload);",
  "}",
  'if (typeof $ !== "undefined" && $.global) {',
  "  $.global.__pulseAeDispatch = __pulseAeDispatch;",
  "}",
].join("\n");

async function main() {
  const result = await build({
    entryPoints: [entryPoint],
    bundle: true,
    format: "iife",
    target: "es5",
    platform: "neutral",
    charset: "ascii",
    write: false,
    minify: false,
    banner: {
      js: "var __pulseAeDispatchImpl;",
    },
    footer: {
      js: footerJs,
    },
  });

  const output = result.outputFiles[0];
  if (!output) {
    throw new Error("esbuild produced no output for pulse-ae-host.jsx");
  }

  await fs.mkdir(path.dirname(outFile), { recursive: true });
  await fs.writeFile(outFile, output.text, "utf8");
}

await main();
