import { Output } from "ai";
import { z } from "zod";
import type { ActionFailure } from "../domain/contract";
import { reportProgress } from "../domain/progress";
import { isProjectItem } from "../domain/type-guards";
import type { Issue } from "../domain/types";
import { getLogger, type ILogger } from "../infrastructure/logger";
import type { AIServiceFactory } from "./ai/AIServiceFactory";
import { AIContextLoader } from "./ai/context/AIContextLoader";
import {
  type ChangeSet,
  newChangeSet,
  type ProposedChange,
  runChange,
  shouldApply,
} from "./ai/context/change-set";
import {
  type AIResponseMeta,
  requireModel,
  trackedGenerateText,
  withAIMeta,
} from "./ai/context/response-meta";
import type { ProjectManagementService } from "./ProjectManagementService";
import { InputSanitizer } from "./utils/InputSanitizer";
import { readProjectItems } from "./utils/projectItems";

/** Issues enriched by one `enrichIssues` call; the rest are reported, not silently skipped. */
export const MAX_BULK_ENRICH = 25;
const BACKLOG_GROUNDING_LIMIT = 50;
const GROUNDING_BUDGET_TOKENS = 2500;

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
  /**
   * Suggestions dropped because they are not real: labels missing from the
   * repository catalog, related issues / milestones the prompt never listed.
   * Never written; reported so nothing disappears silently.
   */
  discarded: { labels: string[]; relatedIssues: string[]; milestone?: string };
  /** The label write this enrichment proposes (preview) or performed (`apply: true`). */
  changes: ChangeSet;
  meta: AIResponseMeta;
}

export interface BulkEnrichmentResult {
  enrichments: IssueEnrichmentResult[];
  /** One entry per issue that could not be enriched (not in the project, model failure, ...). */
  failures: ActionFailure[];
  /** More issues were requested than `MAX_BULK_ENRICH`; the rest were not processed. */
  truncated: boolean;
  meta: AIResponseMeta;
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

export class IssueEnrichmentService {
  private readonly logger: ILogger;
  private readonly context: AIContextLoader;

  constructor(
    private aiFactory: AIServiceFactory,
    private projectService: ProjectManagementService,
    logger?: ILogger
  ) {
    this.logger = logger ?? getLogger("IssueEnrichmentService");
    this.context = new AIContextLoader(projectService, this.logger);
  }

