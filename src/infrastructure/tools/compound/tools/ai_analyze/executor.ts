import { AIServiceFactory } from "../../../../../services/ai/AIServiceFactory";
import { IssueEnrichmentService } from "../../../../../services/IssueEnrichmentService";
import { IssueTriagingService } from "../../../../../services/IssueTriagingService";
import {
  executeDetectDuplicates,
  executeEnrichIssue,
  executeFindRelatedIssues,
  executeSuggestLabels,
} from "../../../issue-intelligence-tools";
import { unknownAction } from "../../shared/errors";
import { route } from "../../shared/routing";
import { getPMS, memoOnPMS } from "../../shared/services";
import type { AiAnalyzeArgs } from "./schema";

const getEnrichmentService = memoOnPMS(
  (pms) => new IssueEnrichmentService(AIServiceFactory.getInstance(), pms)
);

const getTriagingService = memoOnPMS(
  (pms) => new IssueTriagingService(AIServiceFactory.getInstance(), pms)
);

export async function executeAiAnalyze(args: AiAnalyzeArgs): Promise<unknown> {
  const { action, ...rest } = args;

  switch (action) {
    // ── Standalone executors ─────────────────────────────────────
    case "enrich_issue_sections":
      return route(executeEnrichIssue, rest);
    case "suggest_labels":
      return route(executeSuggestLabels, rest);
    case "detect_duplicates":
      return route(executeDetectDuplicates, rest);
    case "find_related":
      return route(executeFindRelatedIssues, rest);

    // ── Server-bound replications ────────────────────────────────
    case "enrich_issue": {
      const enrichment = await getEnrichmentService().enrichIssue({
        projectId: rest.projectId as string,
        issueId: rest.issueId as string,
        issueTitle: rest.issueTitle,
        issueDescription: rest.issueDescription,
        projectContext: rest.projectContext,
        apply: rest.apply,
      });
      return { ok: enrichment.changes.failures.length === 0, enrichment };
    }

    case "enrich_bulk": {
      const svc = getEnrichmentService();
      const pmsSvc = getPMS();
      const items = await pmsSvc.linking.listProjectItems({
        projectId: rest.projectId as string,
        limit: 200,
      });
      const issueIds = rest.issueIds ?? items.map((item) => item.id);
      const bulk = await svc.enrichIssues({
        projectId: rest.projectId as string,
        issueIds,
        projectContext: rest.projectContext,
        apply: rest.apply,
      });
      return {
        ok: bulk.failures.length === 0,
        enriched: bulk.enrichments.length,
        ...bulk,
      };
    }

    case "triage_issue": {
      const svc = getTriagingService();
      const triage = await svc.triageIssue({
        projectId: rest.projectId as string,
        issueId: rest.issueId as string,
        issueNumber: rest.issueNumber as number,
        issueTitle: rest.issueTitle as string,
        issueDescription: rest.issueDescription,
        projectContext: rest.projectContext,
        apply: rest.apply,
      });
      return { ok: triage.changes.failures.length === 0, triage };
    }

    case "triage_all": {
      const svc = getTriagingService();
      const result = await svc.triageAllIssues({
        projectId: rest.projectId as string,
        onlyUntriaged: rest.onlyUntriaged,
        apply: rest.apply,
        projectContext: rest.projectContext,
      });
      return { ok: result.failures.length === 0, ...result };
    }

    default:
      unknownAction("ai_analyze", action);
  }
}
