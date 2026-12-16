import { failedOutcome, okOutcome } from "../../../../../domain/contract";
import { type StatusUpdate, StatusUpdateStatus } from "../../../../github/repositories/types";
import { nextAction, projectList } from "../../shared/contract";
import { refusable, unknownAction } from "../../shared/errors";
import { getPMS } from "../../shared/services";
import { type ManageStatusUpdatesArgs, manageStatusUpdatesTool } from "./schema";

const EXCERPT_LENGTH = 200;

const STATUS_UPDATE_NOT_FOUND = {
  code: "STATUS_UPDATE_NOT_FOUND",
  hint: "Pass a status update id (PVTSU_…) from manage_status_updates list for the project.",
};

/** The wire shape of a status update: absent dates are `null`, the author is a login. */
const toDetail = (update: StatusUpdate) => ({
  id: update.id,
  body: update.body,
  bodyHTML: update.bodyHTML,
  status: update.status,
  startDate: update.startDate ?? null,
  targetDate: update.targetDate ?? null,
  createdAt: update.createdAt,
  creator: { login: update.creator.login },
});

const toSummary = (update: ReturnType<typeof toDetail>) => ({
  id: update.id,
  status: update.status,
  createdAt: update.createdAt,
  creator: update.creator.login,
  startDate: update.startDate,
  targetDate: update.targetDate,
  excerpt:
    update.body.length > EXCERPT_LENGTH ? `${update.body.slice(0, EXCERPT_LENGTH)}…` : update.body,
});

export async function executeManageStatusUpdates(args: ManageStatusUpdatesArgs): Promise<unknown> {
  const svc = getPMS().projects;

  switch (args.action) {
    case "create": {
      const created = await svc.createStatusUpdate(args.projectId, args.body, {
        status: args.status === undefined ? undefined : StatusUpdateStatus[args.status],
        startDate: args.startDate,
        targetDate: args.targetDate,
      });
      return okOutcome(toDetail(created), {
        nextActions: [
          nextAction(
            manageStatusUpdatesTool,
            { action: "list", projectId: args.projectId },
            "See the project's status history with the new update on top"
          ),
        ],
      });
    }
    case "list": {
      const page = await svc.listStatusUpdatesPage(args.projectId, {
        limit: args.limit,
        cursor: args.cursor,
        view: args.view,
      });
      return projectList({ ...page, items: page.items.map(toDetail) }, args.view, toSummary);
    }
    case "get": {
      return refusable(
        async () => {
          const found = await svc.getStatusUpdate(args.statusUpdateId);
          if (found === null) {
            return failedOutcome(STATUS_UPDATE_NOT_FOUND.code, {
              state: { hint: STATUS_UPDATE_NOT_FOUND.hint },
            });
          }
          return okOutcome(toDetail(found));
        },
        { NOT_FOUND: STATUS_UPDATE_NOT_FOUND }
      );
    }
    default:
      return unknownAction("manage_status_updates", (args as { action: string }).action);
  }
}
