import { need, unknownAction } from "../../shared/errors";
import { withIdempotency } from "../../shared/idempotency";
import { toPlain } from "../../shared/serialization";
import { getPMS } from "../../shared/services";
import type { ManageMilestonesArgs } from "./schema";

export function executeManageMilestones(args: ManageMilestonesArgs): Promise<unknown> {
  return withIdempotency("manage_milestones", args, dispatchManageMilestones);
}

async function dispatchManageMilestones(
  args: Omit<ManageMilestonesArgs, "idempotencyKey">
): Promise<unknown> {
  const { action, ...rest } = args;
  const svc = getPMS();
  const req = <T>(value: T | undefined | null, field: string): T =>
    need(value, field, "manage_milestones", action);

  switch (action) {
    case "create":
      return toPlain(
        await svc.milestones.createMilestone({
          title: req(rest.title, "title"),
          description: rest.description ?? "",
          dueDate: rest.dueDate ?? undefined,
        })
      );
    case "update":
      return toPlain(
        await svc.milestones.updateMilestone({
          milestoneId: req(rest.milestoneId, "milestoneId"),
          title: rest.title,
          description: rest.description,
          dueDate: rest.dueDate ?? undefined,
          state: rest.state,
        })
      );
    case "delete":
      return toPlain(
        await svc.milestones.deleteMilestone({ milestoneId: req(rest.milestoneId, "milestoneId") })
      );
    case "list":
      return toPlain(
        await svc.milestones.listMilestones(
          rest.status ?? "open",
          rest.sort ?? "due_on",
          rest.direction ?? "asc"
        )
      );
    case "get_metrics":
      return toPlain(
        await svc.milestones.getMilestoneMetrics(
          req(rest.milestoneId, "milestoneId"),
          rest.includeIssues ?? false
        )
      );
    case "get_overdue":
      return toPlain(
        await svc.milestones.getOverdueMilestones(rest.limit ?? 10, rest.includeIssues ?? false)
      );
    case "get_upcoming":
      return toPlain(
        await svc.milestones.getUpcomingMilestones(
          rest.daysAhead ?? 30,
          rest.limit ?? 10,
          rest.includeIssues ?? false
        )
      );

    default:
      unknownAction("manage_milestones", action);
  }
}
