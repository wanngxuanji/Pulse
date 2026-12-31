import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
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

const TRANSIENT_FS_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_MAX_ATTEMPTS = 8;

async function writeFileAtomicIfChanged(targetPath, content) {
  try {
    const existing = await fs.readFile(targetPath, "utf8");
    if (existing === content) {
      return;
    }
  } catch (err) {
    if (!err || typeof err !== "object" || err.code !== "ENOENT") {
      throw err;
    }
  }

  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpFile = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  await fs.writeFile(tmpFile, content, "utf8");

  try {
    for (let attempt = 1; attempt <= RENAME_MAX_ATTEMPTS; attempt += 1) {
      try {
        await fs.rename(tmpFile, targetPath);
        return;
      } catch (err) {
        const code = err && typeof err === "object" ? err.code : undefined;
        if (attempt < RENAME_MAX_ATTEMPTS && TRANSIENT_FS_CODES.has(code)) {
          await delay(attempt * 25);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    await fs.unlink(tmpFile).catch(() => undefined);
    throw err;
  }
}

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

  await writeFileAtomicIfChanged(outFile, output.text);
}

await main();
