import { z } from "zod";
import { AuditSummarySchema, SetupReadinessSchema } from "../../../../../domain/briefs/ops";
import {
  actionOutcomeSchema,
  listResultSchema,
  NextActionSchema,
} from "../../../../../domain/contract";
import {
  InsightsPolicyPatchSchema,
  InsightsPolicySchema,
  StalePolicyPatchSchema,
  StalePolicySchema,
  WorkLoopPolicyPatchSchema,
  WorkLoopPolicySchema,
} from "../../../../../domain/policy";
import {
  DEFAULT_AUDIT_SUMMARY_LIMIT,
  MAX_AUDIT_SUMMARY_LIMIT,
} from "../../../../../services/ops/AuditSummaryService";
import { HealthStatusOutputSchema } from "../../../health-tools";
import { pagingInput } from "../../shared/contract";
import { defineAction, defineSpecTool } from "../../shared/spec";

const projectId = z.string().min(1).describe("GitHub Project node id");

/** An audit record as `audit_query` shows it by default (`view: "summary"`). */
export const auditSummarySchema = z.object({
  ts: z.string(),
  actor: z.string(),
  tool: z.string(),
  action: z.string(),
  target: z.string(),
  outcome: z.enum(["success", "error"]),
  durationMs: z.number(),
  error: z.string().optional(),
});

const auditDetailSchema = auditSummarySchema.extend({
  correlationId: z.string(),
  args: z.unknown(),
  idempotencyKey: z.string().optional(),
  fingerprint: z.string().optional(),
  resultSummary: z.unknown().optional(),
});

const doctorFixSchema = z.object({
  reason: z.string(),
  nextAction: NextActionSchema.optional(),
  env: z.object({ name: z.string(), value: z.string().optional() }).optional(),
  command: z.string().optional(),
});

const doctorFindingSchema = z.object({
  id: z.string(),
  severity: z.enum(["critical", "warning", "info"]),
  area: z.enum([
    "credentials",
    "rate-limit",
    "project-fields",
    "registry",
    "events",
    "storage",
    "ai",
    "policy",
  ]),
  message: z.string(),
  fix: doctorFixSchema.optional(),
  candidates: z
    .array(
      z.object({
        number: z.number().int(),
        title: z.string(),
        id: z.string(),
        url: z.string(),
        closed: z.boolean(),
      })
    )
    .optional(),
});

const doctorAreaState = z.enum(["pass", "warn", "fail", "skipped"]);

const doctorReportSchema = z.object({
  status: z.enum(["ok", "degraded", "broken"]),
  checkedAt: z.string(),
  checks: z.object({
    credentials: doctorAreaState,
    "rate-limit": doctorAreaState,
    "project-fields": doctorAreaState,
    registry: doctorAreaState,
    events: doctorAreaState,
    storage: doctorAreaState,
    ai: doctorAreaState,
    policy: doctorAreaState,
  }),
  findings: z.array(doctorFindingSchema),
});

/** The effective policy: what the server refuses, plus the stored team policy (`describePolicy`). */
const policyReportSchema = z.object({
  actions: z.object({
    readOnly: z.boolean(),
    deny: z.array(z.string()),
    source: z.string(),
  }),
  stale: z.object({
    insightsAndBriefs: StalePolicySchema,
    reclaim: z.object({ enabled: z.boolean(), afterMinutes: z.number() }),
  }),
  team: z.object({
    source: z.string(),
    updatedAt: z.string(),
    workLoop: WorkLoopPolicySchema,
    insights: InsightsPolicySchema,
    insightThresholds: z.object({
      effective: z.record(z.string(), z.number()),
      overridden: z.array(z.string()),
    }),
  }),
  audit: z.object({ enabled: z.boolean() }),
});

const healthCheck = defineAction({
  name: "health_check",
  effect: "read",
  summary: "Report whether GitHub, the AI providers and the cache are reachable, with rate limits",
  input: z.strictObject({}),
  output: HealthStatusOutputSchema,
});

const doctor = defineAction({
  name: "doctor",
  effect: "read",
  summary:
    "Check credentials, scopes, rate limits, agent fields, registry, events, storage, AI and policy; each finding carries its fix",
  input: z.strictObject({
    projectId: projectId
      .optional()
      .describe(
        "Project whose agent fields to verify; omitted = the server's PROJECT_ID, and without one the finding project-fields.id-missing lists the owner's open projects to pick a PROJECT_ID from"
      ),
  }),
  output: doctorReportSchema,
});

