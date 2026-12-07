import {
  type ActionFailure,
  type ActionOutcome,
  batchOutcome,
  failedOutcome,
  okOutcome,
} from "../../../../../domain/contract";
import { ResourceStatus } from "../../../../../domain/resource-types";
import type { Sprint, SprintIssueFailure, SprintItem } from "../../../../../domain/types";
import { nextAction, projectList } from "../../shared/contract";
import { unknownAction } from "../../shared/errors";
import { withIdempotency } from "../../shared/idempotency";
import { repoScopeOf } from "../../shared/repo-scope";
import { getPMS } from "../../shared/services";
import { type ManageSprintsArgs, manageSprintsTool, sprintMetricsNextAction } from "./schema";

type Args<A extends ManageSprintsArgs["action"]> = Extract<ManageSprintsArgs, { action: A }>;

const toSprintSummary = (sprint: Sprint) => ({
  id: sprint.id,
  title: sprint.title,
  startDate: sprint.startDate,
  endDate: sprint.endDate,
  status: sprint.status,
  issueCount: sprint.issues.length,
});

const toItemSummary = ({ issueNumber, state }: SprintItem) => ({ issueNumber, state });

const toFailures = (failed: ReadonlyArray<SprintIssueFailure>): ActionFailure[] =>
  failed.map(({ issue, reason }) => ({ target: issue, reason }));

export function executeManageSprints(args: ManageSprintsArgs): Promise<unknown> {
  if (args.action === "create") {
    return withIdempotency("manage_sprints", args, (rest) => createSprint(rest));
  }
  return dispatchManageSprints(args);
}

async function dispatchManageSprints(args: ManageSprintsArgs): Promise<unknown> {
  const svc = getPMS().sprints;

  switch (args.action) {
    case "create":
      return createSprint(args);
    case "list": {
      const page = await svc.listSprintsPage({
        projectId: args.projectId,
        status: args.status,
        limit: args.limit,
        cursor: args.cursor,
        view: args.view,
      });
      return projectList(page, args.view, toSprintSummary);
    }
    case "get_current":
      return currentSprint(args);
    case "update":
      return updateSprint(args);
    case "add_issues":
      return assignIssues(args, "add");
    case "remove_issues":
      return assignIssues(args, "remove");
    case "get_metrics":
      return svc.getSprintMetrics(args.sprintId, args.includeIssues, args.projectId);
    case "plan":
      return planSprint(args);
    case "delete":
      return deleteSprint(args);
    case "list_items": {
      const page = await svc.listSprintItemsPage({
        projectId: args.projectId,
        sprintId: args.sprintId,
        limit: args.limit,
        cursor: args.cursor,
        view: args.view,
      });
      return projectList(page, args.view, toItemSummary);
    }
    case "get_config":
      return getPMS().iterations.getIterationConfiguration({
        projectId: args.projectId,
        fieldName: args.fieldName,
      });
    case "find_by_date":
      return findIterationByDate(args);
    case "assign_items":
      return assignItems(args);
    default:
      return unknownAction("manage_sprints", (args as { action: string }).action);
  }
}

/** A sprint that was created, with the issues that could not be assigned to it (if any). */
function createdSprintOutcome(
  created: Sprint & { failedIssues?: SprintIssueFailure[] },
  projectId: string
): ActionOutcome<Sprint> {
  const { failedIssues = [], ...sprint } = created;
  const metrics = sprintMetricsNextAction(
    projectId,
    sprint.id,
    `Check progress of the new sprint '${sprint.title}'`
  );
  if (failedIssues.length === 0) return okOutcome(sprint, { nextActions: [metrics] });
  return failedOutcome("PARTIAL_FAILURE", {
    data: sprint,
    failures: toFailures(failedIssues),
    nextActions: [
      nextAction(
        manageSprintsTool,
        {
          action: "add_issues",
          projectId,
          sprintId: sprint.id,
          issueIds: failedIssues.map((f) => f.issue),
        },
        `Sprint '${sprint.title}' was created; retry the ${failedIssues.length} issue(s) that could not be assigned`
      ),
    ],
  });
}

async function createSprint(
  args: Omit<Args<"create">, "idempotencyKey">
): Promise<ActionOutcome<Sprint>> {
  const created = await getPMS(repoScopeOf(args)).sprints.createSprint({
    title: args.title,
    description: args.description ?? "",
    startDate: args.startDate,
    endDate: args.endDate,
    issueIds: args.issueIds,
    projectId: args.projectId,
  });
  return createdSprintOutcome(created, args.projectId);
}

async function planSprint(args: Args<"plan">): Promise<ActionOutcome<Sprint>> {
  const { sprint } = args;
  const planned = await getPMS(repoScopeOf(args)).sprints.planSprint({
    sprint: {
      title: sprint.title,
      description: args.description ?? sprint.goals.join("\n"),
      startDate: sprint.startDate,
      endDate: sprint.endDate,
      status: ResourceStatus.PLANNED,
      issues: [],
    },
    issueIds: (args.issueIds ?? []).map(Number),
    projectId: args.projectId,
  });
  return createdSprintOutcome(planned, args.projectId);
}

