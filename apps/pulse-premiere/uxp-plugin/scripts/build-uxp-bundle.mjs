import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(scriptDir, "..");
const entryPoint = path.join(pkgRoot, "src", "panel-entry.ts");
const srcBundleDir = path.join(pkgRoot, "uxp-bundle");
const outBundleDir = path.join(pkgRoot, "dist", "uxp-bundle");
const outJsPath = path.join(outBundleDir, "panel.js");

await fs.mkdir(outBundleDir, { recursive: true });

await build({
  entryPoints: [entryPoint],
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2022",
  external: ["premierepro", "uxp"],
  outfile: outJsPath,
  sourcemap: false,
  minify: false,
});

for (const asset of ["manifest.json", "index.html", "panel.css"]) {
  await fs.copyFile(path.join(srcBundleDir, asset), path.join(outBundleDir, asset));
}

const bundledCode = await fs.readFile(outJsPath, "utf8");
const forbiddenNodeImportRe = /(?:require\s*\(\s*["']node:|from\s+["']node:)/;
if (forbiddenNodeImportRe.test(bundledCode)) {
  throw new Error(
    `UXP bundle hygiene violation: ${outJsPath} contains a forbidden node:* runtime import`,
  );
}
