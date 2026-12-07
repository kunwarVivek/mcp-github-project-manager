import { executeSearchIssuesAdvanced } from "../../../project-advanced-tools";
import { executeConvertDraftIssue } from "../../../project-lifecycle-tools";
import {
  executeAddSubIssue,
  executeGetParentIssue,
  executeListSubIssues,
  executeRemoveSubIssue,
  executeReprioritizeSubIssue,
} from "../../../sub-issue-tools";
import { need, unknownAction } from "../../shared/errors";
import { withIdempotency } from "../../shared/idempotency";
import { route, routePaged } from "../../shared/routing";
import { toPlain } from "../../shared/serialization";
import { getPMS } from "../../shared/services";
import type { ManageIssuesArgs } from "./schema";

export function executeManageIssues(args: ManageIssuesArgs): Promise<unknown> {
  return withIdempotency("manage_issues", args, dispatchManageIssues);
}

async function dispatchManageIssues(
  args: Omit<ManageIssuesArgs, "idempotencyKey">
): Promise<unknown> {
  const { action, ...rest } = args;
  const svc = getPMS();
  const req = <T>(value: T | undefined | null, field: string): T =>
    need(value, field, "manage_issues", action);

  switch (action) {
    case "create":
      return toPlain(
        await svc.issues.createIssue({
          title: req(rest.title, "title"),
          description: rest.description ?? "",
          milestoneId: rest.milestoneId ?? undefined,
          assignees: rest.assignees,
          labels: rest.labels,
          priority: rest.priority,
          type: rest.type,
        })
      );
    case "list": {
      const page = await svc.issues.listIssuesPage({
        status: rest.status,
        milestone: rest.milestone,
        labels: rest.labels,
        assignee: rest.assignee,
        sort: rest.sort,
        direction: rest.direction,
        limit: rest.limit,
      });
      return toPlain({
        items: page.issues,
        totalCount: page.totalCount,
        truncated: page.truncated,
      });
    }
    case "get":
      return toPlain(await svc.issues.getIssue(req(rest.issueId, "issueId")));
    case "update":
      return toPlain(
        await svc.issues.updateIssue(req(rest.issueId, "issueId"), {
          title: rest.title,
          description: rest.description,
          status: rest.status,
          milestoneId: rest.milestoneId,
          assignees: rest.assignees,
          labels: rest.labels,
          type: rest.type,
        })
      );

    // ── Comments ─────────────────────────────────────────────────
    case "create_comment":
      return toPlain(
        await svc.issues.createIssueComment({
          issueNumber: req(rest.issueNumber, "issueNumber"),
          body: req(rest.body, "body"),
        })
      );
    case "update_comment":
      return toPlain(
        await svc.issues.updateIssueComment({
          commentId: req(rest.commentId, "commentId"),
          body: req(rest.body, "body"),
        })
      );
    case "delete_comment":
      return toPlain(
        await svc.issues.deleteIssueComment({ commentId: req(rest.commentId, "commentId") })
      );
    case "list_comments":
      return toPlain(
        await svc.issues.listIssueComments({
          issueNumber: req(rest.issueNumber, "issueNumber"),
          limit: rest.limit,
        })
      );

    // ── Draft issues ─────────────────────────────────────────────
    case "create_draft":
      return toPlain(
        await svc.issues.createDraftIssue({
          projectId: req(rest.projectId, "projectId"),
          title: req(rest.title, "title"),
          body: rest.body,
          assigneeIds: rest.assigneeIds,
        })
      );
    case "update_draft":
      return toPlain(
        await svc.issues.updateDraftIssue({
          draftIssueId: req(rest.draftIssueId, "draftIssueId"),
          title: rest.title,
          body: rest.body,
          assigneeIds: rest.assigneeIds,
        })
      );
    case "delete_draft":
      return toPlain(
        await svc.issues.deleteDraftIssue({
          projectId: req(rest.projectId, "projectId"),
          itemId: req(rest.itemId, "itemId"),
        })
      );

    // ── Native issue capabilities ───────────────────────────────────────
    // The native "blocked by" edges, the native issue types and the reverse
    // issue→project membership. The label emulation (`blocked-by:#N`,
    // `type:x`) is the fallback when the deployment does not know the field.
    case "list_dependencies":
      return toPlain(
        await svc.issues.listIssueBlockers(
          req(rest.issueId, "issueId"),
          rest.dependencyDirection ?? "blocked_by"
        )
      );
    case "add_blocker":
      return toPlain(
        await svc.issues.addIssueBlocker(
          req(rest.issueId, "issueId"),
          req(rest.blockingIssueId, "blockingIssueId")
        )
      );
    case "remove_blocker": {
      const issueId = req(rest.issueId, "issueId");
      const blockingIssueId = req(rest.blockingIssueId, "blockingIssueId");
      await svc.issues.removeIssueBlocker(issueId, blockingIssueId);
      // The service returns nothing; an executor must hand back a payload
      // or the MCP response carries no content at all.
      return { success: true, issueId, blockingIssueId, message: "Blocker removed" };
    }
    case "list_issue_types":
      return toPlain(await svc.issues.listIssueTypes());

    // ── Standalone executors ─────────────────────────────────────
    case "convert_draft":
      return route(executeConvertDraftIssue, rest);
    case "search_advanced":
      return routePaged(executeSearchIssuesAdvanced, rest);
    case "add_sub_issue":
      return route(executeAddSubIssue, rest);
    case "list_sub_issues":
      return routePaged(executeListSubIssues, rest);
    case "get_parent_issue":
      return route(executeGetParentIssue, rest);
    case "reprioritize_sub_issue":
      return route(executeReprioritizeSubIssue, rest);
    case "remove_sub_issue":
      return route(executeRemoveSubIssue, rest);

    default:
      unknownAction("manage_issues", action);
  }
}
