/* eslint-disable no-var */
var JSON_MAX_DEPTH = 64;

function isArrayValue(value: unknown): value is unknown[] {
  return Object.prototype.toString.call(value) === "[object Array]";
}

function padHex4(code: number): string {
  var hex = code.toString(16);
  if (hex.length === 1) {
    return "000" + hex;
  }
  if (hex.length === 2) {
    return "00" + hex;
  }
  if (hex.length === 3) {
    return "0" + hex;
  }
  return hex;
}

function quoteString(value: string): string {
  var out = '"';
  for (var i = 0; i < value.length; i += 1) {
    var ch = value.charAt(i);
    var code = value.charCodeAt(i);
    if (ch === '"') {
      out += '\\"';
    } else if (ch === "\\") {
      out += "\\\\";
    } else if (code === 8) {
      out += "\\b";
    } else if (code === 12) {
      out += "\\f";
    } else if (code === 10) {
      out += "\\n";
    } else if (code === 13) {
      out += "\\r";
    } else if (code === 9) {
      out += "\\t";
    } else if (code < 32 || code === 0x2028 || code === 0x2029) {
      out += "\\u" + padHex4(code);
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

function containsRef(seen: object[], target: object): boolean {
  for (var i = 0; i < seen.length; i += 1) {
    if (seen[i] === target) {
      return true;
    }
  }
  return false;
}

function stringifyValue(value: unknown, seen: object[], depth: number): string | undefined {
  if (depth > JSON_MAX_DEPTH) {
    throw new Error("JSON stringify max depth exceeded");
  }
  if (value === null) {
    return "null";
  }
  var valueType = typeof value;
  if (valueType === "boolean") {
    return value ? "true" : "false";
  }
  if (valueType === "number") {
    return isFinite(value as number) ? String(value) : "null";
  }
  if (valueType === "string") {
    return quoteString(value as string);
  }
  if (valueType === "undefined" || valueType === "function") {
    return undefined;
  }
  if (valueType === "object") {
    var obj = value as object;
    if (containsRef(seen, obj)) {
      throw new Error("Converting circular structure to JSON");
    }
    seen.push(obj);
    try {
      if (isArrayValue(obj)) {
        var parts: string[] = [];
        for (var i = 0; i < obj.length; i += 1) {
          var elem: unknown;
          try {
            elem = obj[i];
          } catch (readArrErr) {
            void readArrErr;
            elem = undefined;
          }
          var encoded = stringifyValue(elem, seen, depth + 1);
          parts.push(encoded === undefined ? "null" : encoded);
        }
        return "[" + parts.join(",") + "]";
      }
      var record = obj as Record<string, unknown>;
      var entries: string[] = [];
      for (var key in record) {
        if (Object.prototype.hasOwnProperty.call(record, key)) {
          var propVal: unknown;
          try {
            propVal = record[key];
          } catch (readPropErr) {
            void readPropErr;
            continue;
          }
          var encodedVal = stringifyValue(propVal, seen, depth + 1);
          if (encodedVal !== undefined) {
            entries.push(quoteString(key) + ":" + encodedVal);
          }
        }
      }
      return "{" + entries.join(",") + "}";
    } finally {
      seen.pop();
    }
  }
  return undefined;
}

export function stringifyJson(value: unknown): string {
  var result = stringifyValue(value, [], 0);
  return result === undefined ? "null" : result;
}

interface ParserState {
  text: string;
  pos: number;
}

function skipWhitespace(state: ParserState): void {
  while (state.pos < state.text.length) {
    var code = state.text.charCodeAt(state.pos);
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      state.pos += 1;
    } else {
      break;
    }
  }
}

function expectLiteral(state: ParserState, literal: string): void {
  var slice = state.text.slice(state.pos, state.pos + literal.length);
  if (slice !== literal) {
    throw new Error("Unexpected token at position " + String(state.pos));
  }
  state.pos += literal.length;
}

function isHexDigit(code: number): boolean {
  if (code >= 48 && code <= 57) {
    return true;
  }
  if (code >= 65 && code <= 70) {
    return true;
  }
  return code >= 97 && code <= 102;
}

function parseHex4(state: ParserState): number {
  if (state.pos + 4 > state.text.length) {
    throw new Error("Incomplete unicode escape at position " + String(state.pos));
  }
  var value = 0;
  for (var i = 0; i < 4; i += 1) {
    var code = state.text.charCodeAt(state.pos + i);
    if (!isHexDigit(code)) {
      throw new Error("Invalid unicode escape at position " + String(state.pos));
    }
    var digit = parseInt(state.text.charAt(state.pos + i), 16);
    value = value * 16 + digit;
  }
  state.pos += 4;
  return value;
}

function parseString(state: ParserState): string {
  if (state.text.charAt(state.pos) !== '"') {
    throw new Error("Expected string at position " + String(state.pos));
  }
  state.pos += 1;
  var out = "";
  while (state.pos < state.text.length) {
    var ch = state.text.charAt(state.pos);
    var code = state.text.charCodeAt(state.pos);
    state.pos += 1;
    if (ch === '"') {
      return out;
    }
    if (code < 32) {
      throw new Error("Unescaped control character in string at position " + String(state.pos));
    }
    if (ch === "\\") {
      if (state.pos >= state.text.length) {
        throw new Error("Unterminated escape sequence");
      }
      var esc = state.text.charAt(state.pos);
      state.pos += 1;
      if (esc === '"') {
        out += '"';
      } else if (esc === "\\") {
        out += "\\";
      } else if (esc === "/") {
        out += "/";
      } else if (esc === "b") {
        out += "\b";
      } else if (esc === "f") {
        out += "\f";
      } else if (esc === "n") {
        out += "\n";
      } else if (esc === "r") {
        out += "\r";
      } else if (esc === "t") {
        out += "\t";
      } else if (esc === "u") {
        var unit = parseHex4(state);
        out += String.fromCharCode(unit);
      } else {
        throw new Error("Invalid escape character at position " + String(state.pos));
      }
    } else {
      out += ch;
    }
  }
  throw new Error("Unterminated string literal");
}

function parseNumber(state: ParserState): number {
  var start = state.pos;
  if (state.text.charAt(state.pos) === "-") {
    state.pos += 1;
  }
  if (state.pos >= state.text.length) {
    throw new Error("Invalid number at position " + String(start));
  }
  var firstDigit = state.text.charAt(state.pos);
  if (firstDigit === "0") {
    state.pos += 1;
  } else if (firstDigit >= "1" && firstDigit <= "9") {
    while (state.pos < state.text.length) {
      var d = state.text.charAt(state.pos);
      if (d >= "0" && d <= "9") {
        state.pos += 1;
      } else {
        break;
      }
    }
  } else {
    throw new Error("Invalid number at position " + String(start));
  }

  if (state.pos < state.text.length && state.text.charAt(state.pos) === ".") {
    state.pos += 1;
    var fracDigits = 0;
    while (state.pos < state.text.length) {
      var fd = state.text.charAt(state.pos);
      if (fd >= "0" && fd <= "9") {
        state.pos += 1;
        fracDigits += 1;
      } else {
        break;
      }
    }
    if (fracDigits === 0) {
      throw new Error("Invalid fraction in number at position " + String(start));
    }
  }

  if (state.pos < state.text.length) {
    var exp = state.text.charAt(state.pos);
    if (exp === "e" || exp === "E") {
      state.pos += 1;
      if (state.pos < state.text.length) {
        var sign = state.text.charAt(state.pos);
        if (sign === "+" || sign === "-") {
          state.pos += 1;
        }
      }
      var expDigits = 0;
      while (state.pos < state.text.length) {
        var ed = state.text.charAt(state.pos);
        if (ed >= "0" && ed <= "9") {
          state.pos += 1;
          expDigits += 1;
        } else {
          break;
        }
      }
      if (expDigits === 0) {
        throw new Error("Invalid exponent in number at position " + String(start));
      }
    }
  }

  var num = Number(state.text.slice(start, state.pos));
  if (!isFinite(num)) {
    throw new Error("Number out of range at position " + String(start));
  }
  return num;
}

function parseArray(state: ParserState, depth: number): unknown[] {
  state.pos += 1;
  var arr: unknown[] = [];
  skipWhitespace(state);
  if (state.pos < state.text.length && state.text.charAt(state.pos) === "]") {
    state.pos += 1;
    return arr;
  }
  while (state.pos < state.text.length) {
    arr.push(parseValue(state, depth + 1));
    skipWhitespace(state);
    var ch = state.text.charAt(state.pos);
    if (ch === "]") {
      state.pos += 1;
      return arr;
    }
    if (ch !== ",") {
      throw new Error("Expected comma or closing bracket at position " + String(state.pos));
    }
    state.pos += 1;
  }
  throw new Error("Unterminated array");
}

function isForbiddenKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function parseObject(state: ParserState, depth: number): Record<string, unknown> {
  state.pos += 1;
  var obj: Record<string, unknown> = {};
  skipWhitespace(state);
  if (state.pos < state.text.length && state.text.charAt(state.pos) === "}") {
    state.pos += 1;
    return obj;
  }
  while (state.pos < state.text.length) {
    skipWhitespace(state);
    var key = parseString(state);
    if (isForbiddenKey(key)) {
      throw new Error("Forbidden JSON key: " + key);
    }
    skipWhitespace(state);
    if (state.text.charAt(state.pos) !== ":") {
      throw new Error("Expected colon at position " + String(state.pos));
    }
    state.pos += 1;
    var val = parseValue(state, depth + 1);
    obj[key] = val;
    skipWhitespace(state);
    var ch = state.text.charAt(state.pos);
    if (ch === "}") {
      state.pos += 1;
      return obj;
    }
    if (ch !== ",") {
      throw new Error("Expected comma or closing brace at position " + String(state.pos));
    }
    state.pos += 1;
  }
  throw new Error("Unterminated object");
}

function parseValue(state: ParserState, depth: number): unknown {
  if (depth > JSON_MAX_DEPTH) {
    throw new Error("JSON parse max depth exceeded");
  }
  skipWhitespace(state);
  if (state.pos >= state.text.length) {
    throw new Error("Unexpected end of JSON input");
  }
  var ch = state.text.charAt(state.pos);
  if (ch === "{") {
    return parseObject(state, depth);
  }
  if (ch === "[") {
    return parseArray(state, depth);
  }
  if (ch === '"') {
    return parseString(state);
  }
  if (ch === "t") {
    expectLiteral(state, "true");
    return true;
  }
  if (ch === "f") {
    expectLiteral(state, "false");
    return false;
  }
  if (ch === "n") {
    expectLiteral(state, "null");
    return null;
  }
  var isDigitChar = ch >= "0" && ch <= "9";
  if (ch === "-" || isDigitChar) {
    return parseNumber(state);
  }
  throw new Error("Unexpected character at position " + String(state.pos));
}

export function parseJson(text: string): unknown {
  if (typeof text !== "string") {
    throw new Error("JSON input must be a string");
  }
  var state: ParserState = { text: text, pos: 0 };
  var result = parseValue(state, 0);
  skipWhitespace(state);
  if (state.pos !== state.text.length) {
    throw new Error("Unexpected trailing content at position " + String(state.pos));
  }
  return result;
}
