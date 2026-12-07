import { z } from "zod";
import {
  agentHeartbeatSchema,
  approveTaskSchema,
  checkoutTaskSchema,
  checkWorkStatusSchema,
  completeTaskSchema,
  getTaskContextSchema,
  registerAgentSchema,
  rejectTaskSchema,
  releaseTaskSchema,
  submitForReviewSchema,
} from "../../../schemas/agent-orchestration-schemas";
import { agentIdSchema } from "../../shared/agent-fields";

const taskIdSchema = z
  .string()
  .regex(/^\d+$/, 'taskId must be the issue number as a digit string, e.g. "42"');

export const agentWorkSchema = z
  .discriminatedUnion("action", [
    registerAgentSchema.extend({ action: z.literal("register") }),
    checkoutTaskSchema.extend({ action: z.literal("checkout_task") }),
    releaseTaskSchema.extend({ action: z.literal("release_task") }),
    completeTaskSchema.extend({ action: z.literal("complete_task") }),
    agentHeartbeatSchema.extend({ action: z.literal("heartbeat") }),
    checkWorkStatusSchema.extend({ action: z.literal("check_work_status") }),
    getTaskContextSchema.extend({ action: z.literal("get_task_context") }),
    submitForReviewSchema.extend({ action: z.literal("submit_for_review") }),
    approveTaskSchema.extend({ action: z.literal("approve_task") }),
    rejectTaskSchema.extend({ action: z.literal("reject_task") }),
    z.object({
      action: z.literal("validate_work_product"),
      agentId: agentIdSchema,
      taskId: taskIdSchema,
    }),
    z.object({
      action: z.literal("get_handoff_context"),
      taskId: taskIdSchema,
    }),
  ])
  .describe(
    "Agent Work — register, checkout/release/complete tasks, heartbeat, review, work status"
  );

export type AgentWorkArgs = z.infer<typeof agentWorkSchema>;
