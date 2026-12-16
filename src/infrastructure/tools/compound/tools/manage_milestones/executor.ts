import { type ActionOutcome, failedOutcome, okOutcome } from "../../../../../domain/contract";
import { countOf } from "../../../../../domain/text";
import type { Milestone } from "../../../../../domain/types";
import type {
  MilestoneClosePreview,
  MilestoneMetrics,
} from "../../../../../services/MilestoneService";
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

/** Open issues listed in a close preview or refusal; the count is always exact. */
const OPEN_ITEM_CAP = 20;

type ClosePreview = {
  dryRun: true;
  wouldClose: boolean;
  openCount: number;
  openIssues: MilestoneClosePreview["openIssues"];
  truncated: boolean;
  message: string;
};

/** The update fields the caller gave, to repeat the call in a next action. */
function definedFields(args: Args<"update">): Record<string, unknown> {
  const { title, description, dueDate, state } = args;
  return Object.fromEntries(
    Object.entries({ title, description, dueDate, state }).filter(([, v]) => v !== undefined)
  );
}

function closePreviewMessage(preview: MilestoneClosePreview | undefined): string {
  if (preview === undefined) return "Nothing is written; the update does not close the milestone.";
  if (preview.alreadyClosed) return `Milestone "${preview.title}" is already closed.`;
  return preview.openCount === 0
    ? `Would close milestone "${preview.title}"; it has no open issues.`
    : `Would close milestone "${preview.title}" with ${countOf(preview.openCount, "open issue")} left behind.`;
}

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

async function updateMilestone(
  args: Args<"update">
): Promise<ActionOutcome<Milestone | ClosePreview>> {
  const { milestoneId, title, description, dueDate, state } = args;
  if ([title, description, dueDate, state].every((field) => field === undefined)) {
    return failedOutcome("NOTHING_TO_UPDATE", {
      state: { message: "Give at least one of title, description, dueDate or state." },
    });
  }
  const svc = getPMS(repoScopeOf(args)).milestones;
  const scope = repoScopeArgs(args);
  const closing = state === "closed";
  const preview = closing ? await svc.previewClose(milestoneId, OPEN_ITEM_CAP) : undefined;
  const leavesOpenItems = preview !== undefined && preview.openCount > 0;
  const retry = (extra: Record<string, unknown>, reason: string) =>
    nextAction(
      manageMilestonesTool,
      { action: "update", milestoneId, ...definedFields(args), ...extra, ...scope },
      reason
    );
  if (args.dryRun === true) {
    return okOutcome<ClosePreview>(
      {
        dryRun: true,
        wouldClose: closing && preview?.alreadyClosed !== true,
        openCount: preview?.openCount ?? 0,
        openIssues: preview?.openIssues ?? [],
        truncated: preview?.truncated ?? false,
        message: closePreviewMessage(preview),
      },
      {
        nextActions: [
          leavesOpenItems
            ? retry(
                { dryRun: false, confirm: true },
                "Close the milestone although its open issues remain"
              )
            : retry({ dryRun: false }, "Apply the update now that the preview is acceptable"),
        ],
      }
    );
  }
  if (leavesOpenItems && args.confirm !== true) {
    return failedOutcome("MILESTONE_HAS_OPEN_ITEMS", {
      state: {
        openCount: preview.openCount,
        openIssues: preview.openIssues,
        truncated: preview.truncated,
      },
      nextActions: [
        retry({ dryRun: true }, "Preview the open issues that closing would leave behind"),
        retry({ confirm: true }, "Close the milestone although its open issues remain"),
        nextAction(
          manageMilestonesTool,
          { action: "get_metrics", milestoneId, includeIssues: true, ...scope },
          "Review the milestone's issues before deciding"
        ),
      ],
    });
  }
  const milestone = await svc.updateMilestone({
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
