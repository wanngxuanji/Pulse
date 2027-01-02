#!/usr/bin/env node
/**
 * Pure-Node zero-dependency CEP signature & SHA-256 manifest CI verification gate.
 *
 * Thin CLI wrapper over `@pulse/cli`'s single-source-of-truth verifier
 * (`tools/installer/dist/cep-signature.js`).
 *
 * Usage:
 *   node scripts/verify-cep-signature.mjs <cep-dir-or-zxp> [--json]
 *
 * Exit codes:
 *   0 - signature & SHA-256 manifest verified (result.valid === true)
 *   1 - invalid / unsigned / tampered bundle (result.valid === false)
 *   2 - invalid CLI arguments, unreadable target path, or unbuilt @pulse/cli dist
 */

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const DIST_VERIFIER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../tools/installer/dist/cep-signature.js",
);

const USAGE_TEXT = [
  "Usage: node scripts/verify-cep-signature.mjs <cep-dir-or-zxp> [--json]",
  "",
  "Options:",
  "  --json       Emit machine-readable JSON result",
  "  -h, --help   Show this help message",
].join("\n");

class CliUsageError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = "CliUsageError";
  }
}

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let targetPath = "";
  let json = false;
  let help = false;

  for (const arg of argv) {
    if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option: ${arg}`);
    } else if (targetPath.length === 0) {
      targetPath = arg;
    } else {
      throw new CliUsageError(`Unexpected extra argument: ${arg}`);
    }
  }

  if (!help && targetPath.trim().length === 0) {
    throw new CliUsageError("Missing required <cep-dir-or-zxp> path argument");
  }

  return { targetPath, json, help };
}

/**
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2)) {
  const wantsJson = argv.includes("--json");

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      process.stderr.write(`Error: ${message}\n${USAGE_TEXT}\n`);
    }
    return 2;
  }

  if (parsed.help) {
    process.stdout.write(`${USAGE_TEXT}\n`);
    return 0;
  }

  let verifyCepSignature;
  try {
    const mod = await import(pathToFileURL(DIST_VERIFIER_PATH).href);
    verifyCepSignature = mod.verifyCepSignature;
    if (typeof verifyCepSignature !== "function") {
      throw new Error("verifyCepSignature export not found");
    }
  } catch {
    const hint = `Unable to load compiled verifier at ${DIST_VERIFIER_PATH}. Run 'pnpm --filter @pulse/cli build' (or 'pnpm build') first.`;
    if (parsed.json) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: hint })}\n`);
    } else {
      process.stderr.write(`Error: ${hint}\n`);
    }
    return 2;
  }

  const resolvedTarget = path.resolve(parsed.targetPath);
  try {
    const info = await fs.stat(resolvedTarget);
    if (!info.isDirectory() && !info.isFile()) {
      throw new Error(`Target path '${resolvedTarget}' is neither a directory nor a regular file`);
    }
  } catch (err) {
    const message = `Unreadable target path '${resolvedTarget}': ${err instanceof Error ? err.message : String(err)}`;
    if (parsed.json) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      process.stderr.write(`Error: ${message}\n`);
    }
    return 2;
  }

  try {
    const result = await verifyCepSignature(resolvedTarget);

    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.valid) {
      process.stdout.write(
        `VALID CEP signature: ${result.targetPath} (version=${result.bundleVersion ?? "unknown"}, files=${result.verifiedFileCount}, subject=${result.certificateSubject ?? "unknown"})\n`,
      );
    } else {
      process.stderr.write(
        `INVALID CEP signature: ${result.targetPath}\n${result.errors.map((e) => `  - ${e}`).join("\n")}\n`,
      );
    }

    return result.valid ? 0 : 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (parsed.json) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      process.stderr.write(`Error: ${message}\n`);
    }
    return 2;
  }
}

function isDirectExecution() {
  if (typeof process.argv[1] !== "string" || process.argv[1].length === 0) {
    return false;
  }
  const entryPath = path.resolve(process.argv[1]);
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  if (process.platform === "win32") {
    return entryPath.toLowerCase() === selfPath.toLowerCase();
  }
  return entryPath === selfPath;
}

if (isDirectExecution()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 2;
    });
}
