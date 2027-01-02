#!/usr/bin/env node

import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

function unescapeXml(value) {
  return value.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(lt|gt|amp|quot|apos));/g,
    (match, hex, dec, named) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      switch (named) {
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "amp":
          return "&";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default:
          return match;
      }
    },
  );
}

function isWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isNameStartChar(ch) {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_" || ch === ":";
}

function isNameChar(ch) {
  return isNameStartChar(ch) || (ch >= "0" && ch <= "9") || ch === "-" || ch === ".";
}

function parseXmlTree(rawXml) {
  const source = rawXml.startsWith("\uFEFF") ? rawXml.slice(1) : rawXml;
  const len = source.length;
  let pos = 0;

  const stack = [];

  const roots = [];

  function skipWs() {
    while (pos < len && isWhitespace(source[pos])) {
      pos += 1;
    }
  }

  function readName() {
    if (pos >= len || !isNameStartChar(source[pos])) {
      return "";
    }
    const start = pos;
    pos += 1;
    while (pos < len && isNameChar(source[pos])) {
      pos += 1;
    }
    return source.slice(start, pos);
  }

  while (pos < len) {
    const nextLt = source.indexOf("<", pos);
    if (nextLt === -1) {
      const tail = source.slice(pos);
      if (stack.length > 0) {
        stack[stack.length - 1].text += unescapeXml(tail);
      } else if (tail.trim().length > 0) {
        throw new Error("Malformed XML: unexpected text outside root element");
      }
      break;
    }

    if (nextLt > pos) {
      const chunk = source.slice(pos, nextLt);
      if (stack.length > 0) {
        stack[stack.length - 1].text += unescapeXml(chunk);
      } else if (chunk.trim().length > 0) {
        throw new Error("Malformed XML: unexpected text outside root element");
      }
      pos = nextLt;
    }

    if (source.startsWith("<!--", pos)) {
      const end = source.indexOf("-->", pos + 4);
      if (end === -1) {
        throw new Error("Malformed XML: unterminated comment");
      }
      pos = end + 3;
      continue;
    }

    if (source.startsWith("<![CDATA[", pos)) {
      const end = source.indexOf("]]>", pos + 9);
      if (end === -1) {
        throw new Error("Malformed XML: unterminated CDATA section");
      }
      if (stack.length === 0) {
        throw new Error("Malformed XML: CDATA section outside root element");
      }
      stack[stack.length - 1].text += source.slice(pos + 9, end);
      pos = end + 3;
      continue;
    }

    if (source.startsWith("<?", pos)) {
      const end = source.indexOf("?>", pos + 2);
      if (end === -1) {
        throw new Error("Malformed XML: unterminated processing instruction");
      }
      pos = end + 2;
      continue;
    }

    if (source.startsWith("<!DOCTYPE", pos)) {
      let depth = 0;
      let closedDoctype = false;
      pos += 9;
      while (pos < len) {
        const ch = source[pos];
        if (ch === "[") {
          depth += 1;
        } else if (ch === "]") {
          depth = Math.max(0, depth - 1);
        } else if (ch === ">" && depth === 0) {
          pos += 1;
          closedDoctype = true;
          break;
        }
        pos += 1;
      }
      if (!closedDoctype) {
        throw new Error("Malformed XML: unterminated DOCTYPE declaration");
      }
      continue;
    }

    if (source.startsWith("</", pos)) {
      pos += 2;
      const closeTag = readName();
      if (!closeTag) {
        throw new Error("Malformed XML: invalid closing tag name");
      }
      skipWs();
      if (pos >= len || source[pos] !== ">") {
        throw new Error(`Malformed XML: expected '>' to close </${closeTag}>`);
      }
      pos += 1;
      if (stack.length === 0) {
        throw new Error(`Malformed XML: unexpected closing tag </${closeTag}>`);
      }
      const top = stack.pop();
      if (top.tag !== closeTag) {
        throw new Error(
          `Malformed XML: mismatched closing tag </${closeTag}>, expected </${top.tag}>`,
        );
      }
      continue;
    }

    pos += 1;
    const tag = readName();
    if (!tag) {
      throw new Error("Malformed XML: invalid opening tag name");
    }

    const attrs = {};
    let selfClosing = false;
    let closedTag = false;

    while (pos < len) {
      skipWs();
      if (source.startsWith("/>", pos)) {
        selfClosing = true;
        closedTag = true;
        pos += 2;
        break;
      }
      if (source[pos] === ">") {
        closedTag = true;
        pos += 1;
        break;
      }

      const attrName = readName();
      if (!attrName) {
        throw new Error(`Malformed XML: invalid attribute in <${tag}>`);
      }
      skipWs();
      if (pos >= len || source[pos] !== "=") {
        throw new Error(`Malformed XML: expected '=' after attribute "${attrName}" in <${tag}>`);
      }
      pos += 1;
      skipWs();
      const quote = source[pos];
      if (quote !== '"' && quote !== "'") {
        throw new Error(
          `Malformed XML: expected quoted value for attribute "${attrName}" in <${tag}>`,
        );
      }
      pos += 1;
      const valEnd = source.indexOf(quote, pos);
      if (valEnd === -1) {
        throw new Error(
          `Malformed XML: unterminated value for attribute "${attrName}" in <${tag}>`,
        );
      }
      attrs[attrName] = unescapeXml(source.slice(pos, valEnd));
      pos = valEnd + 1;
    }

    if (!closedTag) {
      throw new Error(`Malformed XML: unclosed start tag <${tag}>`);
    }

    const node = { tag, attrs, children: [], text: "" };
    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      roots.push(node);
    }
    if (!selfClosing) {
      stack.push(node);
    }
  }

  if (stack.length > 0) {
    throw new Error(`Malformed XML: unclosed tag <${stack[stack.length - 1].tag}>`);
  }
  if (roots.length === 0) {
    throw new Error("Malformed JUnit XML: no root element found");
  }

  return roots;
}

