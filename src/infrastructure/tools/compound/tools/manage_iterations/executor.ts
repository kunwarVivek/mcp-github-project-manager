import { need, unknownAction } from "../../shared/errors";
import { getPMS } from "../../shared/services";
import type { ManageIterationsArgs } from "./schema";

export async function executeManageIterations(args: ManageIterationsArgs): Promise<unknown> {
  const { action, ...rest } = args;
  const svc = getPMS();
  const req = <T>(value: T | undefined | null, field: string): T =>
    need(value, field, "manage_iterations", action);

  switch (action) {
    case "get_config":
      return svc.iterations.getIterationConfiguration({
        projectId: req(rest.projectId, "projectId"),
        fieldName: rest.fieldName,
      });
    case "get_current":
      return svc.iterations.getCurrentIteration({
        projectId: req(rest.projectId, "projectId"),
        fieldName: rest.fieldName,
      });
    case "get_items":
      return svc.iterations.getIterationItems({
        projectId: req(rest.projectId, "projectId"),
        iterationId: req(rest.iterationId, "iterationId"),
        limit: rest.limit,
      });
    case "get_by_date":
      return svc.iterations.getIterationByDate({
        projectId: req(rest.projectId, "projectId"),
        date: req(rest.date, "date"),
        fieldName: rest.fieldName,
      });
    case "assign_items":
      return svc.iterations.assignItemsToIteration({
        projectId: req(rest.projectId, "projectId"),
        itemIds: req(rest.itemIds, "itemIds"),
        iterationId: req(rest.iterationId, "iterationId"),
        fieldName: rest.fieldName,
      });
    default:
      unknownAction("manage_iterations", action);
  }
}
