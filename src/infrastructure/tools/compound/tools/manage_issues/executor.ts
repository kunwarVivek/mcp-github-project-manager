import {
  type ActionFailure,
  type ActionOutcome,
  failedOutcome,
  type NextAction,
  okOutcome,
} from "../../../../../domain/contract";
import { ResourceNotFoundError, UnknownIssueTypeError } from "../../../../../domain/errors";
import { ResourceType } from "../../../../../domain/resource-types";
import type { Issue, IssueDependency, IssueTypeDefinition } from "../../../../../domain/types";
import { ProjectItemService } from "../../../../../services/ProjectItemService";
import {
  type IssueSearchResult,
  ProjectSearchService,
} from "../../../../../services/ProjectSearchService";
import type { SubIssueService } from "../../../../../services/SubIssueService";
import { refusalOf } from "../../../../../services/utils/refusal";
import type { IssueComment } from "../../../../github/repositories/GitHubIssueCommentRepository";
import type { SubIssueListItem } from "../../../../github/repositories/types";
import { createGitHubFactory } from "../../../tool-factory";
import { nextAction, projectList } from "../../shared/contract";
import { refusable, unknownAction } from "../../shared/errors";
import { withIdempotency } from "../../shared/idempotency";
import { type RepoScope, repoScopeArgs, repoScopeOf } from "../../shared/repo-scope";
import { toPlain } from "../../shared/serialization";
import { getPMS, getRepoFactory } from "../../shared/services";
import { manageLabelsTool } from "../manage_labels/schema";
import { getIssueNextAction, type ManageIssuesArgs, manageIssuesTool } from "./schema";

type Args<A extends ManageIssuesArgs["action"]> = Extract<ManageIssuesArgs, { action: A }>;

const COMMENT_EXCERPT_LENGTH = 200;

const toIssueSummary = (issue: Issue) => ({
  id: issue.id,
  number: issue.number,
  title: issue.title,
  status: issue.status,
  labels: issue.labels,
  assignees: issue.assignees,
  ...(issue.milestoneId !== undefined ? { milestoneId: issue.milestoneId } : {}),
  ...(issue.issueTypeName !== undefined ? { issueTypeName: issue.issueTypeName } : {}),
  url: issue.url,
  updatedAt: issue.updatedAt,
});

const toSearchSummary = ({ number, title, state, url, repository }: IssueSearchResult) => ({
  number,
  title,
  state,
  url,
  repository,
});

const toCommentSummary = ({ id, user, createdAt, body }: IssueComment) => ({
  id,
  user,
  createdAt,
  excerpt:
    body.length > COMMENT_EXCERPT_LENGTH ? `${body.slice(0, COMMENT_EXCERPT_LENGTH)}…` : body,
});

const SUB_ISSUE_NOT_FOUND = {
  code: "SUB_ISSUE_NOT_FOUND",
  hint: "The issue is not a sub-issue of that parent (an issue is missing or already unlinked): see the real parent with get_parent_issue, or the children with list_sub_issues.",
};

const toSubIssueSummary = ({ number, title, state }: SubIssueListItem) => ({
  number,
  title,
  state,
});

const toDependencySummary = ({ blockingIssueNumber, title, state }: IssueDependency) => ({
  blockingIssueNumber,
  ...(title !== undefined ? { title } : {}),
  ...(state !== undefined ? { state } : {}),
});

const toIssueTypeSummary = ({ name, description }: IssueTypeDefinition) => ({
  name,
  ...(description !== undefined ? { description } : {}),
});

/** The repository a sub-issue action targets: the configured one unless `owner`/`repo` say otherwise. */
/** What a `dryRun` of a removal answers: the action is described and nothing is written. */
function previewRemoval(message: string): ActionOutcome {
  return okOutcome({ success: true, message: `${message}; nothing was changed`, dryRun: true });
}

function subIssues(scope: RepoScope): SubIssueService {
  return getPMS(scope).subIssues;
}

