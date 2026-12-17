import {
  type ActionFailure,
  type ActionOutcome,
  failedOutcome,
  makeListResult,
  okOutcome,
} from "../../../../../domain/contract";
import { AIServiceFactory } from "../../../../../services/ai/AIServiceFactory";
import { lazyCalibration } from "../../../../../services/ai/CalibrationLedger";
import { PRDStore, type StoredPRD } from "../../../../../services/ai/context/PRDStore";
import { StoredPRDTaskService } from "../../../../../services/ai/context/StoredPRDTaskService";
import {
  type NextTaskResult,
  NextTaskService,
  type TaskRecommendation,
} from "../../../../../services/NextTaskService";
import { PRDGenerationService } from "../../../../../services/PRDGenerationService";
import { TaskGenerationService } from "../../../../../services/TaskGenerationService";
import { TaskMaterializationService } from "../../../../../services/TaskMaterializationService";
import { calibrationLedgerFor } from "../../../../history/calibrationLedgers";
import { getSharedAgentStore } from "../../../shared-services";
import { createGitHubFactory } from "../../../tool-factory";
import { guarded, requireAIModel, runGranular, writeOutcome } from "../../shared/ai";
import { nextAction, projectList } from "../../shared/contract";
import { unknownAction } from "../../shared/errors";
import { route } from "../../shared/routing";
import { memoOnPMS } from "../../shared/services";
import { executeAddFeature } from "./add-feature";
import { executeAnalyzeTaskComplexity } from "./analyze-complexity";
import { executeCreateTraceabilityMatrix } from "./create-traceability-matrix";
import { executeExpandTask } from "./expand-task";
import { type AiGenerateArgs, aiGenerateTool } from "./schema";

const getMaterializationService = memoOnPMS((pms) => new TaskMaterializationService(pms));
const getPRDStore = memoOnPMS((pms) => new PRDStore(pms));
const getSubIssues = memoOnPMS((pms) => pms.subIssues);
const getPRDService = memoOnPMS(
  (pms) => new PRDGenerationService(AIServiceFactory.getInstance(), pms)
);
const getStoredPRDTasks = memoOnPMS(
  (pms) =>
    new StoredPRDTaskService(
      new PRDStore(pms),
      new TaskGenerationService(
        AIServiceFactory.getInstance(),
        undefined,
        undefined,
        lazyCalibration(() =>
          calibrationLedgerFor(createGitHubFactory(), () => getSharedAgentStore().listAgents())
        )
      )
    )
);

/** A stored PRD without its body (the body is `get_prd`'s job). */
const prdHeader = ({ markdown: _body, ...header }: StoredPRD) => header;

/**
 * Why the same `materialize_tasks` is worth sending again after it failed part of the plan, and when it
 * is not: a re-run reuses what exists, so it is the repair of a transient GitHub error, not of a refusal.
 */
const MATERIALIZE_RERUN_REASON =
  "Run the same call again: the tasks it already created are found by their key and kept, and only the missing ones (with their blocked-by links) are written. A refusal that is not transient (invalid input, missing permission) needs its cause fixed first, or the repeat fails the same way";

const taskSummary = ({
  id,
  title,
  priority,
  complexity,
  estimatedHours,
  status,
  reason,
  sprintFit,
}: TaskRecommendation) => ({
  id,
  title,
  priority,
  complexity,
  estimatedHours,
  status,
  reason,
  ...(sprintFit === undefined ? {} : { sprintFit }),
});

/** Eligible candidates the ranking could choose from (those an open issue blocks are never offered). */
const eligibleCount = (result: NextTaskResult, excludeBlocked: boolean): number =>
  Math.max(
    result.recommendations.length,
    excludeBlocked ? result.candidateCount - result.blockedCount : result.candidateCount
  );

