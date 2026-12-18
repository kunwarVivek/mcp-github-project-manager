import { Output } from "ai";
import { z } from "zod";
import type { ActionFailure } from "../domain/contract";
import { stripIdempotencyMarker } from "../domain/idempotency-marker";
import { reportProgress } from "../domain/progress";
import type { Issue, IssueStatus } from "../domain/types";
import { getLogger, type ILogger } from "../infrastructure/logger";
import type { AIServiceFactory } from "./ai/AIServiceFactory";
import { AIContextLoader, type GroundedContext } from "./ai/context/AIContextLoader";
import {
  type ChangeSet,
  newChangeSet,
  type ProposedChange,
  runChange,
  shouldApply,
} from "./ai/context/change-set";
import {
  type AIResponseMeta,
  currentRecorder,
  requireModel,
  trackedGenerateText,
  withAIMeta,
} from "./ai/context/response-meta";
import type { ProjectManagementService } from "./ProjectManagementService";
import { ensureLabel } from "./utils/ensureLabel";
import { InputSanitizer } from "./utils/InputSanitizer";
import { readProjectItems } from "./utils/projectItems";

/** Issues triaged by one `triageAllIssues` call; the remainder is reported, not skipped silently. */
export const MAX_TRIAGE_BATCH = 25;
/** The marker label `onlyUntriaged` selects on. */
export const TRIAGED_LABEL = "triaged";
const TRIAGED_LABEL_COLOR = "ededed";
const GROUNDING_BUDGET_TOKENS = 2000;

export interface TriageAction {
  type: string;
  description: string;
  value: string;
  /** True once the write that carries this action succeeded (`apply: true` only). */
  applied: boolean;
}

export interface TriageResult {
  issueId: string;
  issueTitle: string;
  classification: {
    category: string;
    priority: string;
    severity?: string;
    actionable: boolean;
  };
  /** The model's actions that can be written. */
  actions: TriageAction[];
  /** Actions that cannot be written, with the reason (unknown label, unsupported type). */
  discardedActions: Array<{ type: string; value: string; reason: string }>;
  reasoning: string;
  /** The writes triage proposes (preview) or performed (`apply: true`). */
  changes: ChangeSet;
  meta: AIResponseMeta;
}

export interface BatchTriageResult {
  mode: "preview" | "applied";
  triaged: number;
  results: TriageResult[];
  /** One entry per issue whose triage failed. */
  failures: ActionFailure[];
  /** Candidates beyond {@link MAX_TRIAGE_BATCH} that were not processed. */
  remaining: number;
  /** Labels created because writes need them to exist (`apply: true` only). */
  createdLabels: string[];
  meta: AIResponseMeta;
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

const WRITABLE_ACTIONS = ["label", "assignee", "status"];
const isIssueStatus = (value: string): value is IssueStatus =>
  value === "open" || value === "closed";

export class IssueTriagingService {
  private readonly logger: ILogger;
  private readonly context: AIContextLoader;

  constructor(
    private aiFactory: AIServiceFactory,
    private projectService: ProjectManagementService,
    logger?: ILogger
  ) {
    this.logger = logger ?? getLogger("IssueTriagingService");
    this.context = new AIContextLoader(projectService, this.logger);
  }

  /**
   * Triage one issue, grounded on its real record, the repository label
   * catalog, the active sprint and the open backlog.
   *
   * Preview by default: nothing is written and `changes` lists the single issue
   * update (labels, assignees, status, the `triaged` marker) plus the audit
   * comment that `apply: true` would perform. Label actions naming a label that
   * does not exist are discarded (a write would silently drop them).
   *
   * @throws AIServiceError `AI_UNAVAILABLE` / `AI_CALL_FAILED` (`meta.degraded: true`).
   */
  async triageIssue(params: {
    projectId: string;
    issueId: string;
    issueNumber: number;
    issueTitle: string;
    issueDescription?: string;
    issueLabels?: string[];
    projectContext?: string;
    apply?: boolean;
  }): Promise<TriageResult> {
    try {
      return await this.triageOne(params);
    } catch (error) {
      this.logger.error(`Failed to triage issue`, error);
      throw error;
    }
  }