export function executeManageIssues(args: ManageIssuesArgs): Promise<unknown> {
  switch (args.action) {
    case "create":
      return withIdempotency("manage_issues", args, (rest) => createIssue(rest as Args<"create">));
    case "create_comment":
      return withIdempotency("manage_issues", args, (rest) =>
        createComment(rest as Args<"create_comment">)
      );
    case "create_draft":
      return withIdempotency("manage_issues", args, (rest) =>
        createDraft(rest as Args<"create_draft">)
      );
    case "add_sub_issue":
      return withIdempotency("manage_issues", args, (rest) =>
        addSubIssue(rest as Args<"add_sub_issue">)
      );
    default:
      return dispatchManageIssues(args);
  }
}

/**
 * GitHub ignores label names that do not exist in the repository, so a label
 * that is requested but absent from the written issue was dropped. Matching is
 * case-insensitive, like GitHub's.
 */
function droppedLabelOutcome(
  requested: readonly string[],
  issue: Issue,
  scope: RepoScope
): { failures: ActionFailure[]; nextActions: NextAction[] } {
  if (requested.length === 0) return { failures: [], nextActions: [] };
  const applied = new Set(issue.labels.map((label) => label.toLowerCase()));
  const dropped = [...new Set(requested)].filter((label) => !applied.has(label.toLowerCase()));
  return {
    failures: dropped.map((label) => ({
      target: label,
      reason: `Label "${label}" does not exist in the repository, so it was not set on #${issue.number}. Create it with manage_labels.create, or pick one of the existing labels (manage_labels.list)`,
    })),
    nextActions: dropped.map((label) =>
      nextAction(
        manageLabelsTool,
        { action: "create", name: label, ...repoScopeArgs(scope) },
        `Create the missing label "${label}", then set it on #${issue.number} with manage_issues.update (labels replace the current set)`
      )
    ),
  };
}

/**
 * Makes an issue blocked by another. GitHub validates the edge: a cycle (the blocking issue is
 * already blocked by this one, directly or through a chain), a self-block and a duplicate are
 * refused as `VALIDATION_FAILED`, with GitHub's reason and the edges to read.
 */
async function addBlocker(
  args: Args<"add_blocker">
): Promise<ActionOutcome<IssueDependency> | ActionOutcome<never>> {
  try {
    const edge = await getPMS(repoScopeOf(args)).issues.addIssueBlocker(
      args.issueId,
      args.blockingIssueId
    );
    return okOutcome(edge, {
      nextActions: [
        nextAction(
          manageIssuesTool,
          {
            action: "list_dependencies",
            issueId: args.issueId,
            dependencyDirection: "blocked_by",
            ...repoScopeArgs(args),
          },
          "Review everything that blocks the issue now"
        ),
      ],
    });
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal?.code !== "VALIDATION_FAILED") throw error;
    return failedOutcome("VALIDATION_FAILED", {
      state: {
        message: refusal.message,
        hint: `GitHub refuses this 'blocked by' edge: it would create a cycle (${args.blockingIssueId} is already blocked by ${args.issueId}, directly or through a chain), block an issue by itself, or already exists. Read the edges of ${args.blockingIssueId} to find the reverse edge.`,
      },
      nextActions: [
        nextAction(
          manageIssuesTool,
          {
            action: "list_dependencies",
            issueId: args.blockingIssueId,
            dependencyDirection: "blocked_by",
            ...repoScopeArgs(args),
          },
          `List what blocks ${args.blockingIssueId}: an edge back to ${args.issueId} is the cycle`
        ),
        nextAction(
          manageIssuesTool,
          {
            action: "list_dependencies",
            issueId: args.issueId,
            dependencyDirection: "blocked_by",
            ...repoScopeArgs(args),
          },
          `List what already blocks ${args.issueId} (the edge may exist)`
        ),
      ],
    });
  }
}

