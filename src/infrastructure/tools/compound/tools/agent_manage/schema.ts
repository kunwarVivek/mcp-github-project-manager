import { z } from "zod";
import {
  deregisterAgentSchema,
  getAgentActivitySchema,
  getAgentMetricsSchema,
  getBudgetStatusSchema,
  listAgentsSchema,
  reclaimStaleTasksSchema,
  recordUsageSchema,
  setAgentBudgetSchema,
  setupAgentFieldsSchema,
  submitWorkProductSchema,
} from "../../../schemas/agent-orchestration-schemas";
import {
  agentIdSchema,
  issueNumberSchema,
  projectIdSchema,
  reviewerIdSchema,
} from "../../shared/agent-fields";

const positiveIntSchema = z.number().int().positive();

const fractionSchema = z.number().min(0).max(1);

export const agentManageSchema = z
  .discriminatedUnion("action", [
    listAgentsSchema.extend({ action: z.literal("list") }),
    deregisterAgentSchema.extend({ action: z.literal("deregister") }),
    getAgentActivitySchema.extend({ action: z.literal("get_activity") }),
    submitWorkProductSchema.extend({ action: z.literal("submit_work_product") }),
    getBudgetStatusSchema.extend({ action: z.literal("get_budget") }),
    setAgentBudgetSchema.omit({ warningFraction: true }).extend({
      action: z.literal("set_budget"),
      warningFraction: fractionSchema.optional().describe("Warning threshold as a 0-1 fraction"),
    }),
    reclaimStaleTasksSchema.extend({ action: z.literal("reclaim_stale") }),
    recordUsageSchema.extend({ action: z.literal("record_usage") }),
    getAgentMetricsSchema.extend({ action: z.literal("get_metrics") }),
    setupAgentFieldsSchema.extend({ action: z.literal("setup_fields") }),
    z.object({
      action: z.literal("assign_task"),
      agentId: agentIdSchema,
      projectId: projectIdSchema,
      issueNumber: issueNumberSchema,
    }),
    z.object({
      action: z.literal("get_swarm_status"),
      staleAfterMinutes: z.number().positive().default(30),
    }),
    z.object({
      action: z.literal("rebalance_workload"),
      projectId: projectIdSchema,
      staleAfterMinutes: z.number().positive().default(30),
      maxAssignments: positiveIntSchema.optional(),
      agentIds: z
        .array(z.string())
        .optional()
        .describe("Filter reassignment to specific agent IDs"),
      roleFilter: z.string().optional().describe("Filter reassignment to agents with this role"),
      dryRun: z
        .boolean()
        .optional()
        .describe("Preview the reclaim and the assignments without writing"),
    }),
    z.object({
      action: z.literal("decompose_task"),
      projectId: projectIdSchema,
      issueNumber: issueNumberSchema,
      subtasks: z
        .array(
          z.object({
            title: z.string().min(1),
            description: z.string().min(1),
            acceptanceCriteria: z.string().optional(),
          })
        )
        .min(1)
        .describe("Subtasks for decompose_task — PM splits a rejected task into smaller pieces"),
    }),
    z.object({
      action: z.literal("smart_assign"),
      projectId: projectIdSchema,
      maxAssignments: positiveIntSchema.optional(),
      agentIds: z
        .array(z.string())
        .optional()
        .describe("Filter smart_assign to specific agent IDs"),
      roleFilter: z.string().optional().describe("Filter smart_assign to agents with this role"),
      staleAfterMinutes: z.number().positive().default(30),
      dryRun: z.boolean().optional().describe("Plan assignments without claiming anything"),
    }),
    z.object({
      action: z.literal("converge_project"),
      projectId: projectIdSchema,
      reviewerId: reviewerIdSchema
        .optional()
        .describe(
          "Reviewer agent to attribute approve/reject lifecycle actions to, when available"
        ),
      dryRun: z
        .boolean()
        .optional()
        .describe("Report what would be approved/rejected/decomposed without writing"),
    }),
    z.object({
      action: z.literal("converge_until_done"),
      projectId: projectIdSchema,
      iteration: positiveIntSchema.default(1),
      maxIterations: positiveIntSchema.default(10),
    }),
    z.object({
      action: z.literal("cleanup_registry"),
      staleAfterMinutes: z.number().positive().default(30),
      dryRun: z
        .boolean()
        .optional()
        .describe("Report which stale agents would be removed without removing them"),
    }),
  ])
  .describe(
    "Agent Management — list, deregister, activity, work products, budget, reclaim, usage, metrics, PM coordination"
  );

export type AgentManageArgs = z.infer<typeof agentManageSchema>;