async function currentSprint(args: Args<"get_current">): Promise<ActionOutcome<Sprint>> {
  const current = await getPMS().sprints.getCurrentSprint(args.includeIssues, args.projectId);
  if (current === null) {
    return failedOutcome("NO_ACTIVE_SPRINT", {
      nextActions: [
        nextAction(
          manageSprintsTool,
          { action: "list", projectId: args.projectId, status: "planned" },
          "No sprint is running today; see which planned sprint to start"
        ),
      ],
    });
  }
  return okOutcome(current, {
    nextActions: [
      sprintMetricsNextAction(args.projectId, current.id, `Progress of '${current.title}'`),
    ],
  });
}

async function updateSprint(args: Args<"update">): Promise<ActionOutcome<Sprint>> {
  const { title, description, startDate, endDate, status } = args;
  if ([title, description, startDate, endDate, status].every((v) => v === undefined)) {
    return failedOutcome("NO_CHANGES", {
      nextActions: [
        sprintMetricsNextAction(
          args.projectId,
          args.sprintId,
          "Nothing to change; read the sprint"
        ),
      ],
    });
  }
  const updated = await getPMS().sprints.updateSprint({
    sprintId: args.sprintId,
    title,
    description,
    startDate,
    endDate,
    status,
    projectId: args.projectId,
  });
  return okOutcome(updated, {
    nextActions: [
      sprintMetricsNextAction(args.projectId, args.sprintId, "Confirm the updated sprint"),
    ],
  });
}

async function assignIssues(
  args: Args<"add_issues"> | Args<"remove_issues">,
  mode: "add" | "remove"
): Promise<ActionOutcome<{ succeeded: string[] }>> {
  const svc = getPMS(repoScopeOf(args)).sprints;
  const request = { sprintId: args.sprintId, issueIds: args.issueIds, projectId: args.projectId };
  const { failed } = await (mode === "add"
    ? svc.addIssuesToSprint(request)
    : svc.removeIssuesFromSprint(request));
  const failedRefs = new Set(failed.map((f) => f.issue));
  return batchOutcome(
    args.issueIds.filter((id) => !failedRefs.has(id)),
    toFailures(failed),
    "PARTIAL_FAILURE",
    [
      sprintMetricsNextAction(
        args.projectId,
        args.sprintId,
        mode === "add" ? "See the sprint's new totals" : "See the sprint's remaining scope"
      ),
    ]
  );
}

async function deleteSprint(args: Args<"delete">) {
  const { projectId, sprintId } = args;
  const svc = getPMS().sprints;
  if (args.dryRun !== true && args.confirm !== true) {
    return failedOutcome("CONFIRMATION_REQUIRED", {
      nextActions: [
        nextAction(
          manageSprintsTool,
          { action: "delete", projectId, sprintId, dryRun: true },
          "Preview which items would lose the sprint"
        ),
        nextAction(
          manageSprintsTool,
          { action: "delete", projectId, sprintId, confirm: true },
          "Delete the sprint for good (irreversible)"
        ),
      ],
    });
  }
  const deletion = await svc.deleteSprint({ sprintId, projectId, dryRun: args.dryRun });
  return okOutcome(deletion, {
    nextActions: deletion.dryRun
      ? [
          nextAction(
            manageSprintsTool,
            { action: "delete", projectId, sprintId, confirm: true },
            `Delete '${deletion.title}' (clears ${deletion.assignedItems} item(s))`
          ),
        ]
      : [
          nextAction(
            manageSprintsTool,
            { action: "list", projectId },
            "List the remaining sprints"
          ),
        ],
  });
}

async function findIterationByDate(args: Args<"find_by_date">) {
  const iteration = await getPMS().iterations.getIterationByDate({
    projectId: args.projectId,
    date: args.date,
    fieldName: args.fieldName,
  });
  if (iteration === null) {
    return failedOutcome("NO_ITERATION_FOR_DATE", {
      nextActions: [
        nextAction(
          manageSprintsTool,
          { action: "list", projectId: args.projectId },
          `No iteration contains ${args.date}; list the project's sprints`
        ),
      ],
    });
  }
  return okOutcome(iteration);
}

async function assignItems(args: Args<"assign_items">) {
  const result = await getPMS().iterations.assignItemsToIteration({
    projectId: args.projectId,
    itemIds: args.itemIds,
    iterationId: args.sprintId,
    fieldName: args.fieldName,
  });
  return batchOutcome(
    result.assignedItemIds,
    result.failed.map(({ itemId, reason }) => ({ target: itemId, reason })),
    "PARTIAL_FAILURE",
    [
      nextAction(
        manageSprintsTool,
        { action: "list_items", projectId: args.projectId, sprintId: args.sprintId },
        "See what the sprint now holds"
      ),
    ]
  );
}
