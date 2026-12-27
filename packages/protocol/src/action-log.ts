import { z } from "zod";
import { PulseErrorCodeSchema } from "./errors.js";
import { ClientIdSchema, PermissionTierSchema, PulseAppIdSchema } from "./rpc.js";

export const ActionLogStatusSchema = z.enum(["running", "success", "blocked", "error"]);
export type ActionLogStatus = z.infer<typeof ActionLogStatusSchema>;

export const ActionLogEntrySchema = z.object({
  id: z.string().min(1),
  app: PulseAppIdSchema,
  clientId: ClientIdSchema,
  method: z.string().min(1),
  tier: PermissionTierSchema,
  summary: z.string().min(1),
  status: ActionLogStatusSchema,
  startedAt: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative().optional(),
  undoToken: z.string().min(1).optional(),
  errorCode: PulseErrorCodeSchema.optional(),
  errorMessage: z.string().optional(),
});
export type ActionLogEntry = z.infer<typeof ActionLogEntrySchema>;
