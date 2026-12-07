import { ResourceStatus } from "../../../../../domain/resource-types";
import { need, unknownAction } from "../../shared/errors";
import { withIdempotency } from "../../shared/idempotency";
import { toPlain } from "../../shared/serialization";
import { getPMS } from "../../shared/services";
import type { ManageSprintsArgs } from "./schema";

export function executeManageSprints(args: ManageSprintsArgs): Promise<unknown> {
  return withIdempotency("manage_sprints", args, dispatchManageSprints);
}

async function dispatchManageSprints(
  args: Omit<ManageSprintsArgs, "idempotencyKey">
): Promise<unknown> {
  const { action, ...rest } = args;
  const svc = getPMS();
  const req = <T>(value: T | undefined | null, field: string): T =>
    need(value, field, "manage_sprints", action);
  const projectId = req(
    rest.projectId,
    "projectId (sprints are iterations of a specific GitHub project)"
  );

  switch (action) {
    case "create":
      return toPlain(
        await svc.sprints.createSprint({
          title: req(rest.title, "title"),
          description: rest.description ?? "",
          startDate: req(rest.startDate, "startDate"),
          endDate: req(rest.endDate, "endDate"),
          issueIds: rest.issueIds,
          projectId,
        })
      );
    case "update": {
      if (rest.status === "all") {
        throw new Error('status "all" is only a list filter; use planned, active or completed');
      }
      return toPlain(
        await svc.sprints.updateSprint({
          sprintId: req(rest.sprintId, "sprintId"),
          title: rest.title,
          description: rest.description,
          startDate: rest.startDate,
          endDate: rest.endDate,
          status: rest.status,
          issues: rest.issueIds,
          projectId,
        })
      );
    }
    case "delete": {
      const sprintId = req(rest.sprintId, "sprintId");
      if (rest.confirm !== true) {
        throw new Error(
          `manage_sprints delete removes sprint ${sprintId} from its project and clears it from every assigned item; this cannot be undone. Pass confirm: true to proceed.`
        );
      }
      return toPlain(await svc.sprints.deleteSprint({ sprintId, projectId }));
    }
    case "add_issues":
      return toPlain(
        await svc.sprints.addIssuesToSprint({
          sprintId: req(rest.sprintId, "sprintId"),
          issueIds: req(rest.issueIds, "issueIds"),
          projectId,
        })
      );
    case "remove_issues":
      return toPlain(
        await svc.sprints.removeIssuesFromSprint({
          sprintId: req(rest.sprintId, "sprintId"),
          issueIds: req(rest.issueIds, "issueIds"),
          projectId,
        })
      );
    case "plan": {
      const sprint = req(rest.sprint, "sprint");
      const issueNumbers = (rest.issueIds ?? []).map((id) => Number(id));
      if (issueNumbers.some((id) => !Number.isInteger(id))) {
        throw new Error("issueIds for manage_sprints plan must be issue numbers");
      }
      return toPlain(
        await svc.sprints.planSprint({
          sprint: {
            title: sprint.title,
            description: rest.description ?? sprint.goals.join("\n"),
            startDate: sprint.startDate,
            endDate: sprint.endDate,
            status: ResourceStatus.PLANNED,
            issues: [],
          },
          issueIds: issueNumbers,
          projectId,
        })
      );
    }
    case "list":
      return toPlain(await svc.sprints.listSprints(rest.status ?? "all", projectId));
    case "get_current":
      return toPlain(await svc.sprints.getCurrentSprint(rest.includeIssues ?? true, projectId));
    case "get_metrics":
      return toPlain(
        await svc.sprints.getSprintMetrics(
          req(rest.sprintId, "sprintId"),
          rest.includeIssues ?? false,
          projectId
        )
      );

    default:
      unknownAction("manage_sprints", action);
  }
}
