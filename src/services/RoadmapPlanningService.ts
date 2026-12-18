import { Output } from "ai";
import { z } from "zod";
import type { ActionFailure } from "../domain/contract";
import { reportProgress } from "../domain/progress";
import type { Issue, ProjectItem } from "../domain/types";
import { getLogger, type ILogger } from "../infrastructure/logger";
import type { AIServiceFactory } from "./ai/AIServiceFactory";
import { AIContextLoader, fitToBudget } from "./ai/context/AIContextLoader";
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
import { InputSanitizer } from "./utils/InputSanitizer";
import { readProjectItems } from "./utils/projectItems";

const ITEM_READ_LIMIT = 200;
const ITEMS_BUDGET_TOKENS = 3500;
const CONTEXT_BUDGET_TOKENS = 1000;

const RoadmapPlanSchema = z.object({
  roadmap: z.object({
    phases: z.array(
      z.object({
        name: z.string(),
        description: z.string(),
        duration: z.string(),
        milestones: z.array(z.string()),
      })
    ),
  }),
  milestones: z.array(
    z.object({
      title: z.string(),
      description: z.string(),
      dueDate: z.string(),
      issueIds: z.array(z.string()),
    })
  ),
  sprints: z.array(
    z.object({
      title: z.string(),
      description: z.string(),
      startDate: z.string(),
      endDate: z.string(),
      issueIds: z.array(z.string()),
    })
  ),
});

/** AI-generated roadmap: phases, milestones and sprints. */
export type RoadmapPlan = z.infer<typeof RoadmapPlanSchema>;

/** A roadmap with the response metadata and anything dropped for not being real. */
export type GroundedRoadmapPlan = RoadmapPlan & {
  /** `issueIds` the model invented (not project items shown to it); never written. */
  discardedIssueIds: string[];
  /** Project items that fit the prompt out of all the project holds. */
  itemsConsidered: { included: number; total: number };
  meta: AIResponseMeta;
};

export interface RoadmapWriteResult {
  mode: "preview" | "applied";
  createdMilestones: number;
  updatedIssues: number;
  /** Per-target failures (response contract v2 shape). */
  failures: ActionFailure[];
  changes: ChangeSet;
}

/**
 * AI-powered roadmap planning service
 * Analyzes project context and issues to create intelligent roadmaps, milestones, and sprints
 */
export class RoadmapPlanningService {
  private readonly logger: ILogger;
  private readonly context: AIContextLoader;

  constructor(
    private aiFactory: AIServiceFactory,
    private projectService: ProjectManagementService,
    logger?: ILogger
  ) {
    this.logger = logger ?? getLogger("RoadmapPlanningService");
    this.context = new AIContextLoader(projectService, this.logger);
  }

