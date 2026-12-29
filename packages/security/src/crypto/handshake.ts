import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import {
  ClientIdSchema,
  PulseAppIdSchema,
  PulseError,
  SESSION_PROTOCOL_VERSION,
  type PulseAppId,
} from "@pulse/protocol";

const MASTER_SECRET_LENGTH = 32;
const HANDSHAKE_NONCE_BYTES = 24;
const HANDSHAKE_MAC_BYTES = 32;
const SESSION_KEY_LENGTH = 32;
const MIN_NONCE_CHARS = 16;
const MAX_NONCE_CHARS = 128;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;

const SERVER_MAC_DOMAIN = "pulse-handshake-server-v1";
const CLIENT_MAC_DOMAIN = "pulse-handshake-client-v1";
const SESSION_KEY_INFO_DOMAIN = "pulse-session-key-v1";

export interface HandshakeContext {
  app: PulseAppId;
  clientId: string;
  clientNonce: string;
  serverNonce: string;
}

function assertValidMasterSecret(masterSecret: Buffer): void {
  if (!Buffer.isBuffer(masterSecret) || masterSecret.length !== MASTER_SECRET_LENGTH) {
    throw new PulseError("ERR_INVALID_PARAMS", "Master secret must be exactly 32 bytes");
  }
}

function assertValidHandshakeContext(ctx: HandshakeContext): void {
  if (!PulseAppIdSchema.safeParse(ctx.app).success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid Pulse app id");
  }
  if (!ClientIdSchema.safeParse(ctx.clientId).success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid clientId");
  }
  if (
    typeof ctx.clientNonce !== "string" ||
    ctx.clientNonce.length < MIN_NONCE_CHARS ||
    ctx.clientNonce.length > MAX_NONCE_CHARS
  ) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid clientNonce");
  }
  if (
    typeof ctx.serverNonce !== "string" ||
    ctx.serverNonce.length < MIN_NONCE_CHARS ||
    ctx.serverNonce.length > MAX_NONCE_CHARS
  ) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid serverNonce");
  }
}

function buildHandshakeTranscript(domain: string, ctx: HandshakeContext): string {
  return JSON.stringify([
    domain,
    SESSION_PROTOCOL_VERSION,
    ctx.app,
    ctx.clientId,
    ctx.clientNonce,
    ctx.serverNonce,
  ]);
}

function decodeBase64UrlFixed(value: string, expectedLength: number): Buffer | null {
  if (typeof value !== "string" || !BASE64URL_REGEX.test(value)) {
    return null;
  }
  const buf = Buffer.from(value, "base64url");
  if (buf.length !== expectedLength || buf.toString("base64url") !== value) {
    return null;
  }
  return buf;
}

/** Generates a 24-byte random base64url handshake nonce. */
export function generateHandshakeNonce(): string {
  return randomBytes(HANDSHAKE_NONCE_BYTES).toString("base64url");
}

/** Computes the server's HMAC-SHA256 handshake proof over the mutual handshake transcript. */
export function computeServerHandshakeMac(masterSecret: Buffer, ctx: HandshakeContext): string {
  assertValidMasterSecret(masterSecret);
  assertValidHandshakeContext(ctx);
  return createHmac("sha256", masterSecret)
    .update(buildHandshakeTranscript(SERVER_MAC_DOMAIN, ctx), "utf8")
    .digest()
    .toString("base64url");
}

/** Computes the client's HMAC-SHA256 handshake proof over the mutual handshake transcript. */
export function computeClientHandshakeMac(masterSecret: Buffer, ctx: HandshakeContext): string {
  assertValidMasterSecret(masterSecret);
  assertValidHandshakeContext(ctx);
  return createHmac("sha256", masterSecret)
    .update(buildHandshakeTranscript(CLIENT_MAC_DOMAIN, ctx), "utf8")
    .digest()
    .toString("base64url");
}

/** Constant-time verification of base64url-encoded 32-byte HMAC handshake tags. */
export function verifyHandshakeMac(expected: string, provided: string): boolean {
  const expectedBuf = decodeBase64UrlFixed(expected, HANDSHAKE_MAC_BYTES);
  const providedBuf = decodeBase64UrlFixed(provided, HANDSHAKE_MAC_BYTES);
  if (expectedBuf === null || providedBuf === null) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}

/** Derives an ephemeral 32-byte per-connection session key via HKDF-SHA256 bound to app, clientId, and both nonces. */
export function deriveSessionKey(masterSecret: Buffer, ctx: HandshakeContext): Buffer {
  assertValidMasterSecret(masterSecret);
  assertValidHandshakeContext(ctx);
  const salt = Buffer.from(JSON.stringify([ctx.clientNonce, ctx.serverNonce]), "utf8");
  const info = Buffer.from(
    JSON.stringify([SESSION_KEY_INFO_DOMAIN, SESSION_PROTOCOL_VERSION, ctx.app, ctx.clientId]),
    "utf8",
  );
  return Buffer.from(hkdfSync("sha256", masterSecret, salt, info, SESSION_KEY_LENGTH));
}