export async function executeAiGenerate(args: AiGenerateArgs): Promise<unknown> {
  switch (args.action) {
    case "draft_prd":
      return guarded(args.action, async (): Promise<ActionOutcome> => {
        requireAIModel();
        const applied = args.apply === true;
        const draft = await getPRDService().draftPRD({
          projectIdea: args.projectIdea,
          projectName: args.projectName,
          author: args.author,
          targetUsers: args.targetUsers,
          timeline: args.timeline,
          complexity: args.complexity,
          stakeholders: args.stakeholders,
          industryContext: args.industryContext,
          includeResearch: args.includeResearch,
          apply: args.apply,
        });
        const { stored } = draft;
        return writeOutcome({
          data: {
            ...draft,
            ...(stored ? { issueNumber: stored.issueNumber, url: stored.url } : {}),
          },
          changes: [draft.changes],
          succeeded: draft.changes.applied.length > 0,
          applied,
          nextActions: stored
            ? [
                nextAction(
                  aiGenerateTool,
                  { action: "get_prd", prd: stored.issueNumber },
                  `Read PRD #${stored.issueNumber} back from GitHub`
                ),
                nextAction(
                  aiGenerateTool,
                  { action: "generate_tasks", prd: stored.issueNumber },
                  `Plan the tasks of PRD #${stored.issueNumber}`
                ),
              ]
            : applied
              ? []
              : [
                  nextAction(
                    aiGenerateTool,
                    { ...args, apply: true },
                    "Store a PRD as a 'prd' issue (drafts a fresh PRD; this preview is not reused)"
                  ),
                ],
        });
      });

    case "get_prd":
      return guarded(`prd:${args.prd}`, async (): Promise<ActionOutcome<StoredPRD>> => {
        const stored = await getPRDStore().read(args.prd);
        // The PRD's tasks are its sub-issues (materialize_tasks links each one).
        const subIssues = await getSubIssues().listSubIssues(Number(stored.issueNumber), 100);
        const tasks = subIssues.subIssues.map(({ number, title, state, url }) => ({
          issueNumber: String(number),
          title,
          state,
          url,
        }));
        return okOutcome(
          { ...stored, tasks, taskSummary: subIssues.summary },
          {
            nextActions: [
              nextAction(
                aiGenerateTool,
                { action: "generate_tasks", prd: stored.issueNumber },
                `Plan the tasks of PRD #${stored.issueNumber}`
              ),
            ],
          }
        );
      });

    case "revise_prd":
      return guarded(`prd:${args.prd}`, async (): Promise<ActionOutcome> => {
        requireAIModel();
        const applied = args.apply === true;
        const revision = await getPRDService().reviseStoredPRD({
          prd: args.prd,
          enhancementType: args.enhancementType,
          focusAreas: args.focusAreas,
          apply: args.apply,
        });
        return writeOutcome({
          data: revision,
          changes: [revision.changes],
          succeeded: revision.changes.applied.length > 0,
          applied,
          nextActions: applied
            ? [
                nextAction(
                  aiGenerateTool,
                  { action: "get_prd", prd: args.prd },
                  `Read the revised PRD #${args.prd}`
                ),
              ]
            : [
                nextAction(
                  aiGenerateTool,
                  { ...args, apply: true },
                  `Write a revision to PRD #${args.prd} (revises again; this preview is not reused)`
                ),
              ],
        });
      });

    case "generate_tasks": {
      const { prd, prdContent } = args;
      if ((prd === undefined) === (prdContent === undefined)) {
        return failedOutcome("INVALID_PRD_SOURCE", {
          failures: [
            {
              target: "generate_tasks",
              reason:
                prd === undefined
                  ? "give the PRD to plan from: prd (a stored PRD's issue number) or prdContent (PRD text)"
                  : "give prd or prdContent, not both",
            },
          ],
        });
      }
      return guarded(prd === undefined ? "prdContent" : `prd:${prd}`, async () => {
        requireAIModel();
        const plan = {
          maxTasks: args.maxTasks,
          includeSubtasks: args.includeSubtasks,
          teamSkills: args.teamSkills,
          targetComplexity: args.targetComplexity,
        };
        const stored =
          prd === undefined ? undefined : await getStoredPRDTasks().generateTasks({ prd, ...plan });
        const generated =
          stored ??
          (await getStoredPRDTasks().generateTasksFromContent({
            prdContent: prdContent as string,
            ...plan,
          }));
        const { tasks, meta } = generated;
        // The plan is not stored anywhere: the next step is materializing exactly these tasks.
        const projectId = args.projectId;
        const origin = stored
          ? `PRD #${stored.source.issueNumber}'s plan`
          : "the plan generated from the supplied PRD text";
        return {
          ...(stored ? { source: prdHeader(stored.source) } : {}),
          tasks,
          meta,
          nextActions: [
            nextAction(
              aiGenerateTool,
              {
                action: "materialize_tasks",
                projectId: projectId ?? "<PROJECT_NODE_ID>",
                ...(stored ? { prd: stored.source.issueNumber } : { prdContent }),
                tasks: tasks as never,
                dryRun: true,
              },
              projectId
                ? `Preview the issues, milestones and sprints for ${origin}, then repeat with dryRun: false to create them`
                : `Preview the issues for ${origin}: replace <PROJECT_NODE_ID> with the project's node id (manage_project list), then repeat with dryRun: false to create them`
            ),
          ],
        };
      });
    }

    case "add_feature": {
      const { action, agentId, ...params } = args;
      return guarded(action, async () => {
        requireAIModel();
        return runGranular(action, () => route(executeAddFeature, params));
      });
    }

    case "get_next_task":
      return guarded(args.action, async () => {
        const result = await new NextTaskService(createGitHubFactory()).recommend({
          projectId: args.projectId,
          featureId: args.featureId,
          assignee: args.assignee,
          teamSkills: args.teamSkills,
          currentPhase: args.currentPhase,
          excludeBlocked: args.excludeBlocked,
          maxComplexity: args.maxComplexity,
          limit: args.limit,
          capacity: args.capacity,
        });
        const list = makeListResult(result.recommendations, {
          total: eligibleCount(result, args.excludeBlocked),
        });
        return {
          ...projectList(list, args.view, taskSummary),
          candidateCount: result.candidateCount,
          blockedCount: result.blockedCount,
          source: result.source,
          ...(result.packing ? { capacity: result.packing } : {}),
        };
      });

    case "analyze_complexity": {
      const { action, agentId, ...params } = args;
      return guarded(action, async () => {
        requireAIModel();
        return runGranular(action, () => route(executeAnalyzeTaskComplexity, params));
      });
    }

    case "expand_task": {
      const { action, agentId, ...params } = args;
      return guarded(action, async () => {
        requireAIModel();
        return runGranular(action, () => route(executeExpandTask, params));
      });
    }

    case "create_traceability_matrix": {
      const { action, ...params } = args;
      return guarded(action, () =>
        runGranular(action, () => route(executeCreateTraceabilityMatrix, params))
      );
    }

    case "materialize_tasks":
      return guarded(`project:${args.projectId}`, async (): Promise<ActionOutcome> => {
        const prdContent = args.prd
          ? (await getPRDStore().read(args.prd)).markdown
          : args.prdContent;
        const result = await getMaterializationService().materialize({
          projectId: args.projectId,
          tasks: args.tasks,
          labelPrefix: args.labelPrefix,
          addToProject: args.addToProject,
          prdContent,
          prd: args.prd,
          dryRun: args.dryRun,
        });
        const failures: ActionFailure[] = [
          ...(result.errors ?? []).map((e) => ({ target: e.title, reason: e.error })),
          ...result.dependencies.failed.map((f) => ({
            target: `${f.task} blocked by ${f.blockedBy}`,
            reason: f.error,
          })),
          ...result.labels.failed.map((f) => ({ target: `label:${f.label}`, reason: f.error })),
        ];
        return writeOutcome({
          data: result,
          failures,
          succeeded: result.dryRun || result.issues.length > 0 || result.skipped.length > 0,
          applied: !result.dryRun,
          nextActions: result.dryRun
            ? [
                nextAction(
                  aiGenerateTool,
                  { ...args, dryRun: false },
                  "Create the planned issues, milestones and sprints"
                ),
              ]
            : failures.length > 0
              ? [nextAction(aiGenerateTool, { ...args, dryRun: false }, MATERIALIZE_RERUN_REASON)]
              : [],
        });
      });

    default:
      return unknownAction("ai_generate", (args as { action: string }).action);
  }
}
