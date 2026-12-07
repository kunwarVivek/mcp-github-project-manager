import {
  executeCreateStatusUpdate,
  executeGetStatusUpdate,
  executeListStatusUpdates,
} from "../../../status-update-tools";
import { unknownAction } from "../../shared/errors";
import { route, routePaged } from "../../shared/routing";
import type { ManageStatusUpdatesArgs } from "./schema";

export async function executeManageStatusUpdates(args: ManageStatusUpdatesArgs): Promise<unknown> {
  const { action, ...rest } = args;

  switch (action) {
    case "create":
      return route(executeCreateStatusUpdate, rest);
    case "list":
      return routePaged(executeListStatusUpdates, rest);
    case "get":
      return route(executeGetStatusUpdate, rest);
    default:
      unknownAction("manage_status_updates", action);
  }
}
