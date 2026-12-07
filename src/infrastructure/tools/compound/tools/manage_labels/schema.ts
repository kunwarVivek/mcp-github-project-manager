import { z } from "zod";

export const manageLabelsSchema = z
  .object({
    action: z.enum(["create", "list"]).describe("The label operation to perform"),
    // Create
    name: z.string().optional(),
    color: z.string().optional(),
    description: z.string().optional(),
    // List
    limit: z.number().optional(),
  })
  .describe("Manage GitHub Labels — create and list repository labels");

export type ManageLabelsArgs = z.infer<typeof manageLabelsSchema>;
