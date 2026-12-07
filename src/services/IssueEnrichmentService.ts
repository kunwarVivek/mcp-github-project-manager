import { generateText, Output } from "ai";
import { z } from "zod";
import { isProjectItem } from "../domain/type-guards";
import { getLogger, type ILogger } from "../infrastructure/logger";
import type { AIServiceFactory } from "./ai/AIServiceFactory";
import type { ProjectManagementService } from "./ProjectManagementService";
import { InputSanitizer } from "./utils/InputSanitizer";

export interface IssueEnrichmentResult {
  issueId: string;
  suggestedLabels: string[];
  suggestedPriority: "critical" | "high" | "medium" | "low";
  suggestedType: "bug" | "feature" | "enhancement" | "documentation" | "task";
  complexity: "simple" | "moderate" | "complex";
  estimatedEffort: string;
  relatedIssues: string[];
  milestone?: string;
  sprint?: string;
  reasoning: string;
}

export class IssueEnrichmentService {
  private readonly logger: ILogger;

  constructor(
    private aiFactory: AIServiceFactory,
    private projectService: ProjectManagementService,
    logger?: ILogger
  ) {
    this.logger = logger ?? getLogger("IssueEnrichmentService");
  }

  async enrichIssue(params: {
    projectId: string;
    issueId: string;
    issueTitle: string;
    issueDescription?: string;
    projectContext?: string;
    existingLabels?: string[];
    milestones?: Array<{ title: string; description: string }>;
  }): Promise<IssueEnrichmentResult> {
    try {
      const issueTitle = InputSanitizer.sanitizeIssueContent(params.issueTitle);
      const issueDescription = params.issueDescription
        ? InputSanitizer.sanitizeIssueContent(params.issueDescription)
        : undefined;

      this.logger.info(`Enriching issue: ${issueTitle}`);

      const model = this.aiFactory.getModel("main") || this.aiFactory.getBestAvailableModel();
      if (!model) {
        throw new Error("AI service is not available");
      }

      const EnrichmentSchema = z.object({
        suggestedLabels: z.array(z.string()),
        suggestedPriority: z.enum(["critical", "high", "medium", "low"]),
        suggestedType: z.enum(["bug", "feature", "enhancement", "documentation", "task"]),
        complexity: z.enum(["simple", "moderate", "complex"]),
        estimatedEffort: z.string(),
        relatedIssues: z.array(z.string()),
        milestone: z.string().optional(),
        sprint: z.string().optional(),
        reasoning: z.string(),
      });

      const result = await generateText({
        model,
        prompt: `You are an expert project manager. Analyze this issue and provide enrichment.\n\nIssue: ${issueTitle}\nDescription: ${issueDescription || "None"}`,
        output: Output.object({ schema: EnrichmentSchema }),
        temperature: 0.5,
        maxOutputTokens: 1000,
      });

      return { issueId: params.issueId, ...result.output };
    } catch (error) {
      this.logger.error(`Failed to enrich issue ${params.issueId}`, error);
      throw error;
    }
  }

  async enrichIssues(params: {
    projectId: string;
    issueIds: string[];
    projectContext?: string;
  }): Promise<IssueEnrichmentResult[]> {
    const results: IssueEnrichmentResult[] = [];
    const items = await this.projectService.linking.listProjectItems({
      projectId: params.projectId,
      limit: 200,
    });

    for (const issueId of params.issueIds) {
      const item = items.find((i) => i.id === issueId);
      if (item) {
        // Project items can carry the linked content's title and body, which
        // the domain ProjectItem type does not declare.
        const details: unknown = item;
        const enrichment = await this.enrichIssue({
          projectId: params.projectId,
          issueId: issueId,
          issueTitle: isProjectItem(details) && details.title ? details.title : "Untitled",
          issueDescription: isProjectItem(details) ? details.content?.body : undefined,
        });
        results.push(enrichment);
      }
    }

    return results;
  }

  /**
   * Write an enrichment to the issue: suggested labels plus the priority as a
   * `priority:<level>` label (the convention `createIssue` uses). Labels are
   * only added, never removed. Returns what actually changed.
   */
  async applyEnrichment(params: {
    projectId: string;
    issueNumber: number;
    enrichment: IssueEnrichmentResult;
    applyLabels?: boolean;
  }): Promise<{ applied: string[]; addedLabels: string[] }> {
    const { enrichment } = params;
    if (params.applyLabels === false) {
      return { applied: [], addedLabels: [] };
    }

    const issue = await this.projectService.issues.getIssue(enrichment.issueId);
    if (!issue) {
      throw new Error(
        `Issue ${enrichment.issueId} (#${params.issueNumber}) not found; enrichment not applied`
      );
    }

    const wanted = [
      ...enrichment.suggestedLabels.map((l) => l.trim()).filter((l) => l.length > 0),
      `priority:${enrichment.suggestedPriority}`,
    ];
    // Replace a stale priority label rather than stacking two.
    const kept = issue.labels.filter(
      (l) => !(l.startsWith("priority:") && l !== `priority:${enrichment.suggestedPriority}`)
    );
    const merged = [...new Set([...kept, ...wanted])];
    const addedLabels = merged.filter((l) => !issue.labels.includes(l));
    const removedLabels = issue.labels.filter((l) => !merged.includes(l));
    if (addedLabels.length === 0 && removedLabels.length === 0) {
      return { applied: [], addedLabels: [] };
    }

    await this.projectService.issues.updateIssue(enrichment.issueId, { labels: merged });
    return { applied: ["labels"], addedLabels };
  }
}
