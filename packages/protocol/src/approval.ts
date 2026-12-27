import { z } from "zod";
import { ClientIdSchema, PermissionTierSchema } from "./rpc.js";

export const ApprovalDecisionSchema = z.enum(["approve", "approve_5m", "reject"]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const ApprovalRequestSchema = z.object({
  requestId: z.string().min(1),
  clientId: ClientIdSchema,
  method: z.string().min(1),
  tier: PermissionTierSchema,
  summary: z.string().min(1),
  paramsPreview: z.string(),
  requestedAt: z.number().int().nonnegative(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;
