import { z } from "zod";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import {
  AttentionDigestSchema,
  InsightAckSchema,
  InsightRoleSchema,
  InsightSchema,
  InsightSeveritySchema,
  InsightSnoozeSchema,
  InsightTypeSchema,
} from "../../../../../domain/insights/types";
import { pagingInput } from "../../shared/contract";
import { defineAction, defineSpecTool } from "../../shared/spec";

const projectId = z
  .string()
  .min(1)
  .optional()
  .describe(
    "GitHub Project node id to analyse; defaults to the server's INSIGHT_PROJECT_ID (required when that is unset)"
  );

const agentId = z
  .string()
  .min(1)
  .optional()
  .describe("Your registered agent id; recorded as who acted (default: the token's identity)");

const insightId = z
  .string()
  .min(1)
  .describe(
    "`id` of an insight returned by `list` or `list_all`; it stays valid while the cause is"
  );

/** An insight as `list_all` shows it by default (`view: "summary"`). */
export const insightSummarySchema = z.object({
  id: z.string(),
  type: InsightTypeSchema,
  severity: InsightSeveritySchema,
  score: z.number(),
  headline: z.string(),
  subject: z.object({ kind: z.string(), ref: z.string() }),
  roles: z.array(InsightRoleSchema),
});

const listInsights = defineAction({
  name: "list",
  effect: "read",
  summary:
    "Show the top insights that need attention for a role, strongest first, with the ready-to-send next calls and a count of what was left out",
  input: z.strictObject({
    projectId,
    role: InsightRoleSchema.describe(
      "Whose attention list: exec, pm, em, orchestrator, worker or reviewer"
    ),
    minSeverity: InsightSeveritySchema.optional().describe(
      "Hide insights below this severity (critical > high > medium > low)"
    ),
    types: z
      .array(InsightTypeSchema)
      .min(1)
      .optional()
      .describe("Run only these detectors (default: all)"),
    limit: z.number().int().min(1).max(50).default(10).describe("Insights to return (1-50)"),
    fresh: z
      .boolean()
      .optional()
      .describe("Re-read the project instead of using the recent snapshot"),
  }),
  output: AttentionDigestSchema.extend({
    projectId: z.string(),
    snapshot: z.object({
      takenAt: z.string(),
      truncated: z.boolean(),
      truncationNotes: z.array(z.string()),
    }),
    warnings: z.array(z.string()),
  }),
});

const listAllInsights = defineAction({
  name: "list_all",
  effect: "read",
  summary:
    "List every insight currently raised for the project, for any role, strongest first, one page at a time",
  input: z.strictObject({
    projectId,
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
    fresh: z
      .boolean()
      .optional()
      .describe("Re-read the project instead of using the recent snapshot"),
  }),
  output: listResultSchema(z.union([insightSummarySchema, InsightSchema])),
});

const ack = defineAction({
  name: "ack",
  effect: "write",
  summary:
    "Acknowledge an insight so it stops showing until it gets worse; refuses with INSIGHT_NOT_FOUND when nothing raises it any more",
  input: z.strictObject({
    projectId,
    insightId,
    note: z.string().min(1).max(500).optional().describe("Why it is acknowledged"),
    agentId,
  }),
  output: actionOutcomeSchema(z.object({ ack: InsightAckSchema })),
});

const snooze = defineAction({
  name: "snooze",
  effect: "write",
  summary:
    "Hide an insight until a future time (or until it gets worse); refuses with INSIGHT_NOT_FOUND or INVALID_SNOOZE_UNTIL",
  input: z.strictObject({
    projectId,
    insightId,
    until: z.iso
      .datetime({ offset: true })
      .describe("ISO-8601 instant in the future, e.g. 2026-12-14T09:00:00Z"),
    note: z.string().min(1).max(500).optional().describe("Why it is snoozed"),
    agentId,
  }),
  output: actionOutcomeSchema(z.object({ snooze: InsightSnoozeSchema })),
});

const unsnooze = defineAction({
  name: "unsnooze",
  effect: "write",
  summary: "Remove a snooze so the insight shows again at once; succeeds when none was set",
  input: z.strictObject({ insightId }),
  output: actionOutcomeSchema(z.object({ removed: z.boolean() })),
});

export const insightsTool = defineSpecTool("insights", [
  listInsights,
  listAllInsights,
  ack,
  snooze,
  unsnooze,
] as const);

export const insightsSchema = insightsTool.schema;

export type InsightsArgs = z.infer<typeof insightsSchema>;
