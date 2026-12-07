import { type ActionOutcome, failedOutcome, okOutcome } from "../../../../../domain/contract";
import type { Milestone } from "../../../../../domain/types";
import type { MilestoneMetrics } from "../../../../../services/MilestoneService";
import { nextAction, projectList } from "../../shared/contract";
import { unknownAction } from "../../shared/errors";
import { withIdempotency } from "../../shared/idempotency";
import { repoScopeArgs, repoScopeOf } from "../../shared/repo-scope";
import { toPlain } from "../../shared/serialization";
import { getPMS } from "../../shared/services";
import {
  type ManageMilestonesArgs,
  manageMilestonesTool,
  milestoneMetricsNextAction,
} from "./schema";

type Args<A extends ManageMilestonesArgs["action"]> = Extract<ManageMilestonesArgs, { action: A }>;

const toSummary = ({ id, number, title, status, dueDate }: Milestone) => ({
  id,
  number,
  title,
  status,
  ...(dueDate !== undefined ? { dueDate } : {}),
});

/** Metrics without the issue list: what `view: "summary"` shows. */
const toMetricsSummary = ({ issues: _issues, ...metrics }: MilestoneMetrics) => metrics;

export function executeManageMilestones(args: ManageMilestonesArgs): Promise<unknown> {
  if (args.action === "create") {
    return withIdempotency("manage_milestones", args, (rest) =>
      createMilestone(rest as Args<"create">)
    );
  }
  return dispatchManageMilestones(args);
}

async function createMilestone(args: Args<"create">): Promise<ActionOutcome<Milestone>> {
  const milestone = await getPMS(repoScopeOf(args)).milestones.createMilestone({
    title: args.title,
    description: args.description ?? "",
    dueDate: args.dueDate,
  });
  return okOutcome(toPlain(milestone), {
    nextActions: [
      milestoneMetricsNextAction(
        String(milestone.number),
        `Check the progress of milestone #${milestone.number} once issues are assigned`,
        args
      ),
    ],
  });
}

async function updateMilestone(args: Args<"update">): Promise<ActionOutcome<Milestone>> {
  const { milestoneId, title, description, dueDate, state } = args;
  if ([title, description, dueDate, state].every((field) => field === undefined)) {
    return failedOutcome("NOTHING_TO_UPDATE", {
      state: { message: "Give at least one of title, description, dueDate or state." },
    });
  }
  const milestone = await getPMS(repoScopeOf(args)).milestones.updateMilestone({
    milestoneId,
    title,
    description,
    dueDate,
    state,
  });
  return okOutcome(toPlain(milestone), {
    nextActions: [
      milestoneMetricsNextAction(
        String(milestone.number),
        `Check the progress of milestone #${milestone.number} after the change`,
        args
      ),
    ],
  });
}

async function deleteMilestone(args: Args<"delete">): Promise<ActionOutcome> {
  const result = await getPMS(repoScopeOf(args)).milestones.deleteMilestone({
    milestoneId: args.milestoneId,
    dryRun: args.dryRun,
  });
  const nextActions = result.dryRun
    ? [
        nextAction(
          manageMilestonesTool,
          {
            action: "delete",
            milestoneId: args.milestoneId,
            dryRun: false,
            ...repoScopeArgs(args),
          },
          "Delete the milestone now that the preview is acceptable"
        ),
      ]
    : [
        nextAction(
          manageMilestonesTool,
          { action: "list", status: "open", ...repoScopeArgs(args) },
          "See the remaining open milestones"
        ),
      ];
  return okOutcome(result, { nextActions });
}

async function dispatchManageMilestones(args: ManageMilestonesArgs): Promise<unknown> {
  const svc = getPMS(repoScopeOf(args)).milestones;

  switch (args.action) {
    case "list": {
      const page = await svc.listMilestonesPage({
        status: args.status,
        sort: args.sort,
        direction: args.direction,
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(toPlain(page), args.view, toSummary);
    }
    case "get_metrics":
      return toPlain(await svc.getMilestoneMetrics(args.milestoneId, args.includeIssues));
    case "get_overdue": {
      const { emptyPastDue, ...page } = await svc.getOverdueMilestonesPage({
        limit: args.limit,
        includeIssues: args.view === "detail",
        includeEmpty: args.includeEmpty,
      });
      const listed = projectList(toPlain(page), args.view, toMetricsSummary);
      if (emptyPastDue === undefined) return listed;
      const [oldest, ...rest] = emptyPastDue.numbers;
      return {
        ...listed,
        emptyPastDue: {
          ...emptyPastDue,
          nextActions: [
            nextAction(
              manageMilestonesTool,
              {
                action: "update",
                milestoneId: String(oldest),
                state: "closed",
                ...repoScopeArgs(args),
              },
              `Close the oldest empty milestone (#${oldest})${rest.length > 0 ? `, then ${rest.map((n) => `#${n}`).join(", ")}` : ""}${emptyPastDue.count > emptyPastDue.numbers.length ? ` and the other ${emptyPastDue.count - emptyPastDue.numbers.length}` : ""}`
            ),
          ],
        },
      };
    }
    case "get_upcoming": {
      const page = await svc.getUpcomingMilestonesPage({
        daysAhead: args.daysAhead,
        limit: args.limit,
        includeIssues: args.view === "detail",
      });
      return projectList(toPlain(page), args.view, toMetricsSummary);
    }
    case "create":
      return createMilestone(args);
    case "update":
      return updateMilestone(args);
    case "delete":
      return deleteMilestone(args);
    default:
      return unknownAction("manage_milestones", (args as { action: string }).action);
  }
}
