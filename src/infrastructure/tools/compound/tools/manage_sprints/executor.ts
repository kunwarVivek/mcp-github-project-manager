import type { SprintLoad } from "../../../../../domain/briefs";
import {
  type ActionFailure,
  type ActionOutcome,
  batchOutcome,
  failedOutcome,
  okOutcome,
} from "../../../../../domain/contract";
import type { NextAction } from "../../../../../domain/contract/actions";
import {
  ResourceNotFoundError,
  ResourceStatus,
  ResourceType,
} from "../../../../../domain/resource-types";
import { countOf } from "../../../../../domain/text";
import type { Sprint, SprintIssueFailure, SprintItem } from "../../../../../domain/types";
import type { SprintLoadInput } from "../../../../../services/briefs/sprint-load";
import { rootCause } from "../../../../../services/utils/ErrorMapper";
import { nextAction, projectList } from "../../shared/contract";
import { unknownAction } from "../../shared/errors";
import { withIdempotency } from "../../shared/idempotency";
import { type RepoScope, repoScopeArgs, repoScopeOf } from "../../shared/repo-scope";
import { getBriefService, getPMS } from "../../shared/services";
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

/**
 * Runs an action on one sprint. A sprint id that matches nothing is `ok:false` SPRINT_NOT_FOUND
 * with a hint and the call that lists the project's sprints; an unknown project or any other
 * failure is left to the dispatcher (services wrap what they throw, so the cause is looked at).
 */
async function onSprint<T>(
  args: { projectId: string; sprintId: string } & RepoScope,
  run: () => Promise<T>
): Promise<T | ActionOutcome<never>> {
  try {
    return await run();
  } catch (error) {
    const cause = rootCause(error);
    if (!(cause instanceof ResourceNotFoundError && cause.resourceType === ResourceType.SPRINT)) {
      throw error;
    }
    return failedOutcome("SPRINT_NOT_FOUND", {
      state: {
        message: cause.message,
        hint: `Nothing matches sprint id "${args.sprintId}": it may be misspelled, deleted, or in another project. manage_sprints list shows this project's sprints; retry with one of their ids.`,
      },
      nextActions: [
        nextAction(
          manageSprintsTool,
          { action: "list", projectId: args.projectId, ...repoScopeArgs(repoScopeOf(args)) },
          "List the project's sprints to find a valid sprintId"
        ),
      ],
    });
  }
}

export function executeManageSprints(args: ManageSprintsArgs): Promise<unknown> {
  if (args.action === "create") {
    return withIdempotency("manage_sprints", args, (rest) => createSprint(rest));
  }
  return dispatchManageSprints(args);
}

async function dispatchManageSprints(args: ManageSprintsArgs): Promise<unknown> {
  const svc = getPMS(repoScopeOf(args)).sprints;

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
      return onSprint(args, () => updateSprint(args));
    case "add_issues":
      return onSprint(args, () => assignIssues(args, "add", args.capacity));
    case "remove_issues":
      return onSprint(args, () => assignIssues(args, "remove"));
    case "get_metrics":
      return onSprint(args, () =>
        svc.getSprintMetrics(args.sprintId, args.includeIssues, args.projectId)
      );
    case "plan":
      return planSprint(args);
    case "delete":
      return onSprint(args, () => deleteSprint(args));
    case "list_items":
      return onSprint(args, async () =>
        projectList(
          await svc.listSprintItemsPage({
            projectId: args.projectId,
            sprintId: args.sprintId,
            limit: args.limit,
            cursor: args.cursor,
            view: args.view,
          }),
          args.view,
          toItemSummary
        )
      );
    case "get_config":
      return getPMS().iterations.getIterationConfiguration({
        projectId: args.projectId,
        fieldName: args.fieldName,
      });
    case "find_by_date":
      return findIterationByDate(args);
    case "assign_items":
      return onSprint(args, () => assignItems(args));
    default:
      return unknownAction("manage_sprints", (args as { action: string }).action);
  }
}

