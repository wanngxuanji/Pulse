import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const hostDir = path.dirname(__filename);
const pluginRoot = path.resolve(hostDir, "..");
const entryPoint = path.join(hostDir, "src", "entry.ts");
const outFile = path.join(pluginRoot, "dist", "cep", "host", "pulse-premiere-host.jsx");

function stripCommentsAndStrings(source) {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += '""';
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

function assertStrictEs3(source) {
  const stripped = stripCommentsAndStrings(source);
  const forbidden = [
    {
      name: "ES6 keyword (const/let/class/import/export/async/await)",
      re: /\b(const|let|class|import|export|async|await)\b/,
    },
    { name: "arrow function (=>)", re: /=>/ },
    { name: "template literal (`)", re: /`/ },
    { name: "ES6 Symbol", re: /\bSymbol\b/ },
    { name: "ES6 Promise", re: /\bPromise\b/ },
    { name: "Object.defineProperty", re: /\bObject\.defineProperty\b/ },
    { name: "native JSON.stringify/JSON.parse", re: /\bJSON\.(stringify|parse)\b/ },
    { name: "ES5 Array.isArray", re: /\bArray\.isArray\b/ },
    { name: "ES5 Object.keys", re: /\bObject\.keys\b/ },
    { name: "ES5 Date.now", re: /\bDate\.now\b/ },
    {
      name: "ES5 prototype method (forEach/map/filter/reduce/some/every/trim/bind/toISOString)",
      re: /\.(forEach|map|filter|reduce|some|every|trim|bind|toISOString)\s*\(/,
    },
  ];

  for (const check of forbidden) {
    if (check.re.test(stripped)) {
      throw new Error(
        `Strict ES3 audit failed for pulse-premiere-host.jsx: detected ${check.name}`,
      );
    }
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
      js: "var __pulsePremiereDispatchImpl;",
    },
  });

  const output = result.outputFiles[0];
  if (!output) {
    throw new Error("esbuild produced no output for pulse-premiere-host.jsx");
  }

  const hostHash = createHash("sha256").update(output.text, "utf8").digest("hex");
  const footerJs = [
    `var __PULSE_PREMIERE_HOST_HASH = "${hostHash}";`,
    "function __pulsePremiereDispatch(jsonPayload) {",
    "  return __pulsePremiereDispatchImpl(jsonPayload);",
    "}",
    'if (typeof $ !== "undefined" && $.global) {',
    "  $.global.__PULSE_PREMIERE_HOST_HASH = __PULSE_PREMIERE_HOST_HASH;",
    "  $.global.__pulsePremiereDispatch = __pulsePremiereDispatch;",
    "}",
    "",
  ].join("\n");

  const finalJsx = `${output.text}\n${footerJs}`;
  assertStrictEs3(finalJsx);

  await fs.mkdir(path.dirname(outFile), { recursive: true });
  await fs.writeFile(outFile, finalJsx, "utf8");
}

await main();
