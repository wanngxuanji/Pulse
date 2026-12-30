import { z } from "zod";

export const PULSE_ERROR_CODES = [
  "ERR_PAIRING_EXPIRED",
  "ERR_PAIRING_INVALID_PIN",
  "ERR_AUTH_INVALID",
  "ERR_AUTH_REVOKED",
  "ERR_REPLAY_DETECTED",
  "ERR_TIMESTAMP_SKEW",
  "ERR_FORBIDDEN_ORIGIN",
  "ERR_HOST_UNREACHABLE",
  "ERR_PERMISSION_DENIED",
  "ERR_APPROVAL_TIMEOUT",
  "ERR_INVALID_PARAMS",
  "ERR_HOST_EXECUTION",
  "ERR_TIMEOUT",
  "ERR_DEPENDENCY_MISSING",
  "ERR_UNSUPPORTED",
] as const;

export const PulseErrorCodeSchema = z.enum(PULSE_ERROR_CODES);
export type PulseErrorCode = z.infer<typeof PulseErrorCodeSchema>;

export const RpcErrorSchema = z.object({
  code: PulseErrorCodeSchema,
  message: z.string().min(1),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type RpcError = z.infer<typeof RpcErrorSchema>;

/** Typed protocol/transport/host error serializable to a JSON-RPC `RpcError`. */
export class PulseError extends Error {
  readonly code: PulseErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: PulseErrorCode,
    message: string,
    details?: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    const normalizedMessage = message.trim().length === 0 ? code : message;
    super(normalizedMessage, options);
    this.name = "PulseError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }

  toRpcError(): RpcError {
    if (this.details !== undefined) {
      return {
        code: this.code,
        message: this.message,
        details: this.details,
      };
    }
    return {
      code: this.code,
      message: this.message,
    };
  }
}
