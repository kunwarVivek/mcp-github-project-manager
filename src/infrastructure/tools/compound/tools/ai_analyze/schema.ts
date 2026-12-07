import { z } from "zod";

export const aiAnalyzeSchema = z
  .object({
    /**
     * Agent this call is made on behalf of. When present, the server debits
     * the tokens it spends to that agent's budget. Optional: these tools are
     * also called directly by humans, where there is nothing to debit.
     */
    agentId: z.string().optional(),
    action: z
      .enum([
        "enrich_issue",
        "enrich_issue_sections",
        "enrich_bulk",
        "triage_issue",
        "triage_all",
        "suggest_labels",
        "detect_duplicates",
        "find_related",
      ])
      .describe("The AI analysis operation to perform"),
    // Common AI enrichment/triage (from ai-automation-tool-schemas)
    projectId: z.string().optional(),
    issueId: z.string().optional(),
    issueNumber: z.number().optional(),
    issueTitle: z.string().optional(),
    issueDescription: z.string().optional(),
    projectContext: z.string().optional(),
    apply: z
      .boolean()
      .optional()
      .describe(
        "enrich_issue, enrich_bulk, triage_issue, triage_all: perform the proposed GitHub writes. Omitted = preview only (nothing is written)."
      ),
    // Enrich bulk
    issueIds: z.array(z.string()).optional(),
    // Triage all
    onlyUntriaged: z.boolean().optional(),
    // Suggest labels (from issue-intelligence-schemas)
    existingLabels: z
      .array(
        z.object({
          name: z.string(),
          description: z.string().optional(),
          color: z.string().optional(),
        })
      )
      .optional(),
    issueHistory: z
      .array(
        z.object({
          labels: z.array(z.string()),
          title: z.string(),
        })
      )
      .optional(),
    config: z
      .object({
        preferExisting: z.boolean().optional(),
        maxSuggestions: z.number().optional(),
        includeNewProposals: z.boolean().optional(),
      })
      .optional(),
    repositoryLabels: z
      .array(
        z.object({
          name: z.string(),
          description: z.string().optional(),
          color: z.string().optional(),
        })
      )
      .optional(),
    // Detect duplicates
    existingIssues: z
      .array(
        z.object({
          id: z.string(),
          number: z.number(),
          title: z.string(),
          body: z.string(),
          state: z.enum(["open", "closed"]),
        })
      )
      .optional(),
    thresholds: z
      .object({
        high: z.number().optional(),
        medium: z.number().optional(),
      })
      .optional(),
    maxResults: z.number().optional(),
    // Find related
    issueLabels: z.array(z.string()).optional(),
    repositoryIssues: z
      .array(
        z.object({
          id: z.string(),
          number: z.number(),
          title: z.string(),
          body: z.string(),
          labels: z.array(z.string()),
          state: z.enum(["open", "closed"]),
        })
      )
      .optional(),
    relationConfig: z
      .object({
        includeSemanticSimilarity: z.boolean().optional(),
        includeDependencies: z.boolean().optional(),
        includeComponentGrouping: z.boolean().optional(),
      })
      .optional(),
  })
  .describe(
    "AI Analysis — issue enrichment, triage, label suggestion, duplicate detection, related issues"
  );

export type AiAnalyzeArgs = z.infer<typeof aiAnalyzeSchema>;