const auditQuery = defineAction({
  name: "audit_query",
  effect: "read",
  summary:
    "List recorded mutations, newest first, filtered by actor, tool, action, outcome and time; a refused call is recorded as an error",
  input: z.strictObject({
    actor: z.string().min(1).optional().describe("Agent id or token login that made the call"),
    tool: z.string().min(1).optional().describe("Tool name, e.g. manage_issues"),
    toolAction: z.string().min(1).optional().describe("Action of that tool, e.g. create"),
    outcome: z.enum(["success", "error"]).optional(),
    since: z.iso.datetime({ offset: true }).optional().describe("Inclusive lower bound, ISO-8601"),
    until: z.iso.datetime({ offset: true }).optional().describe("Exclusive upper bound, ISO-8601"),
    ...pagingInput({ defaultLimit: 50, maxLimit: 500 }),
  }),
  output: listResultSchema(z.union([auditSummarySchema, auditDetailSchema])),
});

const setupReadiness = defineAction({
  name: "setup_readiness",
  effect: "read",
  summary:
    "Show which platform capabilities (worker loop, review gate, AI planning, events, dashboard, remote MCP) are ready, degraded or unavailable, each with the findings behind it and the fix",
  input: z.strictObject({
    projectId: projectId
      .optional()
      .describe("Project whose agent fields to verify; omitted = the server's PROJECT_ID"),
  }),
  output: SetupReadinessSchema,
});

const auditSummary = defineAction({
  name: "audit_summary",
  effect: "read",
  summary:
    "Count the recorded mutations by actor and tool and rank the most frequent refusals and errors, newest records first, for a time window",
  input: z.strictObject({
    since: z.iso.datetime({ offset: true }).optional().describe("Inclusive lower bound, ISO-8601"),
    until: z.iso.datetime({ offset: true }).optional().describe("Exclusive upper bound, ISO-8601"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_AUDIT_SUMMARY_LIMIT)
      .optional()
      .describe(
        `Most records to read, newest first (default ${DEFAULT_AUDIT_SUMMARY_LIMIT}, at most ${MAX_AUDIT_SUMMARY_LIMIT})`
      ),
  }),
  output: AuditSummarySchema,
});

const policy = defineAction({
  name: "policy",
  effect: "read",
  summary:
    "Show what the server refuses (read-only mode, deny-list), the stored team policy (stale thresholds, review, linked-PR and reviewer-role gates, insight ack lifetime, effective insight thresholds and which are overridden) and the reclaim sweep",
  input: z.strictObject({}),
  output: policyReportSchema,
});

const updatePolicy = defineAction({
  name: "update_policy",
  effect: "write",
  summary:
    "Change the team policy stored on the registry branch (stale thresholds, review, linked-PR and reviewer-role gates, insight ack lifetime, insight thresholds); only the fields you pass change, and the effective policy comes back",
  input: z.strictObject({
    stale: StalePolicyPatchSchema.optional().describe(
      "defaultMinutes: minutes without a heartbeat before an agent is stale; perRole: minutes per agent role (null removes that role's override)"
    ),
    workLoop: WorkLoopPolicyPatchSchema.optional().describe(
      "requireReview: a task completes only through an approved review; requireLinkedPr: a work product must link a PR that closes the issue; reviewerRoleRequired: only agents with the reviewer role may approve or reject (default false)"
    ),
    insights: InsightsPolicyPatchSchema.optional().describe(
      "ackTtlHours: hours an acknowledged insight stays hidden when the ack names no ttl (default 168); thresholds: per-key overrides of the insight thresholds (e.g. stalledItemDays, prdUnplannedDays, unownedReadyMaxAgeDays, reviewQueueHours), a number sets one, null restores its default; an unknown key is refused with POLICY_INVALID; bands: {critical, high, medium} score cut-offs for the severity bands (default 75/50/25), replaced as a whole and strictly descending within (0, 100]"
    ),
  }),
  output: actionOutcomeSchema(policyReportSchema),
});

export const systemTool = defineSpecTool("system", [
  healthCheck,
  doctor,
  auditQuery,
  setupReadiness,
  auditSummary,
  policy,
  updatePolicy,
] as const);

export const systemSchema = systemTool.schema;

export type SystemArgs = z.infer<typeof systemSchema>;
