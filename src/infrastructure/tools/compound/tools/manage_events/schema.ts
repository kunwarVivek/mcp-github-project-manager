import { z } from "zod";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import { ResourceType } from "../../../../../domain/resource-types";
import { pagingInput } from "../../shared/contract";
import { defineAction, defineSpecTool } from "../../shared/spec";

const resourceType = z
  .enum(ResourceType)
  .optional()
  .describe("Only events about this resource type, e.g. issue, pull_request, milestone");
const resourceId = z.string().min(1).optional().describe("Only events about this resource id");
const eventType = z
  .enum(["created", "updated", "deleted", "closed", "reopened"])
  .optional()
  .describe("Only events with this lifecycle");
const kind = z
  .string()
  .min(1)
  .optional()
  .describe("Only this fine-grained kind, e.g. issues.labeled, insight.raised, mutation.completed");

/** An event as the list actions show it by default (`view: "summary"`). */
export const eventSummarySchema = z.object({
  id: z.string(),
  type: z.string(),
  time: z.string(),
  subject: z.string(),
  resourceType: z.string(),
  resourceId: z.string(),
  action: z.string(),
});

/** A CloudEvents 1.0 envelope (`view: "detail"`). */
const cloudEventSchema = z.object({
  specversion: z.literal("1.0"),
  id: z.string(),
  source: z.string(),
  type: z.string(),
  time: z.string(),
  subject: z.string(),
  datacontenttype: z.literal("application/json"),
  data: z.object({
    resourceType: z.string(),
    resourceId: z.string(),
    action: z.string(),
    resource: z.unknown(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }),
});

/** One subscription filter; shared with `POST /events/subscribe`. */
export const subscriptionFilterSchema = z.strictObject({
  resourceType,
  eventType,
  kind,
  resourceId,
  source: z.enum(["github", "api", "system"]).optional(),
  tags: z.array(z.string()).optional(),
});

/** The subscribe request body; shared with `POST /events/subscribe`. */
export const subscribeInputSchema = z.strictObject({
  clientId: z.string().min(1).describe("Stable id of the subscribing client"),
  filters: z
    .array(subscriptionFilterSchema)
    .default([])
    .describe("Match any of these filters; none = every event"),
  transport: z
    .enum(["sse", "internal"])
    .default("sse")
    .describe(
      "How events are delivered: sse = the client's GET /events/stream connection with this clientId; internal = in-process cache invalidation only"
    ),
  expiresAt: z.iso.datetime({ offset: true }).optional().describe("When the subscription ends"),
});

const subscribe = defineAction({
  name: "subscribe",
  effect: "write",
  summary:
    "Register a subscription that receives matching events over SSE (default; the client connects to GET /events/stream with the same clientId) or internally, and return its id",
  input: subscribeInputSchema,
  output: actionOutcomeSchema(
    z.object({ subscriptionId: z.string(), clientId: z.string(), transport: z.string() })
  ),
});

const getRecent = defineAction({
  name: "get_recent",
  effect: "read",
  summary:
    "List the most recent events (webhook, server mutations, insights), newest first, one page at a time",
  input: z.strictObject({
    resourceType,
    resourceId,
    eventType,
    kind,
    ...pagingInput({ defaultLimit: 50, maxLimit: 1000 }),
  }),
  output: listResultSchema(z.union([eventSummarySchema, cloudEventSchema])),
});

const replay = defineAction({
  name: "replay",
  effect: "read",
  summary:
    "List every event since a timestamp, newest first, one page at a time; page to the end and reverse to replay in order",
  input: z.strictObject({
    fromTimestamp: z.iso.datetime({ offset: true }).describe("Inclusive start, ISO-8601"),
    toTimestamp: z.iso.datetime({ offset: true }).optional().describe("Inclusive end, ISO-8601"),
    resourceType,
    resourceId,
    kind,
    ...pagingInput({ defaultLimit: 100, maxLimit: 1000 }),
  }),
  output: listResultSchema(z.union([eventSummarySchema, cloudEventSchema])),
});

export const manageEventsTool = defineSpecTool("manage_events", [
  subscribe,
  getRecent,
  replay,
] as const);

export const manageEventsSchema = manageEventsTool.schema;

export type ManageEventsArgs = z.infer<typeof manageEventsSchema>;
