import { createCipheriv, createDecipheriv, randomBytes, randomInt, scrypt } from "node:crypto";
import { ClientIdSchema, PulseAppIdSchema, PulseError, type PulseAppId } from "@pulse/protocol";
import { z } from "zod";

const PAIRING_KEY_PREFIX = "pulse-pair-v1.";
const DEFAULT_PAIRING_TTL_MS = 300_000;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;
const DERIVED_KEY_LENGTH = 32;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const SECRET_LENGTH = 32;
const PIN_MAX_EXCLUSIVE = 1_000_000;
const PIN_REGEX = /^\d{6}$/;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;

const PairingEnvelopeSchema = z
  .object({
    salt: z.string().regex(BASE64URL_REGEX),
    iv: z.string().regex(BASE64URL_REGEX),
    authTag: z.string().regex(BASE64URL_REGEX),
    ciphertext: z.string().regex(BASE64URL_REGEX),
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();

const PairingPayloadSchema = z
  .object({
    app: PulseAppIdSchema,
    clientId: ClientIdSchema,
    secret: z.string().regex(BASE64URL_REGEX),
  })
  .strict();

export interface CreatePairingBundleInput {
  app: PulseAppId;
  clientId: string;
  secret?: Buffer;
  nowMs?: number;
  ttlMs?: number;
}

export interface PairingBundle {
  pin: string;
  pairingKey: string;
  secret: Buffer;
  expiresAt: number;
}

export interface RedeemPairingBundleInput {
  pairingKey: string;
  pin: string;
  nowMs?: number;
}

export interface RedeemedPairingBundle {
  app: PulseAppId;
  clientId: string;
  secret: Buffer;
}

function deriveKeyFromPin(pin: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(pin, salt, DERIVED_KEY_LENGTH, SCRYPT_PARAMS, (err, derivedKey) => {
      if (err !== null) {
        reject(err);
        return;
      }
      resolve(derivedKey);
    });
  });
}

function buildPairingAad(expiresAt: number): Buffer {
  return Buffer.from(`pulse-pair-v1|${expiresAt}`, "utf8");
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

function parsePairingEnvelope(pairingKey: string): z.infer<typeof PairingEnvelopeSchema> | null {
  if (!pairingKey.startsWith(PAIRING_KEY_PREFIX)) {
    return null;
  }
  const encoded = pairingKey.slice(PAIRING_KEY_PREFIX.length);
  const rawEnvelope = decodeBase64Url(encoded);
  if (rawEnvelope === null) {
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(rawEnvelope.toString("utf8"));
  } catch {
    return null;
  }
  const parsed = PairingEnvelopeSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/** Creates a PIN-protected, expiry-bound pairing bundle using scrypt + AES-256-GCM. */
export async function createPairingBundle(input: CreatePairingBundleInput): Promise<PairingBundle> {
  const appResult = PulseAppIdSchema.safeParse(input.app);
  if (!appResult.success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid Pulse app identifier");
  }
  const clientIdResult = ClientIdSchema.safeParse(input.clientId);
  if (!clientIdResult.success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid clientId");
  }
  if (
    input.secret !== undefined &&
    (!Buffer.isBuffer(input.secret) || input.secret.length !== SECRET_LENGTH)
  ) {
    throw new PulseError("ERR_INVALID_PARAMS", "Pairing secret must be exactly 32 bytes");
  }
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = input.ttlMs ?? DEFAULT_PAIRING_TTL_MS;
  if (!Number.isInteger(nowMs) || nowMs < 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "nowMs must be a non-negative integer");
  }
  if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "ttlMs must be a positive integer");
  }

  const expiresAt = nowMs + ttlMs;
  const secret =
    input.secret !== undefined ? Buffer.from(input.secret) : randomBytes(SECRET_LENGTH);
  const pin = randomInt(0, PIN_MAX_EXCLUSIVE).toString().padStart(6, "0");
  const salt = randomBytes(SALT_LENGTH);
  const iv = randomBytes(IV_LENGTH);
  const derivedKey = await deriveKeyFromPin(pin, salt);

  try {
    const cipher = createCipheriv("aes-256-gcm", derivedKey, iv);
    cipher.setAAD(buildPairingAad(expiresAt));
    const plaintext = Buffer.from(
      JSON.stringify({
        app: appResult.data,
        clientId: clientIdResult.data,
        secret: secret.toString("base64url"),
      }),
      "utf8",
    );
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const envelopeJson = JSON.stringify({
      salt: salt.toString("base64url"),
      iv: iv.toString("base64url"),
      authTag: authTag.toString("base64url"),
      ciphertext: ciphertext.toString("base64url"),
      expiresAt,
    });
    const pairingKey = `${PAIRING_KEY_PREFIX}${Buffer.from(envelopeJson, "utf8").toString("base64url")}`;
    return { pin, pairingKey, secret, expiresAt };
  } finally {
    derivedKey.fill(0);
  }
}

/** Verifies expiry and PIN, then decrypts a pairing bundle into app, clientId, and secret. */
export async function redeemPairingBundle(
  input: RedeemPairingBundleInput,
): Promise<RedeemedPairingBundle> {
  if (typeof input.pairingKey !== "string" || typeof input.pin !== "string") {
    throw new PulseError("ERR_PAIRING_INVALID_PIN", "Invalid pairing key or PIN");
  }
  const nowMs = input.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new PulseError("ERR_INVALID_PARAMS", "nowMs must be a finite number");
  }

  const envelope = parsePairingEnvelope(input.pairingKey);
  if (envelope === null) {
    throw new PulseError("ERR_PAIRING_INVALID_PIN", "Invalid pairing key");
  }

  const salt = decodeBase64Url(envelope.salt, SALT_LENGTH);
  const iv = decodeBase64Url(envelope.iv, IV_LENGTH);
  const authTag = decodeBase64Url(envelope.authTag, AUTH_TAG_LENGTH);
  const ciphertext = decodeBase64Url(envelope.ciphertext);
  if (salt === null || iv === null || authTag === null || ciphertext === null) {
    throw new PulseError("ERR_PAIRING_INVALID_PIN", "Invalid pairing key");
  }

  if (nowMs > envelope.expiresAt) {
    throw new PulseError("ERR_PAIRING_EXPIRED", "Pairing key has expired");
  }
  if (!PIN_REGEX.test(input.pin)) {
    throw new PulseError("ERR_PAIRING_INVALID_PIN", "Invalid pairing PIN");
  }

  let derivedKey: Buffer;
  try {
    derivedKey = await deriveKeyFromPin(input.pin, salt);
  } catch {
    throw new PulseError("ERR_PAIRING_INVALID_PIN", "Invalid pairing PIN");
  }

  try {
    const decipher = createDecipheriv("aes-256-gcm", derivedKey, iv);
    decipher.setAAD(buildPairingAad(envelope.expiresAt));
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const payload = PairingPayloadSchema.safeParse(JSON.parse(plaintext.toString("utf8")));
    if (!payload.success) {
      throw new PulseError("ERR_PAIRING_INVALID_PIN", "Invalid pairing PIN");
    }
    const secret = decodeBase64Url(payload.data.secret, SECRET_LENGTH);
    if (secret === null) {
      throw new PulseError("ERR_PAIRING_INVALID_PIN", "Invalid pairing PIN");
    }
    return {
      app: payload.data.app,
      clientId: payload.data.clientId,
      secret,
    };
  } catch (err) {
    if (err instanceof PulseError) {
      throw err;
    }
    throw new PulseError("ERR_PAIRING_INVALID_PIN", "Invalid pairing PIN");
  } finally {
    derivedKey.fill(0);
  }
}
