import { createHash } from "node:crypto";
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

const REGEX_START_PREV_RE = /[=(,:![&|?;{}\n]/;

function assertNoUnescapedSlashInRegexCharClass(stripped, bundleName) {
  for (let i = 0; i < stripped.length; i += 1) {
    if (stripped[i] !== "/") {
      continue;
    }
    let prevIdx = i - 1;
    while (prevIdx >= 0 && (stripped[prevIdx] === " " || stripped[prevIdx] === "\t")) {
      prevIdx -= 1;
    }
    if (prevIdx >= 0 && !REGEX_START_PREV_RE.test(stripped[prevIdx])) {
      continue;
    }
    let inClass = false;
    let j = i + 1;
    while (j < stripped.length && stripped[j] !== "\n" && stripped[j] !== "\r") {
      const ch = stripped[j];
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === "[" && !inClass) {
        inClass = true;
        j += 1;
        continue;
      }
      if (ch === "]" && inClass) {
        inClass = false;
        j += 1;
        continue;
      }
      if (ch === "/") {
        if (inClass) {
          throw new Error(
            `Strict ES3 audit failed for ${bundleName}: unescaped '/' inside regex character class breaks Adobe ExtendScript lexer`,
          );
        }
        i = j;
        break;
      }
      j += 1;
    }
  }
}

function assertNoUnparenthesizedMixedLogical(stripped, bundleName) {
  const stack = [{ sawOr: false, sawAnd: false }];
  let line = 1;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    const next = stripped[i + 1];
    if (ch === "\n") {
      line += 1;
      continue;
    }
    if (ch === "(") {
      stack.push({ sawOr: false, sawAnd: false });
      continue;
    }
    if (ch === ")") {
      if (stack.length > 1) {
        stack.pop();
      }
      continue;
    }
    if (ch === ";" || ch === "{" || ch === "}" || ch === "," || ch === "?" || ch === ":") {
      const top = stack[stack.length - 1];
      top.sawOr = false;
      top.sawAnd = false;
      continue;
    }
    if (ch === "|" && next === "|") {
      const top = stack[stack.length - 1];
      top.sawOr = true;
      if (top.sawAnd) {
        throw new Error(
          `Strict ES3 audit failed for ${bundleName}: unparenthesized mix of '||' and '&&' near line ${line} (Adobe ExtendScript evaluates them left-to-right)`,
        );
      }
      i += 1;
      continue;
    }
    if (ch === "&" && next === "&") {
      const top = stack[stack.length - 1];
      top.sawAnd = true;
      if (top.sawOr) {
        throw new Error(
          `Strict ES3 audit failed for ${bundleName}: unparenthesized mix of '||' and '&&' near line ${line} (Adobe ExtendScript evaluates them left-to-right)`,
        );
      }
      i += 1;
    }
  }
}

function assertStrictEs3(source) {
  const stripped = stripCommentsAndStrings(source);
  assertNoUnescapedSlashInRegexCharClass(stripped, "pulse-premiere-host.jsx");
  assertNoUnparenthesizedMixedLogical(stripped, "pulse-premiere-host.jsx");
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

  await writeFileAtomicIfChanged(outFile, finalJsx);
}

await main();
