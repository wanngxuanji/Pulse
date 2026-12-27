import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  EncryptedFrameEnvelopeSchema,
  PulseError,
  type EncryptedFrameEnvelope,
} from "@pulse/protocol";
import type { ReplayGuard } from "./replay-guard.js";

const FRAME_VERSION = 1 as const;
const SECRET_LENGTH = 32;
const NONCE_LENGTH = 16;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const HMAC_LENGTH = 32;
const ENC_KEY_INFO = "pulse-enc-v1";
const MAC_KEY_INFO = "pulse-mac-v1";
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;

export interface EncryptFrameOptions {
  clientId: string;
  secret: Buffer;
  nowMs?: number;
}

export interface DecryptFrameOptions {
  secret: Buffer;
  replayGuard: ReplayGuard;
  nowMs?: number;
}

function assertValidSecret(secret: Buffer): void {
  if (!Buffer.isBuffer(secret) || secret.length !== SECRET_LENGTH) {
    throw new PulseError("ERR_INVALID_PARAMS", "Session secret must be exactly 32 bytes");
  }
}

function deriveFrameKeys(secret: Buffer): { encKey: Buffer; macKey: Buffer } {
  assertValidSecret(secret);
  const encKey = Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), ENC_KEY_INFO, 32));
  const macKey = Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), MAC_KEY_INFO, 32));
  return { encKey, macKey };
}

function decodeBase64Url(value: string, expectedLength?: number): Buffer | null {
  if (!BASE64URL_REGEX.test(value)) {
    return null;
  }
  const buf = Buffer.from(value, "base64url");
  if (buf.length === 0 || buf.toString("base64url") !== value) {
    return null;
  }
  if (expectedLength !== undefined && buf.length !== expectedLength) {
    return null;
  }
  return buf;
}

function buildCanonicalString(fields: {
  v: 1;
  clientId: string;
  timestamp: number;
  nonce: string;
  iv: string;
  authTag: string;
  ciphertext: string;
}): string {
  return `${fields.v}|${fields.clientId}|${fields.timestamp}|${fields.nonce}|${fields.iv}|${fields.authTag}|${fields.ciphertext}`;
}

function buildFrameAad(v: 1, clientId: string, timestamp: number, nonce: string): Buffer {
  return Buffer.from(`${v}|${clientId}|${timestamp}|${nonce}`, "utf8");
}

function computeHmac(macKey: Buffer, canonical: string): Buffer {
  return createHmac("sha256", macKey).update(canonical, "utf8").digest();
}

/** Encrypts a JSON-serializable payload with AES-256-GCM and authenticates it with HKDF-derived HMAC-SHA256. */
export function encryptFrame(payload: unknown, opts: EncryptFrameOptions): EncryptedFrameEnvelope {
  if (typeof opts.clientId !== "string" || opts.clientId.length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "clientId must be a non-empty string");
  }
  const timestamp = opts.nowMs ?? Date.now();
  if (!Number.isInteger(timestamp) || timestamp < 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "nowMs must be a non-negative integer");
  }

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    throw new PulseError("ERR_INVALID_PARAMS", "Frame payload must be JSON-serializable");
  }
  if (serialized === undefined) {
    throw new PulseError("ERR_INVALID_PARAMS", "Frame payload must be JSON-serializable");
  }

  const { encKey, macKey } = deriveFrameKeys(opts.secret);
  try {
    const nonce = randomBytes(NONCE_LENGTH).toString("base64url");
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv("aes-256-gcm", encKey, iv);
    cipher.setAAD(buildFrameAad(FRAME_VERSION, opts.clientId, timestamp, nonce));
    const ciphertext = Buffer.concat([cipher.update(serialized, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const ivB64 = iv.toString("base64url");
    const authTagB64 = authTag.toString("base64url");
    const ciphertextB64 = ciphertext.toString("base64url");
    const canonical = buildCanonicalString({
      v: FRAME_VERSION,
      clientId: opts.clientId,
      timestamp,
      nonce,
      iv: ivB64,
      authTag: authTagB64,
      ciphertext: ciphertextB64,
    });
    const hmac = computeHmac(macKey, canonical).toString("base64url");

    return {
      v: FRAME_VERSION,
      clientId: opts.clientId,
      timestamp,
      nonce,
      iv: ivB64,
      ciphertext: ciphertextB64,
      authTag: authTagB64,
      hmac,
    };
  } finally {
    encKey.fill(0);
    macKey.fill(0);
  }
}

/** Verifies HMAC (constant-time), checks timestamp/replay, and decrypts an envelope via AES-256-GCM. */
export function decryptFrame<T>(envelope: EncryptedFrameEnvelope, opts: DecryptFrameOptions): T {
  const parsed = EncryptedFrameEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) {
    throw new PulseError("ERR_AUTH_INVALID", "Malformed encrypted frame envelope");
  }
  const env = parsed.data;
  const nonceBytes = decodeBase64Url(env.nonce);
  const iv = decodeBase64Url(env.iv, IV_LENGTH);
  const authTag = decodeBase64Url(env.authTag, AUTH_TAG_LENGTH);
  const ciphertext = decodeBase64Url(env.ciphertext);
  const providedHmac = decodeBase64Url(env.hmac, HMAC_LENGTH);
  if (
    nonceBytes === null ||
    iv === null ||
    authTag === null ||
    ciphertext === null ||
    providedHmac === null
  ) {
    throw new PulseError("ERR_AUTH_INVALID", "Malformed encrypted frame envelope");
  }

  const { encKey, macKey } = deriveFrameKeys(opts.secret);
  try {
    const expectedHmac = computeHmac(macKey, buildCanonicalString(env));
    if (
      providedHmac.length !== expectedHmac.length ||
      !timingSafeEqual(providedHmac, expectedHmac)
    ) {
      throw new PulseError("ERR_AUTH_INVALID", "Frame authentication failed");
    }

    opts.replayGuard.checkAndRecord(env.clientId, env.nonce, env.timestamp, opts.nowMs);

    let plaintext: Buffer;
    try {
      const decipher = createDecipheriv("aes-256-gcm", encKey, iv);
      decipher.setAAD(buildFrameAad(env.v, env.clientId, env.timestamp, env.nonce));
      decipher.setAuthTag(authTag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new PulseError("ERR_AUTH_INVALID", "Frame decryption failed");
    }

    try {
      return JSON.parse(plaintext.toString("utf8")) as T;
    } catch {
      throw new PulseError("ERR_AUTH_INVALID", "Frame payload is invalid JSON");
    }
  } finally {
    encKey.fill(0);
    macKey.fill(0);
  }
}
