import { z } from "zod";
import { actionOutcomeSchema } from "../../../../../domain/contract";
import { AIResponseMetaSchema } from "../../../../../services/ai/context/response-meta";
import { MAX_BULK_ENRICH } from "../../../../../services/IssueEnrichmentService";
import { agentIdInput, applyInput } from "../../shared/ai";
import { repoScopeInput } from "../../shared/repo-scope";
import { defineAction, defineSpecTool } from "../../shared/spec";

/** Every analysis result carries the grounded-AI `meta` (ADR-013); the rest of the shape is the analysis. */
const analysisSchema = z.looseObject({ meta: AIResponseMetaSchema });

const writeOutcomeSchema = actionOutcomeSchema(z.looseObject({}));

const projectId = z.string().min(1).describe("GitHub Project (v2) node id");
const issueRef = z
  .string()
  .min(1)
  .describe("The issue to read and update: its number (e.g. '42') or node id");
const projectContext = z
  .string()
  .optional()
  .describe("Extra context about the project that the model should respect");

/**
 * Most candidate issues (or labels) one call may pass or load: each is embedded
 * and sent to the model, so the cost is proportional to this cap.
 */
export const MAX_CANDIDATE_ISSUES = 200;

const labelSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  color: z.string().optional(),
});

const enrichIssue = defineAction({
  name: "enrich_issue",
  effect: "write",
  summary:
    "Propose (or with apply: true write) labels and a priority for one issue, grounded on its real record, the label catalog, backlog and sprint",
  input: z.strictObject({
    projectId,
    issueId: issueRef,
    issueTitle: z.string().optional().describe("Used only when the issue itself cannot be read"),
    issueDescription: z
      .string()
      .optional()
      .describe("Used only when the issue itself cannot be read"),
    projectContext,
    ...repoScopeInput,
    ...applyInput,
    ...agentIdInput,
  }),
  output: writeOutcomeSchema,
});

const enrichIssueSections = defineAction({
  name: "enrich_issue_sections",
  effect: "read",
  summary:
    "Turn a rough issue title and description into structured sections (nothing is written; a template stands in without an AI key)",
  input: z.strictObject({
    issueTitle: z.string().min(1),
    issueDescription: z.string().optional(),
    projectContext,
    repositoryLabels: z
      .array(z.string().min(1))
      .max(MAX_CANDIDATE_ISSUES)
      .optional()
      .describe("Label names the suggestions may use"),
    ...repoScopeInput,
    ...agentIdInput,
  }),
  output: analysisSchema,
});

const enrichBulk = defineAction({
  name: "enrich_bulk",
  effect: "write",
  summary:
    "Propose (or with apply: true write) labels for several project items; each item that fails is reported with its reason",
  input: z.strictObject({
    projectId,
    issueIds: z
      .array(z.string().min(1))
      .min(1)
      .max(MAX_BULK_ENRICH)
      .describe(`Project item ids to enrich (at most ${MAX_BULK_ENRICH} per call)`),
    projectContext,
    ...repoScopeInput,
    ...applyInput,
    ...agentIdInput,
  }),
  output: writeOutcomeSchema,
});

const triageIssue = defineAction({
  name: "triage_issue",
  effect: "write",
  summary:
    "Classify one issue and propose (or with apply: true write) its labels, assignees, status and an audit comment",
  input: z.strictObject({
    projectId,
    issueId: issueRef,
    issueNumber: z.number().int().positive().describe("The issue number"),
    issueTitle: z.string().min(1),
    issueDescription: z.string().optional(),
    projectContext,
    ...repoScopeInput,
    ...applyInput,
    ...agentIdInput,
  }),
  output: writeOutcomeSchema,
});

const triageAll = defineAction({
  name: "triage_all",
  effect: "write",
  summary:
    "Triage the open issues of a project (a bounded batch) and propose or, with apply: true, write the results",
  input: z.strictObject({
    projectId,
    onlyUntriaged: z
      .boolean()
      .optional()
      .describe("Only issues that do not yet carry the 'triaged' label"),
    projectContext,
    ...repoScopeInput,
    ...applyInput,
    ...agentIdInput,
  }),
  output: writeOutcomeSchema,
});

