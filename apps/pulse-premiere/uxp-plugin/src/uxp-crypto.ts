import { PulseError, UXP_BRIDGE_PROTOCOL_VERSION, UxpBridgeNonceSchema } from "@pulse/protocol";

export type UxpBridgeMacDomain = "pulse-uxp-bridge-v1" | "pulse-uxp-panel-v1";

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const SECRET_BYTES_LENGTH = 32;
const MAC_BYTES_LENGTH = 32;
const NONCE_BYTES_LENGTH = 24;

const BASE64URL_DECODE_TABLE = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
  BASE64URL_DECODE_TABLE[BASE64URL_ALPHABET.charCodeAt(i)] = i;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

let fallbackEntropyCounter = 0;

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function utf8Encode(input: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(input);
  }
  const out: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (code <= 0x7f) {
      out.push(code);
    } else if (code <= 0x7ff) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code <= 0xffff) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

function sha256(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;

  const highBits = Math.floor(bitLen / 0x100000000) >>> 0;
  const lowBits = bitLen >>> 0;
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);

  w.fill(0);
  padded.fill(0);
  return out;
}

function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
  const blockKey = new Uint8Array(64);
  if (key.length > 64) {
    const hashed = sha256(key);
    blockKey.set(hashed);
    hashed.fill(0);
  } else {
    blockKey.set(key);
  }

  const innerInput = new Uint8Array(64 + message.length);
  const outerInput = new Uint8Array(64 + 32);

  try {
    for (let i = 0; i < 64; i += 1) {
      const k = blockKey[i]!;
      innerInput[i] = k ^ 0x36;
      outerInput[i] = k ^ 0x5c;
    }
    innerInput.set(message, 64);

    const innerHash = sha256(innerInput);
    try {
      outerInput.set(innerHash, 64);
      return sha256(outerInput);
    } finally {
      innerHash.fill(0);
    }
  } finally {
    blockKey.fill(0);
    innerInput.fill(0);
    outerInput.fill(0);
  }
}

/** Encodes raw bytes to unpadded RFC 4648 base64url (zero Node.js dependencies). */
export function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;

    out += BASE64URL_ALPHABET[(triplet >> 18) & 0x3f]!;
    out += BASE64URL_ALPHABET[(triplet >> 12) & 0x3f]!;
    if (has1) {
      out += BASE64URL_ALPHABET[(triplet >> 6) & 0x3f]!;
    }
    if (has2) {
      out += BASE64URL_ALPHABET[triplet & 0x3f]!;
    }
  }
  return out;
}

/**
 * Decodes canonical unpadded base64url into raw bytes.
 * Returns `null` on invalid characters, invalid length, or non-canonical trailing bits.
 */
export function decodeBase64Url(value: string): Uint8Array | null {
  if (typeof value !== "string") {
    return null;
  }
  if (value.length === 0) {
    return new Uint8Array(0);
  }
  if (!BASE64URL_RE.test(value)) {
    return null;
  }
  const rem = value.length % 4;
  if (rem === 1) {
    return null;
  }

  const fullQuads = Math.floor(value.length / 4);
  const extraBytes = rem === 0 ? 0 : rem === 2 ? 1 : 2;
  const out = new Uint8Array(fullQuads * 3 + extraBytes);

  let outOffset = 0;
  let i = 0;
  for (; i + 3 < value.length; i += 4) {
    const c0 = BASE64URL_DECODE_TABLE[value.charCodeAt(i)]!;
    const c1 = BASE64URL_DECODE_TABLE[value.charCodeAt(i + 1)]!;
    const c2 = BASE64URL_DECODE_TABLE[value.charCodeAt(i + 2)]!;
    const c3 = BASE64URL_DECODE_TABLE[value.charCodeAt(i + 3)]!;
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      return null;
    }
    const triplet = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[outOffset++] = (triplet >> 16) & 0xff;
    out[outOffset++] = (triplet >> 8) & 0xff;
    out[outOffset++] = triplet & 0xff;
  }

  if (rem === 2) {
    const c0 = BASE64URL_DECODE_TABLE[value.charCodeAt(i)]!;
    const c1 = BASE64URL_DECODE_TABLE[value.charCodeAt(i + 1)]!;
    if (c0 < 0 || c1 < 0) {
      return null;
    }
    out[outOffset++] = ((c0 << 2) | (c1 >> 4)) & 0xff;
  } else if (rem === 3) {
    const c0 = BASE64URL_DECODE_TABLE[value.charCodeAt(i)]!;
    const c1 = BASE64URL_DECODE_TABLE[value.charCodeAt(i + 1)]!;
    const c2 = BASE64URL_DECODE_TABLE[value.charCodeAt(i + 2)]!;
    if (c0 < 0 || c1 < 0 || c2 < 0) {
      return null;
    }
    const triplet = (c0 << 12) | (c1 << 6) | c2;
    out[outOffset++] = (triplet >> 10) & 0xff;
    out[outOffset++] = (triplet >> 2) & 0xff;
  }

  // Reject non-canonical encodings (non-zero unused low bits in final sextet)
  if (encodeBase64Url(out) !== value) {
    return null;
  }
  return out;
}