  /**
   * Triage the open issues of a project (at most {@link MAX_TRIAGE_BATCH} per
   * call). Preview by default; `apply: true` writes one update and one comment
   * per issue, creating the `triaged` marker label first if it is missing.
   * Per-issue failures are returned in `failures`, never swallowed.
   */
  async triageAllIssues(params: {
    projectId: string;
    onlyUntriaged?: boolean;
    apply?: boolean;
    projectContext?: string;
  }): Promise<BatchTriageResult> {
    const { value, meta } = await withAIMeta(async () => {
      // Scope to the project: only issues that are items of `projectId` are triaged.
      const { items: projectItems } = await readProjectItems(
        this.projectService.linking,
        params.projectId
      );
      const projectIssueIds = new Set(
        projectItems.filter((item) => item.contentId).map((item) => item.contentId)
      );
      const openIssues = await this.projectService.issues.listIssues({
        status: "open",
        limit: 1000,
      });
      const issues = openIssues.filter((issue) => projectIssueIds.has(issue.id));
      const candidates = params.onlyUntriaged
        ? issues.filter((issue) => !issue.labels.includes(TRIAGED_LABEL))
        : issues;
      const batch = candidates.slice(0, MAX_TRIAGE_BATCH);

      // One catalog read for the whole batch, shared by every issue's prompt.
      const labels = await this.context.load({
        labels: true,
        budgetTokens: GROUNDING_BUDGET_TOKENS,
      });

      const createdLabels: string[] = [];
      if (shouldApply(params.apply) && labels.labelCatalog) {
        // The catalog is one listing page and may miss the label (or hold it in another
        // case); the helper also treats GitHub's "already exists" as present.
        const { created } = await ensureLabel(
          this.projectService.labels,
          {
            name: TRIAGED_LABEL,
            color: TRIAGED_LABEL_COLOR,
            description: "Issue has been triaged (managed by mcp-github-project-manager)",
          },
          labels.labelCatalog
        );
        if (!labels.labelCatalog.includes(TRIAGED_LABEL)) labels.labelCatalog.push(TRIAGED_LABEL);
        if (created) createdLabels.push(TRIAGED_LABEL);
      }

      const results: TriageResult[] = [];
      const failures: ActionFailure[] = [];
      let handled = 0;
      for (const issue of batch) {
        try {
          results.push(
            await this.triageOne(
              {
                projectId: params.projectId,
                issueId: issue.id,
                issueNumber: issue.number,
                issueTitle: issue.title,
                issueDescription: stripIdempotencyMarker(issue.description),
                issueLabels: issue.labels,
                projectContext: params.projectContext,
                apply: params.apply,
              },
              { issue, labels }
            )
          );
        } catch (error) {
          this.logger.error(`Failed to triage issue ${issue.id}`, error);
          failures.push({
            target: `issue:${issue.number}`,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
        reportProgress(++handled, batch.length, `triaged issue #${issue.number}`);
      }

      return {
        mode: shouldApply(params.apply) ? ("applied" as const) : ("preview" as const),
        triaged: results.length,
        results,
        failures,
        remaining: candidates.length - batch.length,
        createdLabels,
      };
    });
    return { ...value, meta };
  }

  private async triageOne(
    params: {
      projectId: string;
      issueId: string;
      issueNumber: number;
      issueTitle: string;
      issueDescription?: string;
      issueLabels?: string[];
      projectContext?: string;
      apply?: boolean;
    },
    shared?: { issue: Issue; labels: GroundedContext }
  ): Promise<TriageResult> {
    const { value, meta } = await withAIMeta(async () => {
      const model = requireModel(this.aiFactory);

      const issue =
        shared?.issue ??
        (await this.projectService.issues.getIssue(params.issueId).catch((error) => {
          this.logger.warn(`Could not read issue ${params.issueId} for grounding`, error);
          return null;
        }));
      // Without the issue read, the write would replace its labels and assignees with the proposals alone.
      if (shouldApply(params.apply) && !issue) {
        throw new Error(`Issue ${params.issueId} not found; triage not applied`);
      }

      const issueTitle = InputSanitizer.sanitizeIssueContent(issue?.title ?? params.issueTitle);
      const rawDescription = issue?.description ?? params.issueDescription;
      const issueDescription = rawDescription
        ? InputSanitizer.sanitizeIssueContent(rawDescription)
        : undefined;
      const currentLabels = issue?.labels ?? params.issueLabels ?? [];

      let grounding: GroundedContext;
      if (shared) {
        // Already read once for the batch; record it against this issue's meta too.
        grounding = shared.labels;
        currentRecorder()?.ground(...shared.labels.sources);
        currentRecorder()?.gap(...shared.labels.gaps);
      } else {
        grounding = await this.context.load({
          labels: true,
          sprint: {},
          backlog: { limit: 30 },
          budgetTokens: GROUNDING_BUDGET_TOKENS,
        });
      }

      const result = await trackedGenerateText({
        model,
        prompt: [
          'Triage this issue. Actions have type "label", "assignee" or "status"; a label action\'s value must be an existing repository label from the list below.',
          grounding.text ? `PROJECT CONTEXT (real data):\n${grounding.text}` : "",
          `Issue Title: ${issueTitle}${issueDescription ? `\nDescription: ${issueDescription}` : ""}${currentLabels.length ? `\nExisting Labels: ${currentLabels.join(", ")}` : ""}${params.projectContext ? `\nProject Context: ${InputSanitizer.sanitizeText(params.projectContext)}` : ""}`,
        ]
          .filter(Boolean)
          .join("\n\n"),
        output: Output.object({ schema: TriageSchema }),
        temperature: 0.5,
        maxOutputTokens: 1000,
      });
      const triage = result.output;

      const catalog = grounding.labelCatalog ? new Set(grounding.labelCatalog) : undefined;
      const actions: TriageAction[] = [];
      const discardedActions: TriageResult["discardedActions"] = [];
      for (const action of triage.actions) {
        if (!WRITABLE_ACTIONS.includes(action.type)) {
          discardedActions.push({
            type: action.type,
            value: action.value,
            reason: "unsupported action type (supported: label, assignee, status)",
          });
        } else if (action.type === "status" && !isIssueStatus(action.value.trim().toLowerCase())) {
          discardedActions.push({
            type: action.type,
            value: action.value,
            reason: "a status action must be open or closed (GitHub's issue states)",
          });
        } else if (action.type === "label" && catalog && !catalog.has(action.value)) {
          discardedActions.push({
            type: action.type,
            value: action.value,
            reason: "label does not exist in the repository; it would be silently dropped",
          });
        } else {
          actions.push({
            ...action,
            value: action.type === "status" ? action.value.trim().toLowerCase() : action.value,
            applied: false,
          });
        }
      }

      const changes = await this.planChanges({
        issue,
        issueNumber: params.issueNumber,
        issueId: params.issueId,
        currentLabels,
        actions,
        classification: triage.classification,
        reasoning: triage.reasoning,
        markTriaged: !catalog || catalog.has(TRIAGED_LABEL) || !shouldApply(params.apply),
        apply: params.apply,
      });

      const body: Omit<TriageResult, "meta"> = {
        issueId: params.issueId,
        issueTitle,
        classification: triage.classification,
        actions,
        discardedActions,
        reasoning: triage.reasoning,
        changes,
      };
      return body;
    });
    return { ...value, meta };
  }

  /**
   * One update (labels + assignees + status + the `triaged` marker) and one audit
   * comment per issue. Executed only with `apply: true`.
   */
  private async planChanges(input: {
    issue: Issue | null;
    issueNumber: number;
    issueId: string;
    currentLabels: string[];
    actions: TriageAction[];
    classification: TriageResult["classification"];
    reasoning: string;
    markTriaged: boolean;
    apply?: boolean;
  }): Promise<ChangeSet> {
    const { actions } = input;
    const labels = [
      ...new Set([
        ...input.currentLabels,
        ...actions.filter((a) => a.type === "label").map((a) => a.value),
        ...(input.markTriaged ? [TRIAGED_LABEL] : []),
      ]),
    ];
    const assignees = [
      ...new Set([
        ...(input.issue?.assignees ?? []),
        ...actions.filter((a) => a.type === "assignee").map((a) => a.value),
      ]),
    ];
    const statusValue = actions.find((a) => a.type === "status")?.value;
    const status =
      statusValue !== undefined && isIssueStatus(statusValue) ? statusValue : undefined;

    const patch: Record<string, unknown> = { labels, assignees };
    if (status) patch.status = status;
    const target = `issue:${input.issueNumber}`;
    const update: ProposedChange = {
      op: "update_issue",
      target,
      summary: `labels: ${labels.join(", ") || "none"}${assignees.length ? `; assignees: ${assignees.join(", ")}` : ""}${status ? `; status: ${status}` : ""}`,
      patch,
    };
    const actionSummary =
      actions.length > 0
        ? `\n\n**Actions applied:**\n${actions.map((a) => `- ${a.type}: ${a.value}`).join("\n")}`
        : "";
    const comment: ProposedChange = {
      op: "add_comment",
      target,
      summary: "audit comment with classification and reasoning",
      patch: {
        body: `<!-- auto-triage -->\n## Auto-Triage Result\n\n**Classification:** ${input.classification.category} (${input.classification.priority})\n**Reasoning:** ${input.reasoning}${actionSummary}`,
      },
    };

    const set = newChangeSet(input.apply, [update, comment]);
    if (!shouldApply(input.apply)) return set;

    const updated = await runChange(set, update, () =>
      this.projectService.issues.updateIssue(input.issue?.id ?? input.issueId, {
        labels,
        assignees,
        ...(status ? { status } : {}),
      })
    );
    if (updated) {
      for (const action of actions) action.applied = true;
      // The audit comment records what was applied; without the update there is nothing to record.
      await runChange(set, comment, () =>
        this.projectService.issues.createIssueComment({
          issueNumber: input.issueNumber,
          body: String(comment.patch.body),
        })
      );
    }
    return set;
  }
}
