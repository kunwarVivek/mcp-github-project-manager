import { z } from "zod";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import { pagingInput } from "../../shared/contract";
import { defineAction, defineSpecTool } from "../../shared/spec";

const projectId = z.string().min(1).describe("Project node ID (PVT_…)");
const day = (what: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be a date such as 2026-01-15")
    .describe(what);

const statusSchema = z.enum(["ON_TRACK", "AT_RISK", "OFF_TRACK", "COMPLETE", "INACTIVE"]);

/** A status update as `list` shows it by default: the verdict and the first lines of the body. */
export const statusUpdateSummarySchema = z.object({
  id: z.string(),
  status: statusSchema.nullable(),
  createdAt: z.string(),
  creator: z.string(),
  startDate: z.string().nullable(),
  targetDate: z.string().nullable(),
  excerpt: z.string(),
});

export const statusUpdateSchema = z.object({
  id: z.string(),
  body: z.string(),
  bodyHTML: z.string(),
  status: statusSchema.nullable(),
  startDate: z.string().nullable(),
  targetDate: z.string().nullable(),
  createdAt: z.string(),
  creator: z.object({ login: z.string() }),
});

const create = defineAction({
  name: "create",
  effect: "write",
  summary:
    "Post a status update (ON_TRACK / AT_RISK / …, markdown body, optional dates) on the project and return it",
  input: z.strictObject({
    projectId,
    body: z.string().min(1).describe("Status update text; markdown"),
    status: statusSchema.optional().describe("Verdict shown on the project; omit for none"),
    startDate: day("First day the update covers").optional(),
    targetDate: day("Date the project is expected to land").optional(),
  }),
  output: actionOutcomeSchema(statusUpdateSchema),
});

const list = defineAction({
  name: "list",
  effect: "read",
  summary:
    "List the project's status updates newest first, one page at a time (status, dates, author, body excerpt)",
  input: z.strictObject({ projectId, ...pagingInput({ defaultLimit: 10, maxLimit: 100 }) }),
  output: listResultSchema(z.union([statusUpdateSummarySchema, statusUpdateSchema])),
});

const get = defineAction({
  name: "get",
  effect: "read",
  summary:
    "Get one status update with its full body; an unknown ID is ok:false STATUS_UPDATE_NOT_FOUND",
  input: z.strictObject({
    statusUpdateId: z
      .string()
      .min(1)
      .describe("Status update node ID (PVTSU_…), from `list` or `create`"),
  }),
  output: actionOutcomeSchema(statusUpdateSchema),
});

export const manageStatusUpdatesTool = defineSpecTool("manage_status_updates", [
  create,
  list,
  get,
] as const);

export const manageStatusUpdatesSchema = manageStatusUpdatesTool.schema;

export type ManageStatusUpdatesArgs = z.infer<typeof manageStatusUpdatesSchema>;