/** A sprint that was created, with the issues that could not be assigned to it (if any). */
function createdSprintOutcome(
  created: Sprint & { failedIssues?: SprintIssueFailure[]; goalFailure?: string },
  projectId: string,
  goal?: string,
  scope: RepoScope = {}
): ActionOutcome<Sprint> {
  const { failedIssues = [], ...sprint } = created;
  const metrics = sprintMetricsNextAction(
    projectId,
    sprint.id,
    `Check progress of the new sprint '${sprint.title}'`,
    scope
  );
  if (failedIssues.length === 0 && sprint.goalFailure === undefined) {
    return okOutcome(sprint, { nextActions: [metrics] });
  }
  const failures = toFailures(failedIssues);
  const nextActions = [];
  if (sprint.goalFailure !== undefined) {
    failures.push({ target: "goal", reason: sprint.goalFailure });
    nextActions.push(
      nextAction(
        manageSprintsTool,
        {
          action: "update",
          projectId,
          sprintId: sprint.id,
          description: goal ?? "",
          ...repoScopeArgs(scope),
        },
        `Sprint '${sprint.title}' was created but its goal was not saved; save the goal again`
      )
    );
  }
  if (failedIssues.length > 0) {
    nextActions.push(
      nextAction(
        manageSprintsTool,
        {
          action: "add_issues",
          projectId,
          sprintId: sprint.id,
          issueIds: failedIssues.map((f) => f.issue),
          ...repoScopeArgs(scope),
        },
        `Sprint '${sprint.title}' was created; retry the ${countOf(failedIssues.length, "issue")} that could not be assigned`
      )
    );
  }
  return failedOutcome("PARTIAL_FAILURE", { data: sprint, failures, nextActions });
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
  return createdSprintOutcome(created, args.projectId, args.description, repoScopeOf(args));
}

async function planSprint(args: Args<"plan">): Promise<ActionOutcome<Sprint>> {
  const { sprint } = args;
  const goal = args.description ?? sprint.goals.join("\n");
  const planned = await getPMS(repoScopeOf(args)).sprints.planSprint({
    sprint: {
      title: sprint.title,
      description: goal,
      startDate: sprint.startDate,
      endDate: sprint.endDate,
      status: ResourceStatus.PLANNED,
      issues: [],
    },
    issueIds: (args.issueIds ?? []).map(Number),
    projectId: args.projectId,
  });
  return createdSprintOutcome(planned, args.projectId, goal, repoScopeOf(args));
}

async function currentSprint(args: Args<"get_current">): Promise<ActionOutcome<Sprint>> {
  const current = await getPMS(repoScopeOf(args)).sprints.getCurrentSprint(
    args.includeIssues,
    args.projectId
  );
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
      sprintMetricsNextAction(
        args.projectId,
        current.id,
        `Progress of '${current.title}'`,
        repoScopeOf(args)
      ),
    ],
  });
}

async function updateSprint(args: Args<"update">): Promise<ActionOutcome<Sprint>> {
  const { title, description, startDate, endDate, status } = args;
  const scope = repoScopeOf(args);
  if ([title, description, startDate, endDate, status].every((v) => v === undefined)) {
    return failedOutcome("NO_CHANGES", {
      nextActions: [
        sprintMetricsNextAction(
          args.projectId,
          args.sprintId,
          "Nothing to change; read the sprint",
          scope
        ),
      ],
    });
  }
  const updated = await getPMS(scope).sprints.updateSprint({
    sprintId: args.sprintId,
    title,
    description,
    startDate,
    endDate,
    status,
    projectId: args.projectId,
  });
  const nextActions = [
    sprintMetricsNextAction(args.projectId, args.sprintId, "Confirm the updated sprint", scope),
  ];
  const { goalFailure, ...sprint } = updated;
  // Without a `description` in the call nothing was written to the goal, so a goal failure
  // is a read failure: it stays on the sprint (`goalFailure`) and must not suggest a rewrite.
  if (goalFailure !== undefined && description !== undefined) {
    return failedOutcome("GOAL_NOT_SAVED", {
      data: sprint,
      failures: [{ target: "goal", reason: goalFailure }],
      nextActions: [
        nextAction(
          manageSprintsTool,
          {
            action: "update",
            projectId: args.projectId,
            sprintId: args.sprintId,
            description: description ?? "",
            ...repoScopeArgs(scope),
          },
          "The sprint's other fields were saved but its goal was not; save the goal again"
        ),
      ],
    });
  }
  return okOutcome(goalFailure === undefined ? sprint : { ...sprint, goalFailure }, {
    nextActions,
  });
}

