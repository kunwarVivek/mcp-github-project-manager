import { z } from "zod";
import { listResultSchema } from "../../../../../domain/contract";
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

const healthCheck = defineAction({
  name: "health_check",
  effect: "read",
  summary: "Report whether GitHub, the AI providers and the cache are reachable, with rate limits",
  input: z.strictObject({}),
});

const doctor = defineAction({
  name: "doctor",
  effect: "read",
  summary:
    "Check credentials, scopes, rate limits, agent fields, registry, events, storage, AI and policy; each finding carries its fix",
  input: z.strictObject({
    projectId: projectId
      .optional()
      .describe("Project whose agent fields to verify; omitted = the check is skipped"),
  }),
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

const policy = defineAction({
  name: "policy",
  effect: "read",
  summary:
    "Show what the server refuses (read-only mode, deny-list) and the stale-agent thresholds in force",
  input: z.strictObject({}),
});

export const systemTool = defineSpecTool("system", [
  healthCheck,
  doctor,
  auditQuery,
  policy,
] as const);

export const systemSchema = systemTool.schema;

export type SystemArgs = z.infer<typeof systemSchema>;