async function createIssue(args: Args<"create">): Promise<ActionOutcome<Issue>> {
  let result: { issue: Issue; typeFailure?: string };
  try {
    result = await getPMS(repoScopeOf(args)).issues.createIssueWithOutcome({
      title: args.title,
      description: args.description ?? "",
      milestoneId: args.milestoneId,
      assignees: args.assignees,
      labels: args.labels,
      priority: args.priority,
      type: args.type,
    });
  } catch (error) {
    // Refused before the issue was written, exactly as `update` refuses it.
    const unknown = unknownIssueTypeOf(error);
    if (!unknown) throw error;
    return unknownIssueTypeOutcome(unknown, args);
  }
  const { issue, typeFailure } = result;
  const created = toPlain(issue);
  const ref = String(issue.number);
  const requestedLabels = [
    ...(args.labels ?? []),
    ...(args.priority ? [`priority:${args.priority}`] : []),
  ];
  const dropped = droppedLabelOutcome(requestedLabels, issue, args);
  if (typeFailure !== undefined && args.type !== undefined) {
    return failedOutcome("ISSUE_TYPE_NOT_SET", {
      data: created,
      failures: [{ target: `#${ref}`, reason: typeFailure }, ...dropped.failures],
      nextActions: [
        ...dropped.nextActions,
        nextAction(
          manageIssuesTool,
          { action: "list_issue_types", ...repoScopeArgs(args) },
          "See which issue types exist"
        ),
        nextAction(
          manageIssuesTool,
          { action: "update", issueId: ref, type: args.type, ...repoScopeArgs(args) },
          `Set the type of the already created issue #${ref} (do not create it again)`
        ),
      ],
    });
  }
  if (dropped.failures.length > 0) {
    return failedOutcome("LABEL_NOT_FOUND", {
      data: created,
      failures: dropped.failures,
      nextActions: [
        ...dropped.nextActions,
        getIssueNextAction(
          ref,
          `Read issue #${ref}; it was created without the missing labels`,
          args
        ),
      ],
    });
  }
  return okOutcome(created, {
    nextActions: [getIssueNextAction(ref, `Read issue #${ref} back, or continue with it`, args)],
  });
}

/** The unknown-issue-type refusal an error stands for, looking through the service's wrapper. */
function unknownIssueTypeOf(error: unknown): UnknownIssueTypeError | undefined {
  if (error instanceof UnknownIssueTypeError) return error;
  return error instanceof Error && error.cause !== undefined
    ? unknownIssueTypeOf(error.cause)
    : undefined;
}

function unknownIssueTypeOutcome(
  error: UnknownIssueTypeError,
  scope: RepoScope
): ActionOutcome<never> {
  return failedOutcome("UNKNOWN_ISSUE_TYPE", {
    state: { requested: error.requested, available: error.available },
    failures: [{ target: error.requested, reason: error.message }],
    nextActions: [
      nextAction(
        manageIssuesTool,
        { action: "list_issue_types", ...repoScopeArgs(scope) },
        "See the issue types this repository's owner defines"
      ),
    ],
  });
}

async function updateIssue(args: Args<"update">): Promise<ActionOutcome<Issue>> {
  const { issueId, title, description, status, milestoneId, assignees, labels, type } = args;
  const changes = { title, description, status, milestoneId, assignees, labels, type };
  if (Object.values(changes).every((value) => value === undefined)) {
    return failedOutcome("NOTHING_TO_UPDATE", {
      state: {
        message:
          "Give at least one of title, description, status, milestoneId, assignees, labels or type.",
      },
    });
  }
  let issue: Issue;
  try {
    issue = await getPMS(repoScopeOf(args)).issues.updateIssue(issueId, changes);
  } catch (error) {
    const unknown = unknownIssueTypeOf(error);
    if (!unknown) throw error;
    return unknownIssueTypeOutcome(unknown, args);
  }
  const dropped = droppedLabelOutcome(labels ?? [], issue, args);
  if (dropped.failures.length > 0) {
    return failedOutcome("LABEL_NOT_FOUND", {
      data: toPlain(issue),
      failures: dropped.failures,
      nextActions: dropped.nextActions,
    });
  }
  return okOutcome(toPlain(issue), {
    nextActions: [
      getIssueNextAction(
        String(issue.number),
        `Read issue #${issue.number} after the change`,
        args
      ),
    ],
  });
}

