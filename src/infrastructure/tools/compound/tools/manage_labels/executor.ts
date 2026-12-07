import { need, unknownAction } from "../../shared/errors";
import { getPMS } from "../../shared/services";
import type { ManageLabelsArgs } from "./schema";

export async function executeManageLabels(args: ManageLabelsArgs): Promise<unknown> {
  const { action, ...rest } = args;
  const svc = getPMS();

  switch (action) {
    case "create":
      return svc.labels.createLabel({
        name: need(rest.name, "name", "manage_labels", action),
        color: rest.color,
        description: rest.description,
      });
    case "list":
      return svc.labels.listLabels({ limit: rest.limit });
    default:
      unknownAction("manage_labels", action);
  }
}