  /**
   * Generate a project roadmap from the issues already in the project, grounded
   * on each item's real labels and state, the active sprint and the open
   * milestones. Read-only; persisting the plan is {@link createRoadmapInGitHub}.
   *
   * @throws AIServiceError `AI_UNAVAILABLE` / `AI_CALL_FAILED` (`meta.degraded: true`).
   */
  async generateRoadmap(params: {
    projectId: string;
    projectTitle: string;
    projectDescription?: string;
    sprintDurationWeeks?: number;
    targetMilestones?: number;
  }): Promise<GroundedRoadmapPlan> {
    try {
      this.logger.info(`Generating roadmap for project ${params.projectId}`);
      const { value, meta } = await withAIMeta(async () => {
        const model = requireModel(this.aiFactory);

        // The same first ITEM_READ_LIMIT items `writeRoadmap` maps; the rest is reported, not shown.
        const {
          items,
          total: itemTotal,
          hasMore: moreItems,
        } = await readProjectItems(this.projectService.linking, params.projectId, ITEM_READ_LIMIT);
        if (items.length === 0) {
          throw new Error("No issues found in project. Cannot generate roadmap.");
        }

        // Real issue facts (labels, state) for the items; a failed read leaves
        // the items grounded on their titles only, and says so.
        const recorder = currentRecorder();
        let issueByNodeId = new Map<string, Issue>();
        try {
          const page = await this.projectService.issues.listIssuesPage({
            status: "open",
            limit: ITEM_READ_LIMIT,
          });
          issueByNodeId = new Map(page.issues.map((i) => [i.id, i]));
        } catch (error) {
          recorder?.gap({
            source: "project",
            reason: `issue details unavailable: ${error instanceof Error ? error.message : String(error)}`,
          });
        }

        const itemLines = items.map((item) =>
          this.itemLine(item, issueByNodeId.get(item.contentId))
        );
        const fitted = fitToBudget(
          `PROJECT ITEMS (${itemTotal} total${moreItems ? `, the first ${items.length} shown` : ""}) — reference them only by the ID in parentheses:`,
          itemLines,
          ITEMS_BUDGET_TOKENS
        );
        recorder?.ground({
          source: "project",
          ref: params.projectId,
          items: fitted.included,
          truncated: fitted.truncated || moreItems,
        });
        const shownIds = new Set(items.slice(0, fitted.included).map((i) => String(i.id)));

        const extra = await this.context.load({
          sprint: { projectId: params.projectId },
          milestones: true,
          budgetTokens: CONTEXT_BUDGET_TOKENS,
        });

        const sprintWeeks = params.sprintDurationWeeks || 2;
        const targetMilestones = params.targetMilestones || 4;
        const result = await trackedGenerateText({
          model,
          prompt: `You are a product roadmap planning expert. Analyze the following project and its issues to create a comprehensive roadmap.

PROJECT INFORMATION:
Title: ${InputSanitizer.sanitizeText(params.projectTitle)}
Description: ${InputSanitizer.sanitizeIssueContent(params.projectDescription || "")}

${fitted.text}
${extra.text ? `\nCURRENT STATE (real data):\n${extra.text}\n` : ""}
YOUR TASK:
Create a comprehensive project roadmap with the following structure:

1. **Development Phases**: Organize work into 3-5 logical phases (e.g., Foundation, Core Features, Enhancement, Polish)
2. **Milestones**: Create ${targetMilestones} milestones distributed across phases with realistic due dates
3. **Sprint Planning**: Organize issues into ${sprintWeeks}-week sprints

REQUIREMENTS:
- Group related issues by theme/feature area
- Balance workload across sprints
- Prioritize based on dependencies and logical order
- Create meaningful milestone descriptions
- Suggest realistic timelines
- Use only the item IDs listed above in issueIds
- Do not duplicate an open milestone that already exists
- Start sprints from today's date (${new Date().toISOString().split("T")[0]}).`,
          output: Output.object({ schema: RoadmapPlanSchema }),
          temperature: 0.7,
          maxOutputTokens: 4000,
        });

        const discarded: string[] = [];
        const keep = (ids: string[]) =>
          ids.filter((id) => {
            if (shownIds.has(String(id))) return true;
            discarded.push(id);
            return false;
          });
        const plan: RoadmapPlan = {
          roadmap: result.output.roadmap,
          milestones: result.output.milestones.map((m) => ({ ...m, issueIds: keep(m.issueIds) })),
          sprints: result.output.sprints.map((s) => ({ ...s, issueIds: keep(s.issueIds) })),
        };
        return {
          ...plan,
          discardedIssueIds: [...new Set(discarded)],
          itemsConsidered: { included: fitted.included, total: itemTotal },
        };
      });
      return { ...value, meta };
    } catch (error) {
      this.logger.error("Failed to generate roadmap", error);
      throw error;
    }
  }

  private itemLine(item: ProjectItem, issue: Issue | undefined): string {
    const title = InputSanitizer.sanitizeText(item.title || "Untitled", 160);
    const facts = issue
      ? ` — #${issue.number} [${String(issue.status).toLowerCase()}]${issue.labels.length ? ` labels: ${issue.labels.slice(0, 6).join(", ")}` : ""}`
      : "";
    return `[${item.contentType}] ${title} (ID: ${item.id})${facts}`;
  }