async function createComment(args: Args<"create_comment">): Promise<ActionOutcome<IssueComment>> {
  const comment = await getPMS(repoScopeOf(args)).issues.createIssueComment({
    issueNumber: args.issueNumber,
    body: args.body,
  });
  return okOutcome(comment, {
    nextActions: [
      nextAction(
        manageIssuesTool,
        { action: "list_comments", issueNumber: args.issueNumber, ...repoScopeArgs(args) },
        `Read the conversation on #${args.issueNumber}`
      ),
    ],
  });
}

async function createDraft(args: Args<"create_draft">) {
  const draft = await getPMS().issues.createDraftIssue({
    projectId: args.projectId,
    title: args.title,
    body: args.body,
    assigneeIds: args.assigneeIds,
  });
  return okOutcome(draft, {
    nextActions: [
      nextAction(
        manageIssuesTool,
        { action: "convert_draft", itemId: draft.itemId },
        "Turn the draft into a real issue when it is ready to be worked"
      ),
    ],
  });
}

async function convertDraft(args: Args<"convert_draft">) {
  const { owner, repo } = getRepoFactory(args).getConfig();
  const converted = await new ProjectItemService(createGitHubFactory()).convertDraftIssue({
    itemId: args.itemId,
    owner,
    repo,
  });
  return okOutcome(converted, {
    nextActions: [
      getIssueNextAction(
        String(converted.issueNumber),
        `Read the new issue #${converted.issueNumber}`,
        args
      ),
    ],
  });
}

async function addSubIssue(args: Args<"add_sub_issue">) {
  const result = await subIssues(repoScopeOf(args)).addSubIssue(
    args.parentIssueNumber,
    args.subIssueNumber,
    args.replaceParent
  );
  return okOutcome(result, {
    nextActions: [
      nextAction(
        manageIssuesTool,
        { action: "list_sub_issues", issueNumber: args.parentIssueNumber, ...repoScopeArgs(args) },
        `Review the sub-issues of #${args.parentIssueNumber}`
      ),
    ],
  });
}

