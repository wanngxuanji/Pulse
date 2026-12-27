import { z } from "zod";
import { PulseErrorCodeSchema, RpcErrorSchema, type RpcError } from "./errors.js";

export const PulseAppIdSchema = z.enum(["premiere", "after-effects"]);
export type PulseAppId = z.infer<typeof PulseAppIdSchema>;

export const PermissionTierSchema = z.enum(["read", "mutate", "destructive"]);
export type PermissionTier = z.infer<typeof PermissionTierSchema>;

export const ClientIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9._-]+$/)
  .refine((v) => v !== "." && v !== "..", {
    message: "clientId cannot be '.' or '..'",
  });
export type ClientId = z.infer<typeof ClientIdSchema>;

export const JsonRpcIdSchema = z.union([z.string().min(1), z.number().finite()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export const RpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema,
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
  tier: PermissionTierSchema,
});
export type RpcRequest = z.infer<typeof RpcRequestSchema>;

export interface RpcSuccessResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface RpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: RpcError;
}

export type RpcResponse = RpcSuccessResponse | RpcErrorResponse;

export const RpcSuccessResponseSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: JsonRpcIdSchema,
    result: z.unknown(),
  })
  .strict()
  .refine((val) => Object.prototype.hasOwnProperty.call(val, "result"), {
    message: "JSON-RPC success response must include 'result'",
  }) as unknown as z.ZodType<RpcSuccessResponse>;

export const RpcErrorResponseSchema: z.ZodType<RpcErrorResponse> = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: JsonRpcIdSchema.nullable(),
    error: RpcErrorSchema,
  })
  .strict();

export const RpcResponseSchema: z.ZodType<RpcResponse> = z.union([
  RpcSuccessResponseSchema,
  RpcErrorResponseSchema,
]);

export const EncryptedFrameEnvelopeSchema = z.object({
  v: z.literal(1),
  clientId: ClientIdSchema,
  timestamp: z.number().int().nonnegative(),
  nonce: z.string().min(1),
  iv: z.string().min(1),
  ciphertext: z.string().min(1),
  authTag: z.string().min(1),
  hmac: z.string().min(1),
});
export type EncryptedFrameEnvelope = z.infer<typeof EncryptedFrameEnvelopeSchema>;

export const TransportErrorFrameSchema = z.object({
  v: z.literal(1),
  type: z.literal("transport_error"),
  code: PulseErrorCodeSchema,
  message: z.string().min(1),
});
export type TransportErrorFrame = z.infer<typeof TransportErrorFrameSchema>;