  /**
   * Persist a roadmap: create the milestones of the plan and assign them to the
   * issues of the project the plan was generated from.
   *
   * Preview by default (`apply` omitted): `changes.proposed` lists every
   * milestone and assignment and nothing is written. With `apply: true` they are
   * executed; partial failure is the norm for a multi-item write, so every item
   * that could not be created or updated is in `failures` with its reason.
   *
   * The plan references issues by PROJECT ITEM id, while a milestone has to be
   * set on the issue itself - so the item id is resolved to its issue node id
   * first (`projectId` makes that resolution possible).
   */
  async createRoadmapInGitHub(params: {
    projectId: string;
    roadmap: Pick<RoadmapPlan, "milestones">;
    apply?: boolean;
  }): Promise<RoadmapWriteResult> {
    const apply = shouldApply(params.apply);
    const failures: ActionFailure[] = [];
    const proposed: ProposedChange[] = [];

    // project item id -> issue node id
    const issueNodeIdByItemId = new Map<string, string>();
    try {
      const items = await this.projectService.linking.listProjectItems({
        projectId: params.projectId,
        limit: ITEM_READ_LIMIT,
      });
      for (const item of items ?? []) {
        const itemId = item?.id === undefined ? undefined : String(item.id);
        const contentId = item?.contentId === undefined ? undefined : String(item.contentId);
        if (itemId && contentId) {
          issueNodeIdByItemId.set(itemId, contentId);
        }
      }
    } catch (error) {
      // Without the mapping the milestones can still be created, but no issue
      // can be attached to them - say so instead of silently doing half the job.
      failures.push({
        target: `project:${params.projectId}`,
        reason: error instanceof Error ? error.message : String(error),
      });
    }

    const milestones = Array.isArray(params.roadmap?.milestones) ? params.roadmap.milestones : [];
    const set = newChangeSet(params.apply, proposed);
    let createdMilestones = 0;
    let updatedIssues = 0;
    let milestonesDone = 0;

    for (const milestone of milestones) {
      const title = milestone?.title ?? "Untitled milestone";
      const create: ProposedChange = {
        op: "create_milestone",
        target: `milestone:${title}`,
        summary: `create milestone "${title}"${milestone.dueDate ? ` due ${milestone.dueDate}` : ""}`,
        patch: {
          title: milestone.title,
          description: milestone.description || "",
          dueDate: milestone.dueDate,
        },
      };
      proposed.push(create);

      const assignments: Array<{ itemId: string; nodeId: string; change: ProposedChange }> = [];
      for (const itemId of milestone.issueIds ?? []) {
        const nodeId = issueNodeIdByItemId.get(String(itemId));
        if (!nodeId) {
          failures.push({
            target: `issue:${itemId}`,
            reason: "Issue is not an item of this project",
          });
          continue;
        }
        const change: ProposedChange = {
          op: "assign_milestone",
          target: `issue:${itemId}`,
          summary: `assign issue ${itemId} to milestone "${title}"`,
          patch: { milestone: title },
        };
        proposed.push(change);
        assignments.push({ itemId: String(itemId), nodeId, change });
      }

      if (!apply) continue;

      let createdId: string | undefined;
      const ok = await runChange(set, create, async () => {
        const created = await this.projectService.milestones.createMilestone({
          title: milestone.title,
          description: milestone.description || "",
          dueDate: milestone.dueDate,
        });
        createdId = created.id;
      });
      if (!ok || createdId === undefined) {
        this.logger.error(`Failed to create milestone ${title}`);
        reportProgress(++milestonesDone, milestones.length, `failed milestone "${title}"`);
        continue;
      }
      createdMilestones++;
      this.logger.info(`Created milestone: ${title}`);

      for (const { nodeId, change } of assignments) {
        const milestoneId = createdId;
        if (
          await runChange(set, change, () =>
            this.projectService.issues.updateIssue(nodeId, { milestoneId })
          )
        ) {
          updatedIssues++;
        }
      }
      reportProgress(++milestonesDone, milestones.length, `milestone "${title}" written`);
    }

    // Project-level failures and per-change write failures share one list.
    const allFailures = [...failures, ...set.failures];
    set.failures = allFailures;
    this.logger.info(
      `Roadmap ${apply ? "created" : "previewed"}: ${createdMilestones} milestones, ${updatedIssues} issues updated, ${allFailures.length} failures`
    );

    return {
      mode: set.mode,
      createdMilestones,
      updatedIssues,
      failures: allFailures,
      changes: set,
    };
  }
}
