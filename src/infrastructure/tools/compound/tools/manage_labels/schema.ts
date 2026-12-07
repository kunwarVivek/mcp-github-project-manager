import { z } from "zod";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import { pagingInput } from "../../shared/contract";
import { repoScopeInput } from "../../shared/repo-scope";
import { defineAction, defineSpecTool } from "../../shared/spec";

/** A label as `list` shows it by default (`view: "summary"`). */
export const labelSummarySchema = z.object({
  name: z.string(),
  color: z.string(),
  description: z.string(),
});

const labelDetailSchema = labelSummarySchema.extend({ id: z.number().int() });

const listLabels = defineAction({
  name: "list",
  effect: "read",
  summary: "List the repository's labels, one page at a time (name, color, description)",
  input: z.strictObject({
    ...repoScopeInput,
    ...pagingInput({ defaultLimit: 100, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([labelSummarySchema, labelDetailSchema])),
});

const createLabel = defineAction({
  name: "create",
  effect: "write",
  summary: "Create a label in the repository and return it",
  input: z.strictObject({
    name: z.string().min(1).max(50).describe("Label name (max 50 characters)"),
    color: z
      .string()
      .regex(/^#?[0-9a-fA-F]{6}$/, "must be a 6-digit hex color such as 'ff0000'")
      .optional()
      .describe("Hex color, with or without '#'; defaults to ededed"),
    description: z.string().max(100).optional().describe("Short description (max 100 characters)"),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(labelDetailSchema),
});

export const manageLabelsTool = defineSpecTool("manage_labels", [listLabels, createLabel] as const);

export const manageLabelsSchema = manageLabelsTool.schema;

export type ManageLabelsArgs = z.infer<typeof manageLabelsSchema>;
