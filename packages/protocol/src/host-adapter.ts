import { z } from "zod";
import { PulseAppIdSchema, type PermissionTier } from "./rpc.js";

export const AdapterKindSchema = z.enum(["cep-es3", "uxp", "native-cpp", "mock"]);
export type AdapterKind = z.infer<typeof AdapterKindSchema>;

export const HostCapabilitiesSchema = z.object({
  app: PulseAppIdSchema,
  hostVersion: z.string().min(1),
  adapterKind: AdapterKindSchema,
  supportsAtomicUndoGroup: z.boolean(),
  supportsSequenceSnapshot: z.boolean(),
  canEnumerateInstalledEffects: z.boolean(),
  canCaptureFrame: z.boolean(),
});
export type HostCapabilities = z.infer<typeof HostCapabilitiesSchema>;

export interface ExecutionContext {
  requestId: string;
  clientId: string;
  tier: PermissionTier;
  signal?: AbortSignal;
}

export interface HostAdapter {
  getCapabilities(): Promise<HostCapabilities>;
  execute<TParams, TResult>(
    method: string,
    params: TParams,
    ctx: ExecutionContext,
  ): Promise<TResult>;
}
