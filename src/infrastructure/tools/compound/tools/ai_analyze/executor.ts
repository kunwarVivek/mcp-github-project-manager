import type { ActionOutcome } from "../../../../../domain/contract";
import { countOf } from "../../../../../domain/text";
import { AIServiceFactory } from "../../../../../services/ai/AIServiceFactory";
import type { ChangeSet } from "../../../../../services/ai/context/change-set";
import { DuplicateDetectionService } from "../../../../../services/ai/DuplicateDetectionService";
import { IssueEnrichmentAIService } from "../../../../../services/ai/IssueEnrichmentAIService";
import { LabelSuggestionService } from "../../../../../services/ai/LabelSuggestionService";
import { RelatedIssueLinkingService } from "../../../../../services/ai/RelatedIssueLinkingService";
import { IssueEnrichmentService } from "../../../../../services/IssueEnrichmentService";
import { IssueTriagingService } from "../../../../../services/IssueTriagingService";
import { guarded, requireAIModel, writeOutcome } from "../../shared/ai";
import { nextAction } from "../../shared/contract";
import { unknownAction } from "../../shared/errors";
import { repoScopeOf } from "../../shared/repo-scope";
import { memoOnPMS } from "../../shared/services";
import { type AiAnalyzeArgs, aiAnalyzeTool } from "./schema";

const getEnrichmentService = memoOnPMS(
  (pms) => new IssueEnrichmentService(AIServiceFactory.getInstance(), pms)
);

const getTriagingService = memoOnPMS(
  (pms) => new IssueTriagingService(AIServiceFactory.getInstance(), pms)
);

/** Whether any change set did its job: nothing failed, or at least one write landed. */
const anySucceeded = (sets: ChangeSet[]): boolean =>
  sets.some((set) => set.failures.length === 0 || set.applied.length > 0);

const hasProposals = (sets: ChangeSet[]): boolean => sets.some((set) => set.proposed.length > 0);

export async function executeAiAnalyze(args: AiAnalyzeArgs): Promise<unknown> {
  switch (args.action) {
    case "enrich_issue":
      return guarded(`issue:${args.issueId}`, async (): Promise<ActionOutcome> => {
        requireAIModel();
        const applied = args.apply === true;
        const enrichment = await getEnrichmentService(repoScopeOf(args)).enrichIssue({
          projectId: args.projectId,
          issueId: args.issueId,
          issueTitle: args.issueTitle,
          issueDescription: args.issueDescription,
          projectContext: args.projectContext,
          apply: args.apply,
        });
        const sets = [enrichment.changes];
        return writeOutcome({
          data: enrichment,
          changes: sets,
          succeeded: anySucceeded(sets),
          applied,
          nextActions:
            !applied && hasProposals(sets)
              ? [
                  nextAction(
                    aiAnalyzeTool,
                    { ...args, apply: true },
                    `Write the proposed label changes to issue ${args.issueId}`
                  ),
                ]
              : [],
        });
      });

    case "enrich_issue_sections":
      return guarded(args.action, () =>
        new IssueEnrichmentAIService().enrichIssue({
          issueTitle: args.issueTitle,
          issueDescription: args.issueDescription ?? "",
          projectContext: args.projectContext,
          repositoryLabels: args.repositoryLabels,
        })
      );

    case "enrich_bulk":
      return guarded(`project:${args.projectId}`, async (): Promise<ActionOutcome> => {
        requireAIModel();
        const applied = args.apply === true;
        const { failures, ...bulk } = await getEnrichmentService(repoScopeOf(args)).enrichIssues({
          projectId: args.projectId,
          issueIds: args.issueIds,
          projectContext: args.projectContext,
          apply: args.apply,
        });
        const sets = bulk.enrichments.map((e) => e.changes);
        return writeOutcome({
          data: { mode: applied ? "applied" : "preview", ...bulk },
          changes: sets,
          failures,
          succeeded: anySucceeded(sets),
          applied,
          nextActions:
            !applied && hasProposals(sets)
              ? [
                  nextAction(
                    aiAnalyzeTool,
                    { ...args, apply: true },
                    "Write the proposed label changes to these items' issues"
                  ),
                ]
              : [],
        });
      });

    case "triage_issue":
      return guarded(`issue:${args.issueId}`, async (): Promise<ActionOutcome> => {
        requireAIModel();
        const applied = args.apply === true;
        const triage = await getTriagingService(repoScopeOf(args)).triageIssue({
          projectId: args.projectId,
          issueId: args.issueId,
          issueNumber: args.issueNumber,
          issueTitle: args.issueTitle,
          issueDescription: args.issueDescription,
          projectContext: args.projectContext,
          apply: args.apply,
        });
        const sets = [triage.changes];
        return writeOutcome({
          data: triage,
          changes: sets,
          succeeded: anySucceeded(sets),
          applied,
          nextActions:
            !applied && hasProposals(sets)
              ? [
                  nextAction(
                    aiAnalyzeTool,
                    { ...args, apply: true },
                    `Write the triage of issue #${args.issueNumber} (labels, assignees, status, audit comment)`
                  ),
                ]
              : [],
        });
      });

    case "triage_all":
      return guarded(`project:${args.projectId}`, async (): Promise<ActionOutcome> => {
        requireAIModel();
        const applied = args.apply === true;
        const { failures, ...batch } = await getTriagingService(repoScopeOf(args)).triageAllIssues({
          projectId: args.projectId,
          onlyUntriaged: args.onlyUntriaged,
          apply: args.apply,
          projectContext: args.projectContext,
        });
        const sets = batch.results.map((r) => r.changes);
        return writeOutcome({
          data: batch,
          changes: sets,
          failures,
          succeeded: anySucceeded(sets),
          applied,
          nextActions:
            !applied && hasProposals(sets)
              ? [
                  nextAction(
                    aiAnalyzeTool,
                    { ...args, apply: true },
                    `Write the triage of these ${countOf(batch.triaged, "issue")}`
                  ),
                ]
              : [],
        });
      });

    case "suggest_labels":
      return guarded(args.action, () =>
        new LabelSuggestionService(undefined, args.config).suggestLabels({
          issueTitle: args.issueTitle,
          issueDescription: args.issueDescription ?? "",
          existingLabels: args.existingLabels,
          issueHistory: args.issueHistory,
        })
      );

    case "detect_duplicates":
      return guarded(args.action, () =>
        new DuplicateDetectionService(args.thresholds).detectDuplicates({
          issueTitle: args.issueTitle,
          issueDescription: args.issueDescription ?? "",
          existingIssues: args.existingIssues.map((issue) => ({
            ...issue,
            labels: [],
            createdAt: new Date().toISOString(),
          })),
          maxResults: args.maxResults,
        })
      );

    case "find_related":
      return guarded(args.action, () =>
        new RelatedIssueLinkingService(undefined, args.relationConfig).findRelatedIssues({
          issueId: args.issueId,
          issueTitle: args.issueTitle,
          issueDescription: args.issueDescription ?? "",
          issueLabels: args.issueLabels,
          repositoryIssues: args.repositoryIssues.map((issue) => ({
            ...issue,
            createdAt: new Date().toISOString(),
          })),
        })
      );

    default:
      return unknownAction("ai_analyze", (args as { action: string }).action);
  }
}