export function parseJunitXml(xmlText) {
  if (typeof xmlText !== "string" || xmlText.trim().length === 0) {
    throw new Error("JUnit XML input is empty");
  }

  const roots = parseXmlTree(xmlText);

  let testsuiteCount = 0;

  const testcaseNodes = [];

  function visit(node) {
    if (node.tag === "testsuite") {
      testsuiteCount += 1;
    } else if (node.tag === "testcase") {
      testcaseNodes.push(node);
    }
    for (const child of node.children) {
      visit(child);
    }
  }

  for (const root of roots) {
    visit(root);
  }

  if (testsuiteCount === 0 && testcaseNodes.length === 0) {
    throw new Error(
      "Malformed or non-JUnit XML: expected at least one <testsuite> or <testcase> element",
    );
  }

  let passed = 0;
  let failed = 0;
  let errored = 0;
  let skipped = 0;

  const cases = [];

  for (const tc of testcaseNodes) {
    const classname = tc.attrs.classname ?? "";
    const name = tc.attrs.name ?? "";
    const id = classname ? `${classname}::${name}` : name;

    const errorChild = tc.children.find((child) => child.tag === "error");
    const failureChild = tc.children.find((child) => child.tag === "failure");
    const skippedChild = tc.children.find((child) => child.tag === "skipped");

    let status = "passed";
    let detailChild = null;

    if (errorChild) {
      status = "error";
      detailChild = errorChild;
      errored += 1;
    } else if (failureChild) {
      status = "failure";
      detailChild = failureChild;
      failed += 1;
    } else if (skippedChild) {
      status = "skipped";
      detailChild = skippedChild;
      skipped += 1;
    } else {
      passed += 1;
    }

    const entry = { id, classname, name, status };
    if (detailChild) {
      const attrMsg =
        typeof detailChild.attrs.message === "string" ? detailChild.attrs.message.trim() : "";
      const bodyMsg = detailChild.text.trim();
      const message = attrMsg || bodyMsg;
      if (message.length > 0) {
        entry.message = message;
      }
    }
    cases.push(entry);
  }

  return {
    total: cases.length,
    passed,
    failed,
    errored,
    skipped,
    cases,
  };
}

export function evaluateRed(summary) {
  if (!summary || typeof summary !== "object") {
    return { ok: false, mode: "red", reason: "Invalid JUnit summary" };
  }
  if (summary.total === 0) {
    return {
      ok: false,
      mode: "red",
      reason: "RED check failed: zero test cases executed",
      summary,
    };
  }
  if (summary.errored > 0) {
    return {
      ok: false,
      mode: "red",
      reason: `RED check failed: ${summary.errored} test case(s) errored (runtime/syntax/import crashes are not valid RED assertion failures)`,
      summary,
    };
  }
  if (summary.failed === 0) {
    return {
      ok: false,
      mode: "red",
      reason: "RED check failed: expected at least one assertion failure, but 0 failed",
      summary,
    };
  }
  return {
    ok: true,
    mode: "red",
    reason: `RED check passed: ${summary.failed} assertion failure(s), 0 errors out of ${summary.total} test(s)`,
    summary,
  };
}

export function evaluateGreen(summary, opts = {}) {
  const allowSkipped = opts?.allowSkipped === true;
  if (!summary || typeof summary !== "object") {
    return { ok: false, mode: "green", reason: "Invalid JUnit summary" };
  }
  if (summary.total === 0) {
    return {
      ok: false,
      mode: "green",
      reason: "GREEN check failed: zero test cases executed",
      summary,
    };
  }
  if (summary.errored > 0) {
    return {
      ok: false,
      mode: "green",
      reason: `GREEN check failed: ${summary.errored} test case(s) errored`,
      summary,
    };
  }
  if (summary.failed > 0) {
    return {
      ok: false,
      mode: "green",
      reason: `GREEN check failed: ${summary.failed} test case(s) failed`,
      summary,
    };
  }
  if (!allowSkipped && summary.skipped > 0) {
    return {
      ok: false,
      mode: "green",
      reason: `GREEN check failed: ${summary.skipped} test case(s) skipped (pass --allow-skipped to permit)`,
      summary,
    };
  }
  return {
    ok: true,
    mode: "green",
    reason: `GREEN check passed: ${summary.passed} passed, ${summary.skipped} skipped out of ${summary.total} test(s)`,
    summary,
  };
}