const suggestLabels = defineAction({
  name: "suggest_labels",
  effect: "read",
  summary:
    "Suggest labels for an issue from the repository's label list, grouped by confidence (a keyword match stands in without an AI key)",
  input: z.strictObject({
    issueTitle: z.string().min(1),
    issueDescription: z.string().optional(),
    existingLabels: z
      .array(labelSchema)
      .min(1)
      .max(MAX_CANDIDATE_ISSUES)
      .optional()
      .describe("The labels to choose from; the repository's own label list when omitted"),
    issueHistory: z
      .array(z.object({ labels: z.array(z.string()), title: z.string() }))
      .max(50)
      .optional()
      .describe("Previously labelled issues, as examples"),
    config: z
      .object({
        preferExisting: z.boolean().optional(),
        maxSuggestions: z.number().int().positive().optional(),
        includeNewProposals: z.boolean().optional(),
      })
      .optional(),
    ...repoScopeInput,
    ...agentIdInput,
  }),
  output: analysisSchema,
});

const detectDuplicates = defineAction({
  name: "detect_duplicates",
  effect: "read",
  summary:
    "Find likely duplicates of an issue in confidence tiers (nothing is written): among the issues you pass, or among the repository's most recent issues when you pass none",
  input: z.strictObject({
    issueTitle: z.string().min(1),
    issueDescription: z.string().optional(),
    existingIssues: z
      .array(
        z.object({
          id: z.string(),
          number: z.number().int(),
          title: z.string(),
          body: z.string(),
          state: z.enum(["open", "closed"]),
          labels: z.array(z.string()).optional(),
          createdAt: z.string().optional(),
        })
      )
      .max(MAX_CANDIDATE_ISSUES)
      .optional()
      .describe(
        `Candidate issues to compare against (at most ${MAX_CANDIDATE_ISSUES}); the repository's ${MAX_CANDIDATE_ISSUES} most recent issues when omitted`
      ),
    thresholds: z
      .object({
        high: z.number().min(0).max(1).optional(),
        medium: z.number().min(0).max(1).optional(),
      })
      .optional(),
    maxResults: z.number().int().positive().optional(),
    ...repoScopeInput,
    ...agentIdInput,
  }),
  output: analysisSchema,
});

const findRelated = defineAction({
  name: "find_related",
  effect: "read",
  summary:
    "Find issues related to one issue by similarity, dependency and shared labels among the issues you pass, or among the repository's most recent issues when you pass none",
  input: z.strictObject({
    issueId: z.string().min(1),
    issueTitle: z.string().min(1),
    issueDescription: z.string().optional(),
    issueLabels: z.array(z.string()).optional(),
    repositoryIssues: z
      .array(
        z.object({
          id: z.string(),
          number: z.number().int(),
          title: z.string(),
          body: z.string(),
          labels: z.array(z.string()),
          state: z.enum(["open", "closed"]),
          createdAt: z.string().optional(),
        })
      )
      .max(MAX_CANDIDATE_ISSUES)
      .optional()
      .describe(
        `Candidate issues to compare against (at most ${MAX_CANDIDATE_ISSUES}); the repository's ${MAX_CANDIDATE_ISSUES} most recent issues when omitted`
      ),
    relationConfig: z
      .object({
        includeSemanticSimilarity: z.boolean().optional(),
        includeDependencies: z.boolean().optional(),
        includeComponentGrouping: z.boolean().optional(),
      })
      .optional(),
    ...repoScopeInput,
    ...agentIdInput,
  }),
  output: analysisSchema,
});

export const aiAnalyzeTool = defineSpecTool("ai_analyze", [
  enrichIssue,
  enrichIssueSections,
  enrichBulk,
  triageIssue,
  triageAll,
  suggestLabels,
  detectDuplicates,
  findRelated,
] as const);

export const aiAnalyzeSchema = aiAnalyzeTool.schema;

export type AiAnalyzeArgs = z.infer<typeof aiAnalyzeSchema>;