async function dispatchManageIssues(args: ManageIssuesArgs): Promise<unknown> {
  const svc = getPMS(repoScopeOf(args)).issues;

  switch (args.action) {
    case "create":
      return createIssue(args);
    case "list": {
      const page = await svc.listIssuesPaged({
        status: args.status,
        milestone: args.milestone,
        labels: args.labels,
        assignee: args.assignee,
        sort: args.sort,
        direction: args.direction,
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(toPlain(page), args.view, toIssueSummary);
    }
    case "get": {
      const issue = await svc.getIssue(args.issueId);
      if (!issue) throw new ResourceNotFoundError(ResourceType.ISSUE, args.issueId);
      return toPlain(issue);
    }
    case "update":
      return updateIssue(args);
    case "search_advanced": {
      const page = await new ProjectSearchService(createGitHubFactory()).searchIssuesPage({
        query: args.query,
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(page, args.view, toSearchSummary);
    }

    // ── Comments ─────────────────────────────────────────────────
    case "create_comment":
      return createComment(args);
    case "update_comment": {
      const comment = await svc.updateIssueComment({ commentId: args.commentId, body: args.body });
      return okOutcome(comment);
    }
    case "delete_comment":
      if (args.dryRun) return previewRemoval(`Would delete comment ${args.commentId}`);
      return okOutcome(await svc.deleteIssueComment({ commentId: args.commentId }));
    case "list_comments": {
      const page = await svc.listIssueCommentsPage({
        issueNumber: args.issueNumber,
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(page, args.view, toCommentSummary);
    }

    // ── Draft issues ─────────────────────────────────────────────
    case "create_draft":
      return createDraft(args);
    case "update_draft":
      return okOutcome(
        await svc.updateDraftIssue({
          draftIssueId: args.draftIssueId,
          title: args.title,
          body: args.body,
          assigneeIds: args.assigneeIds,
        })
      );
    case "delete_draft":
      if (args.dryRun) {
        return previewRemoval(
          `Would delete draft item ${args.itemId} from project ${args.projectId}`
        );
      }
      return refusable(
        async () =>
          okOutcome(await svc.deleteDraftIssue({ projectId: args.projectId, itemId: args.itemId })),
        {
          NOT_FOUND: {
            code: "DRAFT_NOT_FOUND",
            hint: "The draft item does not exist (already deleted?): pass a project item id (PVTI_…) from manage_project list_items.",
          },
        }
      );
    case "convert_draft":
      return convertDraft(args);

    // ── Sub-issues ───────────────────────────────────────────────
    case "add_sub_issue":
      return addSubIssue(args);
    case "list_sub_issues": {
      const page = await subIssues(repoScopeOf(args)).listSubIssuesPage(args.issueNumber, {
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(page, args.view, toSubIssueSummary);
    }
    case "get_parent_issue": {
      const parent = await subIssues(repoScopeOf(args)).getParentIssue(args.issueNumber);
      return { parent };
    }
    case "reprioritize_sub_issue":
      return refusable(
        async () =>
          okOutcome(
            await subIssues(repoScopeOf(args)).reprioritizeSubIssue(
              args.parentIssueNumber,
              args.subIssueNumber,
              args.afterIssueNumber
            )
          ),
        { NOT_FOUND: SUB_ISSUE_NOT_FOUND }
      );
    case "remove_sub_issue":
      if (args.dryRun) {
        return previewRemoval(
          `Would unlink issue #${args.subIssueNumber} from parent #${args.parentIssueNumber}`
        );
      }
      return refusable(
        async () => {
          await subIssues(repoScopeOf(args)).removeSubIssue(
            args.parentIssueNumber,
            args.subIssueNumber
          );
          return okOutcome({
            success: true,
            message: `Removed issue #${args.subIssueNumber} as sub-issue of #${args.parentIssueNumber}`,
          });
        },
        { NOT_FOUND: SUB_ISSUE_NOT_FOUND }
      );

    // ── Dependencies and types ───────────────────────────────────
    case "list_dependencies": {
      const page = await svc.listIssueBlockersPage(args.issueId, args.dependencyDirection);
      return projectList(page, args.view, toDependencySummary);
    }
    case "add_blocker":
      return addBlocker(args);
    case "remove_blocker":
      if (args.dryRun) {
        return okOutcome({
          issueId: args.issueId,
          blockingIssueId: args.blockingIssueId,
          message: `Would remove the 'blocked by' edge ${args.issueId} <- ${args.blockingIssueId}; nothing was changed`,
          dryRun: true,
        });
      }
      return refusable(
        async () => {
          await svc.removeIssueBlocker(args.issueId, args.blockingIssueId);
          return okOutcome({
            issueId: args.issueId,
            blockingIssueId: args.blockingIssueId,
            message: "Blocker removed",
          });
        },
        {
          NOT_FOUND: {
            code: "DEPENDENCY_NOT_FOUND",
            hint: "No such 'blocked by' edge (an issue is missing or the edge is already removed): list the edges with list_dependencies.",
          },
        }
      );
    case "list_issue_types":
      return projectList(await svc.listIssueTypesPage(), args.view, toIssueTypeSummary);
    default:
      return unknownAction("manage_issues", (args as { action: string }).action);
  }
}