/**
 * Generates a 24-byte random base64url nonce using `globalThis.crypto.getRandomValues`
 * with a SHA-256 fallback (zero `node:crypto` imports; UXP V8 sandbox safe).
 */
export function generateUxpNonce(): string {
  const bytes = new Uint8Array(NONCE_BYTES_LENGTH);
  const webCrypto = (
    globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }
  ).crypto;
  if (webCrypto && typeof webCrypto.getRandomValues === "function") {
    webCrypto.getRandomValues(bytes);
    return encodeBase64Url(bytes);
  }

  fallbackEntropyCounter += 1;
  const seed = utf8Encode(
    `${Date.now()}:${fallbackEntropyCounter}:${Math.random()}:${Math.random()}:${Math.random()}`,
  );
  const digest = sha256(seed);
  bytes.set(digest.subarray(0, NONCE_BYTES_LENGTH));
  digest.fill(0);
  return encodeBase64Url(bytes);
}

/**
 * Computes the 43-char canonical base64url HMAC-SHA256 tag for the UXP bridge handshake.
 * Pure-JS implementation with zero `node:*` imports.
 */
export function computeUxpBridgeMac(
  secretBase64Url: string,
  domain: UxpBridgeMacDomain,
  panelNonce: string,
  bridgeNonce: string,
): string {
  if (domain !== "pulse-uxp-bridge-v1" && domain !== "pulse-uxp-panel-v1") {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid UXP bridge MAC domain");
  }
  if (!UxpBridgeNonceSchema.safeParse(panelNonce).success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid panelNonce");
  }
  if (!UxpBridgeNonceSchema.safeParse(bridgeNonce).success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid bridgeNonce");
  }

  const secretBytes = decodeBase64Url(secretBase64Url);
  if (secretBytes === null || secretBytes.length !== SECRET_BYTES_LENGTH) {
    secretBytes?.fill(0);
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "UXP bridge secret must be a canonical base64url-encoded 32-byte key",
    );
  }

  try {
    const transcript = utf8Encode(
      JSON.stringify([domain, UXP_BRIDGE_PROTOCOL_VERSION, panelNonce, bridgeNonce]),
    );
    const mac = hmacSha256(secretBytes, transcript);
    try {
      return encodeBase64Url(mac);
    } finally {
      mac.fill(0);
    }
  } finally {
    secretBytes.fill(0);
  }
}

/**
 * Constant-time comparison of canonical 43-char base64url HMAC-SHA256 tags.
 * Rejects non-canonical base64url encodings and invalid lengths.
 */
export function verifyUxpBridgeMac(expected: string, provided: string): boolean {
  const expectedBytes = decodeBase64Url(expected);
  const providedBytes = decodeBase64Url(provided);
  try {
    if (
      expectedBytes === null ||
      providedBytes === null ||
      expectedBytes.length !== MAC_BYTES_LENGTH ||
      providedBytes.length !== MAC_BYTES_LENGTH
    ) {
      return false;
    }

    let diff = 0;
    for (let i = 0; i < MAC_BYTES_LENGTH; i += 1) {
      diff |= expectedBytes[i]! ^ providedBytes[i]!;
    }
    return diff === 0;
  } finally {
    expectedBytes?.fill(0);
    providedBytes?.fill(0);
  }
}
