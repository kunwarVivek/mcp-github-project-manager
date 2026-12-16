import type { ActionOutcome } from "../../../../../domain/contract";
import type { IssueInput } from "../../../../../domain/issue-intelligence-types";
import { ResourceStatus } from "../../../../../domain/resource-types";
import { countOf } from "../../../../../domain/text";
import type { Issue } from "../../../../../domain/types";
import { AIServiceFactory } from "../../../../../services/ai/AIServiceFactory";
import { AIContextLoader } from "../../../../../services/ai/context/AIContextLoader";
import type { ChangeSet } from "../../../../../services/ai/context/change-set";
import type {
  AIResponseMeta,
  GroundingSource,
} from "../../../../../services/ai/context/response-meta";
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
import { getPMS, memoOnPMS } from "../../shared/services";
import { type AiAnalyzeArgs, aiAnalyzeTool, MAX_CANDIDATE_ISSUES } from "./schema";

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

const toIssueInput = (issue: Issue): IssueInput => ({
  id: String(issue.id),
  number: issue.number,
  title: issue.title,
  body: issue.description ?? "",
  labels: issue.labels,
  state:
    issue.status === ResourceStatus.CLOSED || issue.status === ResourceStatus.COMPLETED
      ? "closed"
      : "open",
  createdAt: issue.createdAt,
  updatedAt: issue.updatedAt,
});

/**
 * The issues to compare against: the caller's, or (when it passes none) the
 * repository's most recent {@link MAX_CANDIDATE_ISSUES}, real labels and
 * timestamps included. `grounding` says what was loaded, so the result's
 * `meta.groundedOn` is exact.
 */
async function candidateIssues(
  scope: ReturnType<typeof repoScopeOf>,
  supplied: IssueInput[] | undefined
): Promise<{ issues: IssueInput[]; grounding?: GroundingSource }> {
  if (supplied) return { issues: supplied };
  const page = await getPMS(scope).issues.listIssuesPage({
    status: "all",
    limit: MAX_CANDIDATE_ISSUES,
  });
  return {
    issues: page.issues.map(toIssueInput),
    grounding: {
      source: "issues",
      ref: `repository issues (newest ${MAX_CANDIDATE_ISSUES})`,
      items: page.issues.length,
      truncated: page.truncated,
    },
  };
}

function withGrounding<T extends { meta: AIResponseMeta }>(
  result: T,
  grounding: GroundingSource | undefined
): T {
  return grounding
    ? { ...result, meta: { ...result.meta, groundedOn: [...result.meta.groundedOn, grounding] } }
    : result;
}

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
        new IssueEnrichmentAIService(
          undefined,
          undefined,
          new AIContextLoader(getPMS(repoScopeOf(args)))
        ).enrichIssue({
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
        new LabelSuggestionService(
          undefined,
          args.config,
          new AIContextLoader(getPMS(repoScopeOf(args)))
        ).suggestLabels({
          issueTitle: args.issueTitle,
          issueDescription: args.issueDescription ?? "",
          existingLabels: args.existingLabels,
          issueHistory: args.issueHistory,
        })
      );

    case "detect_duplicates":
      return guarded(args.action, async () => {
        const { issues, grounding } = await candidateIssues(
          repoScopeOf(args),
          args.existingIssues?.map((issue) => ({
            ...issue,
            labels: issue.labels ?? [],
            createdAt: issue.createdAt ?? "",
          }))
        );
        return withGrounding(
          await new DuplicateDetectionService(args.thresholds).detectDuplicates({
            issueTitle: args.issueTitle,
            issueDescription: args.issueDescription ?? "",
            existingIssues: issues,
            maxResults: args.maxResults,
          }),
          grounding
        );
      });

    case "find_related":
      return guarded(args.action, async () => {
        const { issues, grounding } = await candidateIssues(
          repoScopeOf(args),
          args.repositoryIssues?.map((issue) => ({ ...issue, createdAt: issue.createdAt ?? "" }))
        );
        return withGrounding(
          await new RelatedIssueLinkingService(undefined, args.relationConfig).findRelatedIssues({
            issueId: args.issueId,
            issueTitle: args.issueTitle,
            issueDescription: args.issueDescription ?? "",
            issueLabels: args.issueLabels,
            repositoryIssues: issues,
          }),
          grounding
        );
      });

    default:
      return unknownAction("ai_analyze", (args as { action: string }).action);
  }
}