  /**
   * Enrich one issue, grounded on its real text, the repository label catalog,
   * the open backlog, the active sprint and the open milestones.
   *
   * Preview by default: the result carries the label write it proposes in
   * `changes`; with `apply: true` the write is performed. Labels are only added,
   * and a stale `priority:*` label is replaced rather than stacked.
   *
   * @throws AIServiceError `AI_UNAVAILABLE` / `AI_CALL_FAILED` (`meta.degraded: true`).
   */
  async enrichIssue(params: {
    projectId: string;
    issueId: string;
    issueTitle?: string;
    issueDescription?: string;
    projectContext?: string;
    apply?: boolean;
  }): Promise<IssueEnrichmentResult> {
    try {
      const { value, meta } = await withAIMeta(async () => {
        const model = requireModel(this.aiFactory);

        // The issue's own record is the best context; a caller-supplied title and
        // body only stand in when it cannot be read (e.g. a draft).
        const issue = await this.projectService.issues.getIssue(params.issueId).catch((error) => {
          this.logger.warn(`Could not read issue ${params.issueId} for grounding`, error);
          return null;
        });
        if (shouldApply(params.apply) && !issue) {
          throw new Error(`Issue ${params.issueId} not found; enrichment not applied`);
        }

        const title = InputSanitizer.sanitizeIssueContent(
          issue?.title ?? params.issueTitle ?? "Untitled"
        );
        const description = InputSanitizer.sanitizeIssueContent(
          issue?.description ?? params.issueDescription ?? ""
        );
        this.logger.info(`Enriching issue: ${title}`);

        const grounding = await this.context.load({
          ...(issue ? { issues: { loaded: [issue] } } : {}),
          sprint: {},
          backlog: { limit: BACKLOG_GROUNDING_LIMIT },
          milestones: true,
          labels: true,
          budgetTokens: GROUNDING_BUDGET_TOKENS,
        });

        const result = await trackedGenerateText({
          model,
          prompt: [
            "You are an expert project manager. Analyze this issue and provide enrichment.",
            grounding.text
              ? `PROJECT CONTEXT (real data; choose only from it):\n${grounding.text}`
              : "",
            `Rules: suggestedLabels must be existing repository labels. relatedIssues are issue references like "#12" taken from the lists above. milestone must be one of the open milestones. sprint is the current sprint title if the issue belongs in it.`,
            `Issue: ${title}\nDescription: ${description || "None"}`,
            params.projectContext
              ? `Additional context: ${InputSanitizer.sanitizeText(params.projectContext)}`
              : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
          output: Output.object({ schema: EnrichmentSchema }),
          temperature: 0.5,
          maxOutputTokens: 1000,
        });

        const suggestion = result.output;
        const catalog = grounding.labelCatalog ? new Set(grounding.labelCatalog) : undefined;
        const discardedLabels: string[] = [];
        const keptLabels: string[] = [];
        for (const label of suggestion.suggestedLabels.map((l) => l.trim()).filter(Boolean)) {
          // Writes resolve label NAMES to ids and drop unknown ones, so an unknown
          // label would be a write that silently does nothing.
          if (catalog && !catalog.has(label)) discardedLabels.push(label);
          else keptLabels.push(label);
        }

        const hasGroundedIssues = grounding.sources.some(
          (s) => s.source === "backlog" || s.source === "sprint"
        );
        const keptRelated: string[] = [];
        const discardedRelated: string[] = [];
        for (const ref of suggestion.relatedIssues) {
          const n = Number(/^#?(\d+)$/.exec(ref.trim())?.[1]);
          if (hasGroundedIssues && n !== issue?.number && grounding.issueNumbers.has(n)) {
            keptRelated.push(`#${n}`);
          } else {
            discardedRelated.push(ref);
          }
        }

        const milestoneKnown =
          suggestion.milestone && grounding.milestoneTitles?.includes(suggestion.milestone);
        const discardedMilestone =
          suggestion.milestone && grounding.milestoneTitles && !milestoneKnown
            ? suggestion.milestone
            : undefined;

        const priorityLabel = `priority:${suggestion.suggestedPriority}`;
        const wanted = [...keptLabels];
        if (!catalog || catalog.has(priorityLabel)) wanted.push(priorityLabel);
        else discardedLabels.push(priorityLabel);

        const changes = await this.planLabelChanges(issue, wanted, suggestion.suggestedPriority, {
          apply: params.apply,
        });

        const enrichment: Omit<IssueEnrichmentResult, "meta"> = {
          issueId: params.issueId,
          ...suggestion,
          suggestedLabels: keptLabels,
          relatedIssues: keptRelated,
          milestone: discardedMilestone ? undefined : suggestion.milestone,
          discarded: {
            labels: discardedLabels,
            relatedIssues: discardedRelated,
            ...(discardedMilestone ? { milestone: discardedMilestone } : {}),
          },
          changes,
        };
        return enrichment;
      });
      return { ...value, meta };
    } catch (error) {
      this.logger.error(`Failed to enrich issue ${params.issueId}`, error);
      throw error;
    }
  }

  /**
   * Enrich several project items. Items that are not in the project, or whose
   * enrichment fails, are reported in `failures`; at most {@link MAX_BULK_ENRICH}
   * are processed per call (`truncated` says so).
   */
  async enrichIssues(params: {
    projectId: string;
    issueIds: string[];
    projectContext?: string;
    apply?: boolean;
  }): Promise<BulkEnrichmentResult> {
    const { value, meta } = await withAIMeta(async () => {
      const enrichments: IssueEnrichmentResult[] = [];
      const failures: ActionFailure[] = [];
      const { items } = await readProjectItems(this.projectService.linking, params.projectId);

      const ids = params.issueIds.slice(0, MAX_BULK_ENRICH);
      let handled = 0;
      for (const issueId of ids) {
        const item = items.find((i) => i.id === issueId);
        if (!item) {
          failures.push({ target: issueId, reason: "Not an item of this project" });
          reportProgress(++handled, ids.length, `skipped ${issueId}`);
          continue;
        }
        // Project items can carry the linked content's title and body, which
        // the domain ProjectItem type does not declare.
        const details: unknown = item;
        try {
          enrichments.push(
            await this.enrichIssue({
              projectId: params.projectId,
              // The issue itself, not the project item wrapping it: the item id
              // cannot be read or written as an issue.
              issueId: item.contentId || issueId,
              issueTitle: isProjectItem(details) && details.title ? details.title : "Untitled",
              issueDescription: isProjectItem(details) ? details.content?.body : undefined,
              projectContext: params.projectContext,
              apply: params.apply,
            })
          );
        } catch (error) {
          failures.push({
            target: issueId,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
        reportProgress(++handled, ids.length, `enriched ${issueId}`);
      }
      return {
        enrichments,
        failures,
        truncated: params.issueIds.length > MAX_BULK_ENRICH,
      };
    });
    return { ...value, meta };
  }

  /**
   * The label change an enrichment implies, as a change set. Labels are only
   * added; a `priority:*` label that disagrees with the suggestion is replaced.
   */
  private async planLabelChanges(
    issue: Issue | null,
    wanted: string[],
    priority: string,
    options: { apply?: boolean }
  ): Promise<ChangeSet> {
    if (!issue) return newChangeSet(options.apply, []);

    const kept = issue.labels.filter(
      (l) => !(l.startsWith("priority:") && l !== `priority:${priority}`)
    );
    const merged = [...new Set([...kept, ...wanted])];
    const added = merged.filter((l) => !issue.labels.includes(l));
    const removed = issue.labels.filter((l) => !merged.includes(l));
    if (added.length === 0 && removed.length === 0) return newChangeSet(options.apply, []);

    const change: ProposedChange = {
      op: "update_issue",
      target: `issue:${issue.number}`,
      summary: `labels: +${added.join(", +") || "none"}${removed.length ? `; -${removed.join(", -")}` : ""}`,
      patch: { labels: merged, added, removed },
    };
    const set = newChangeSet(options.apply, [change]);
    if (shouldApply(options.apply)) {
      await runChange(set, change, () =>
        this.projectService.issues.updateIssue(issue.id, { labels: merged })
      );
    }
    return set;
  }
}