export function evaluateRedGreenPair(redSummary, greenSummary, opts = {}) {
  const red = evaluateRed(redSummary);
  const green = evaluateGreen(greenSummary, opts);

  if (!red.ok) {
    return {
      ok: false,
      mode: "pair",
      reason: red.reason,
      red,
      green,
      missingFromGreen: [],
    };
  }

  if (!green.ok) {
    return {
      ok: false,
      mode: "pair",
      reason: green.reason,
      red,
      green,
      missingFromGreen: [],
    };
  }

  const greenPassedIds = new Set(
    greenSummary.cases.filter((tc) => tc.status === "passed").map((tc) => tc.id),
  );
  const redFailingCases = redSummary.cases.filter((tc) => tc.status === "failure");
  const missingFromGreen = redFailingCases
    .filter((tc) => !greenPassedIds.has(tc.id))
    .map((tc) => tc.id);

  if (missingFromGreen.length > 0) {
    return {
      ok: false,
      mode: "pair",
      reason: `PAIR check failed: ${missingFromGreen.length} RED failing test(s) did not pass in GREEN: ${missingFromGreen.join(", ")}`,
      red,
      green,
      missingFromGreen,
    };
  }

  return {
    ok: true,
    mode: "pair",
    reason: `PAIR check passed: all ${redFailingCases.length} RED failing test(s) passed in GREEN`,
    red,
    green,
    missingFromGreen: [],
  };
}

function parseCliArgs(argv) {
  let mode = "";
  let redPath = "";
  let greenPath = "";
  let allowSkipped = false;
  let json = false;

  const positionals = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode") {
      if (i + 1 >= argv.length) {
        throw new Error("Missing value for --mode");
      }
      mode = argv[++i];
    } else if (arg.startsWith("--mode=")) {
      mode = arg.slice("--mode=".length);
    } else if (arg === "--red") {
      if (i + 1 >= argv.length) {
        throw new Error("Missing value for --red");
      }
      redPath = argv[++i];
    } else if (arg.startsWith("--red=")) {
      redPath = arg.slice("--red=".length);
    } else if (arg === "--green") {
      if (i + 1 >= argv.length) {
        throw new Error("Missing value for --green");
      }
      greenPath = argv[++i];
    } else if (arg.startsWith("--green=")) {
      greenPath = arg.slice("--green=".length);
    } else if (arg === "--allow-skipped") {
      allowSkipped = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  if (mode !== "red" && mode !== "green" && mode !== "pair") {
    throw new Error(`--mode must be one of "red", "green", or "pair" (got "${mode}")`);
  }

  if (mode === "red" || mode === "green") {
    if (positionals.length !== 1) {
      throw new Error(`Mode "${mode}" requires exactly one <junit.xml> file path`);
    }
    return { mode, filePath: positionals[0], redPath: "", greenPath: "", allowSkipped, json };
  }

  if (!redPath || !greenPath || positionals.length > 0) {
    throw new Error('Mode "pair" requires --red <red.xml> and --green <green.xml>');
  }
  return { mode, filePath: "", redPath, greenPath, allowSkipped, json };
}

export function main(argv = process.argv.slice(2)) {
  let json = false;
  try {
    const parsed = parseCliArgs(argv);
    json = parsed.json;

    let result;
    if (parsed.mode === "red") {
      const xml = readFileSync(parsed.filePath, "utf8");
      result = evaluateRed(parseJunitXml(xml));
    } else if (parsed.mode === "green") {
      const xml = readFileSync(parsed.filePath, "utf8");
      result = evaluateGreen(parseJunitXml(xml), { allowSkipped: parsed.allowSkipped });
    } else {
      const redXml = readFileSync(parsed.redPath, "utf8");
      const greenXml = readFileSync(parsed.greenPath, "utf8");
      result = evaluateRedGreenPair(parseJunitXml(redXml), parseJunitXml(greenXml), {
        allowSkipped: parsed.allowSkipped,
      });
    }

    if (json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.ok) {
      process.stdout.write(`${result.reason}\n`);
    } else {
      process.stderr.write(`${result.reason}\n`);
    }

    return result.ok ? 0 : 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (json) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      process.stderr.write(`Error: ${message}\n`);
    }
    return 2;
  }
}

function isMainModule() {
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

if (isMainModule()) {
  process.exitCode = main(process.argv.slice(2));
}
