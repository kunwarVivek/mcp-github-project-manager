import { z } from "zod";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import { NextActionSchema } from "../../../../../domain/contract/actions";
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
    "GitHub Project node id to analyse; defaults to the server's PROJECT_ID (required when that is unset)"
  );

const agentId = z
  .string()
  .min(1)
  .optional()
  .describe("Your registered agent id; recorded as who acted (default: the token's identity)");

const actingRole = InsightRoleSchema.describe(
  "The role you act as: exec, pm, em, orchestrator, worker or reviewer. The insight is hidden for this role only; other roles and the push feed still see it"
);

const insightId = z
  .string()
  .min(1)
  .describe(
    "`id` of an insight returned by `list` or `list_all`; a folded group row's id names its current member set (ack/snooze act on each member; it is refused with INSIGHT_NOT_FOUND once the members change)"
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
  /** Present on a row that stands for several near-identical insights. */
  group: z.object({ count: z.number(), refs: z.array(z.string()) }).optional(),
  /** The ready-to-send calls: the summary keeps them, so no second read is needed to act. */
  next: z.array(NextActionSchema),
});

const listInsights = defineAction({
  name: "list",
  effect: "read",
  summary:
    "Show the insights that need attention for a role, strongest first, one page at a time (limit + cursor), with the ready-to-send next calls; near-identical insights of one type are folded into one with a count, the ref of every member (strongest first) and the strongest member's next calls, and what ack, snooze and minSeverity hid is counted",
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
    agentId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "With role worker: only the insights about this agent (its claim, PRs and budget); other roles ignore it"
      ),
    limit: z.number().int().min(1).max(50).default(10).describe("Insights per page (1-50)"),
    cursor: z
      .string()
      .min(1)
      .optional()
      .describe("`pageInfo.nextCursor` of the previous page; omit for the first page"),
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
    "Acknowledge an insight for your role so it stops showing in that role's digest until it gets worse or ttlHours pass; refuses with INSIGHT_NOT_FOUND when nothing raises it any more and INSIGHT_NOT_FOR_ROLE when it is not addressed to your role",
  input: z.strictObject({
    projectId,
    insightId,
    role: actingRole,
    note: z.string().min(1).max(500).optional().describe("Why it is acknowledged"),
    ttlHours: z
      .number()
      .positive()
      .optional()
      .describe(
        "Hours the ack hides the insight before it shows again (default: the team policy's insights.ackTtlHours, 168)"
      ),
    agentId,
  }),
  output: actionOutcomeSchema(z.object({ ack: InsightAckSchema })),
});

const snooze = defineAction({
  name: "snooze",
  effect: "write",
  summary:
    "Hide an insight from your role until a future time (or until it gets worse); refuses with INSIGHT_NOT_FOUND, INSIGHT_NOT_FOR_ROLE or INVALID_SNOOZE_UNTIL",
  input: z.strictObject({
    projectId,
    insightId,
    role: actingRole,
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
  summary:
    "Remove a snooze so the insight shows again at once (your role's, or every role's when role is omitted); succeeds when none was set",
  input: z.strictObject({ insightId, role: InsightRoleSchema.optional(), projectId }),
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
