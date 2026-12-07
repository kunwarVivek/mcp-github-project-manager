import { generateText, Output } from "ai";
import { z } from "zod";
import { getLogger, type ILogger } from "../infrastructure/logger";
import type { AIServiceFactory } from "./ai/AIServiceFactory";
import type { ProjectManagementService } from "./ProjectManagementService";
import { InputSanitizer } from "./utils/InputSanitizer";

export interface TriageResult {
  issueId: string;
  issueTitle: string;
  classification: {
    category: string;
    priority: string;
    severity?: string;
    actionable: boolean;
  };
  actions: Array<{
    type: string;
    description: string;
    value: string;
    applied: boolean;
  }>;
  reasoning: string;
}

export class IssueTriagingService {
  private readonly logger: ILogger;

  constructor(
    private aiFactory: AIServiceFactory,
    private projectService: ProjectManagementService,
    logger?: ILogger
  ) {
    this.logger = logger ?? getLogger("IssueTriagingService");
  }

  async triageIssue(params: {
    projectId: string;
    issueId: string;
    issueNumber: number;
    issueTitle: string;
    issueDescription?: string;
    issueLabels?: string[];
    projectContext?: string;
    autoApply?: boolean;
  }): Promise<TriageResult> {
    try {
      const issueTitle = InputSanitizer.sanitizeIssueContent(params.issueTitle);
      const issueDescription = params.issueDescription
        ? InputSanitizer.sanitizeIssueContent(params.issueDescription)
        : undefined;

      const model = this.aiFactory.getModel("main") || this.aiFactory.getBestAvailableModel();
      if (!model) {
        throw new Error("AI service is not available");
      }

      const TriageSchema = z.object({
        classification: z.object({
          category: z.string(),
          priority: z.string(),
          severity: z.string().optional(),
          actionable: z.boolean(),
        }),
        actions: z.array(
          z.object({
            type: z.string(),
            description: z.string(),
            value: z.string(),
          })
        ),
        reasoning: z.string(),
      });

      const result = await generateText({
        model,
        prompt: `Triage this issue.\n\nIssue Title: ${issueTitle}${issueDescription ? `\nDescription: ${issueDescription}` : ""}${params.issueLabels?.length ? `\nExisting Labels: ${params.issueLabels.join(", ")}` : ""}${params.projectContext ? `\nProject Context: ${params.projectContext}` : ""}`,
        output: Output.object({ schema: TriageSchema }),
        temperature: 0.5,
        maxOutputTokens: 1000,
      });

      const triage = result.output;

      return {
        issueId: params.issueId,
        issueTitle,
        classification: triage.classification,
        actions: triage.actions.map((a) => ({ ...a, applied: false })),
        reasoning: triage.reasoning,
      };
    } catch (error) {
      this.logger.error(`Failed to triage issue`, error);
      throw error;
    }
  }

  async triageAllIssues(params: {
    projectId: string;
    onlyUntriaged?: boolean;
    autoApply?: boolean;
    projectContext?: string;
  }): Promise<{ triaged: number; results: TriageResult[] }> {
    const results: TriageResult[] = [];
    // Scope to the project: only issues that are items of `projectId` are triaged.
    const projectItems = await this.projectService.linking.listProjectItems({
      projectId: params.projectId,
      limit: 200,
    });
    const projectIssueIds = new Set(
      projectItems.filter((item) => item.contentId).map((item) => item.contentId)
    );
    const openIssues = await this.projectService.issues.listIssues({
      status: "open",
      limit: 1000,
    });
    const issues = openIssues.filter((issue) => projectIssueIds.has(issue.id));

    const candidates = params.onlyUntriaged
      ? issues.filter((issue) => !issue.labels.includes("triaged"))
      : issues;

    for (const issue of candidates) {
      try {
        const triageResult = await this.triageIssue({
          projectId: params.projectId,
          issueId: issue.id,
          issueNumber: issue.number,
          issueTitle: issue.title,
          issueDescription: issue.description,
          issueLabels: issue.labels,
          projectContext: params.projectContext,
          autoApply: params.autoApply,
        });

        if (params.autoApply && triageResult.actions.length > 0) {
          for (const action of triageResult.actions) {
            try {
              if (action.type === "label") {
                const updatedLabels = [...new Set([...issue.labels, action.value])];
                await this.projectService.issues.updateIssue(issue.id, { labels: updatedLabels });
                action.applied = true;
              } else if (action.type === "assignee") {
                const updatedAssignees = [...new Set([...issue.assignees, action.value])];
                await this.projectService.issues.updateIssue(issue.id, {
                  assignees: updatedAssignees,
                });
                action.applied = true;
              } else if (action.type === "status") {
                await this.projectService.issues.updateIssue(issue.id, { status: action.value });
                action.applied = true;
              }
            } catch (applyError) {
              this.logger.error(
                `Failed to apply action '${action.type}' for issue ${issue.id}`,
                applyError
              );
            }
          }
        }

        // Writes (the `triaged` marker and the audit comment) happen only
        // when the caller asked to apply; a plain triage is read-only.
        if (params.autoApply) {
          const appliedActions = triageResult.actions.filter((a) => a.applied);
          // Label actions applied above changed the issue's labels; keep them
          // when adding the marker instead of overwriting with the stale list.
          const appliedLabels = appliedActions
            .filter((a) => a.type === "label")
            .map((a) => a.value);
          const labelsWithTriaged = [...new Set([...issue.labels, ...appliedLabels, "triaged"])];
          await this.projectService.issues
            .updateIssue(issue.id, { labels: labelsWithTriaged })
            .catch((err) => {
              this.logger.warn(`Could not add 'triaged' label to issue #${issue.number}`, err);
            });

          const actionSummary =
            appliedActions.length > 0
              ? `\n\n**Actions applied:**\n${appliedActions.map((a) => `- ${a.type}: ${a.value}`).join("\n")}`
              : "";
          await this.projectService.issues
            .createIssueComment({
              issueNumber: issue.number,
              body: `<!-- auto-triage -->\n## Auto-Triage Result\n\n**Classification:** ${triageResult.classification.category} (${triageResult.classification.priority})\n**Reasoning:** ${triageResult.reasoning}${actionSummary}`,
            })
            .catch((err) => {
              this.logger.warn(`Could not post triage comment on issue #${issue.number}`, err);
            });
        }

        results.push(triageResult);
      } catch (error) {
        this.logger.error(`Failed to triage issue ${issue.id}`, error);
      }
    }

    return { triaged: results.length, results };
  }
}