async function assignIssues(
  args: Args<"add_issues"> | Args<"remove_issues">,
  mode: "add" | "remove",
  capacity?: number
): Promise<ActionOutcome<{ succeeded: string[] }>> {
  const svc = getPMS(repoScopeOf(args)).sprints;
  const request = { sprintId: args.sprintId, issueIds: args.issueIds, projectId: args.projectId };
  const { failed } = await (mode === "add"
    ? svc.addIssuesToSprint(request)
    : svc.removeIssuesFromSprint(request));
  const failedRefs = new Set(failed.map((f) => f.issue));
  const succeeded = args.issueIds.filter((id) => !failedRefs.has(id));
  const outcome = batchOutcome(succeeded, toFailures(failed), "PARTIAL_FAILURE", [
    sprintMetricsNextAction(
      args.projectId,
      args.sprintId,
      mode === "add" ? "See the sprint's new totals" : "See the sprint's remaining scope",
      repoScopeOf(args)
    ),
  ]);
  if (mode !== "add" || succeeded.length === 0) return outcome;
  const warning = await overcommitWarning(args, { issueNumbers: succeeded.map(Number), capacity });
  return warning === undefined
    ? outcome
    : {
        ...outcome,
        state: { ...outcome.state, caveats: [warning.caveat], load: warning.load },
        nextActions: [...warning.nextActions, ...outcome.nextActions],
      };
}

/**
 * Warns (never refuses) when the sprint now holds more than its capacity: the same rule as the
 * plan preview. A load that cannot be read is no reason to fail a write that already happened.
 */
async function overcommitWarning(
  args: { projectId: string; sprintId: string } & RepoScope,
  moved: SprintLoadInput
): Promise<{ caveat: string; load: SprintLoad; nextActions: NextAction[] } | undefined> {
  let load: SprintLoad;
  try {
    load = await getBriefService().sprintLoad(args.projectId, args.sprintId, moved);
  } catch {
    return undefined;
  }
  if (!load.isOvercommitted || load.capacity === null) return undefined;
  const scope = repoScopeArgs(repoScopeOf(args));
  return {
    load,
    caveat: `Sprint is overcommitted: ${load.committed} ${load.unit} committed against a capacity of ${Math.round(load.capacity * 100) / 100} ${load.unit} (over by ${Math.round(load.by * 100) / 100}).`,
    nextActions: [
      nextAction(
        manageSprintsTool,
        { action: "get_metrics", projectId: args.projectId, sprintId: args.sprintId, ...scope },
        "Check the sprint's progress and what it holds"
      ),
      nextAction(
        manageSprintsTool,
        { action: "list_items", projectId: args.projectId, sprintId: args.sprintId, ...scope },
        "Pick items to take out with remove_issues until the sprint fits its capacity"
      ),
    ],
  };
}

async function deleteSprint(args: Args<"delete">) {
  const { projectId, sprintId } = args;
  const scope = repoScopeArgs(repoScopeOf(args));
  const svc = getPMS(repoScopeOf(args)).sprints;
  if (args.dryRun !== true && args.confirm !== true) {
    return failedOutcome("CONFIRMATION_REQUIRED", {
      nextActions: [
        nextAction(
          manageSprintsTool,
          { action: "delete", projectId, sprintId, dryRun: true, ...scope },
          "Preview which items would lose the sprint"
        ),
        nextAction(
          manageSprintsTool,
          { action: "delete", projectId, sprintId, confirm: true, ...scope },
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
            { action: "delete", projectId, sprintId, confirm: true, ...scope },
            `Delete '${deletion.title}' (clears ${countOf(deletion.assignedItems, "item")})`
          ),
        ]
      : [
          nextAction(
            manageSprintsTool,
            { action: "list", projectId, ...scope },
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
  const outcome = batchOutcome(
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
  if (result.assignedItemIds.length === 0) return outcome;
  const warning = await overcommitWarning(args, {
    itemIds: result.assignedItemIds,
    capacity: args.capacity,
  });
  return warning === undefined
    ? outcome
    : {
        ...outcome,
        state: { ...outcome.state, caveats: [warning.caveat], load: warning.load },
        nextActions: [...warning.nextActions, ...outcome.nextActions],
      };
}
