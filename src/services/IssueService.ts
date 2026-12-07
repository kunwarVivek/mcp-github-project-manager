import {
  connectionAfterFromCursor,
  type ListResult,
  listFromConnection,
  listFromRestPage,
  makeListResult,
  restPageFromCursor,
} from "../domain/contract";
import { ResourceStatus } from "../domain/resource-types";
import type {
  CreateIssue,
  Issue,
  IssueDependency,
  IssuePage,
  IssueProjectMembership,
  IssueTypeDefinition,
} from "../domain/types";
import { parseResourceStatus } from "../domain/utils/StatusParser";
import type { GitHubRepositoryFactory } from "../infrastructure/github/GitHubRepositoryFactory";
import type {
  DraftIssue,
  GitHubDraftIssueRepository,
} from "../infrastructure/github/repositories/GitHubDraftIssueRepository";
import type {
  GitHubIssueCommentRepository,
  IssueComment,
} from "../infrastructure/github/repositories/GitHubIssueCommentRepository";
import type { GitHubIssueRepository } from "../infrastructure/github/repositories/GitHubIssueRepository";
import {
  currentIdempotencyScope,
  IdempotencyConflictError,
  type IdempotencyScope,
  idempotencyMarker,
  matchIdempotencyMarker,
} from "../infrastructure/idempotency/IdempotencyStore";
import { safeCall } from "./utils/safeCall";

export type { DraftIssue, IssueComment };

export interface ListIssuesOptions {
  status?: string;
  milestone?: string;
  labels?: string[];
  assignee?: string;
  sort?: string;
  direction?: string;
  limit?: number;
}

/**
 * IssueService handles issue CRUD, issue comments, and Projects v2 draft issues.
 *
 * Extracted from ProjectManagementService (which now delegates to it) to provide
 * a focused, testable interface for issue-related operations. Can be instantiated
 * directly with a GitHubRepositoryFactory or via dependency injection.
 */
export class IssueService {
  private readonly factory: GitHubRepositoryFactory;

  constructor(factory: GitHubRepositoryFactory) {
    this.factory = factory;
  }

  private get issueRepo(): GitHubIssueRepository {
    return this.factory.createIssueRepository();
  }

  private get commentRepo(): GitHubIssueCommentRepository {
    return this.factory.createIssueCommentRepository();
  }

  private get draftRepo(): GitHubDraftIssueRepository {
    return this.factory.createDraftIssueRepository();
  }

  async createIssue(data: {
    title: string;
    description: string;
    milestoneId?: string;
    assignees?: string[];
    labels?: string[];
    priority?: string;
    type?: string;
  }): Promise<Issue> {
    const { issue, typeFailure } = await this.createIssueWithOutcome(data);
    if (typeFailure !== undefined) {
      throw new Error(
        `Issue #${issue.number} was created but setting its type to "${data.type}" failed: ${typeFailure}`
      );
    }
    return issue;
  }

  /**
   * Creates an issue and reports a partial failure instead of throwing: the
   * issue exists even when its organization issue type could not be set, and
   * `typeFailure` then carries GitHub's reason (the caller must not retry the
   * create: that would make a duplicate).
   */
  async createIssueWithOutcome(data: {
    title: string;
    description: string;
    milestoneId?: string;
    assignees?: string[];
    labels?: string[];
    priority?: string;
    type?: string;
  }): Promise<{ issue: Issue; typeFailure?: string }> {
    // An idempotent create (see IdempotencyStore) first looks for the issue an earlier call
    // with this key made, so a retry after a restart or on another replica does not duplicate
    // it; otherwise the issue is stamped with the key's hidden marker.
    const scope = currentIdempotencyScope();
    if (scope) {
      const existing = await safeCall(() => this.findIssueByIdempotencyKey(scope));
      // Outside safeCall: a key reused with other arguments is the caller's error, not a GitHub one.
      if (existing === "conflict") throw new IdempotencyConflictError(scope.key);
      if (existing) {
        scope.recovered = true;
        return { issue: existing };
      }
    }
    return safeCall(async () => {
      const labels = [...(data.labels ?? [])];
      if (data.priority) labels.push(`priority:${data.priority}`);

      const issueData: CreateIssue = {
        title: data.title,
        description: scope
          ? `${data.description}\n\n${idempotencyMarker(scope)}`
          : data.description,
        assignees: data.assignees || [],
        labels,
        milestoneId: data.milestoneId,
      };

      const issue = await this.issueRepo.create(issueData);
      if (!data.type) return { issue };

      // Native-first: the organization issue type is a separate write. Only when
      // GitHub has no such native type does the repository fall back to a
      // `type:<name>` label, and that fallback is visible on the returned issue.
      let applied: IssueTypeDefinition | null;
      try {
        applied = await this.issueRepo.setIssueType(String(issue.number), data.type);
      } catch (error) {
        return { issue, typeFailure: error instanceof Error ? error.message : String(error) };
      }
      if (!applied) return { issue };
      return {
        issue:
          applied.source === "label"
            ? { ...issue, labels: [...issue.labels, `type:${applied.name.toLowerCase()}`] }
            : { ...issue, issueTypeName: applied.name, issueTypeId: applied.id },
      };
    });
  }

  /**
   * The issue an earlier create with `scope.key` made, found by its hidden body marker among
   * the repository's 200 most recently created issues. The same key on a different request
   * is a conflict, exactly as for the in-memory store.
   */
  private async findIssueByIdempotencyKey(
    scope: IdempotencyScope
  ): Promise<Issue | "conflict" | undefined> {
    const octokit = this.factory.getOctokit();
    const { owner, repo } = this.factory.getConfig();
    for (let page = 1; page <= 2; page++) {
      const { data } = await octokit.rest.issues.listForRepo({
        owner,
        repo,
        state: "all",
        sort: "created",
        direction: "desc",
        per_page: 100,
        page,
      });
      for (const item of data) {
        if (item.pull_request) continue;
        const match = matchIdempotencyMarker(item.body, scope);
        if (match === "none") continue;
        if (match === "different") return "conflict";
        const issue = await this.issueRepo.findById(String(item.number));
        if (issue) return issue;
      }
      if (data.length < 100) break;
    }
    return undefined;
  }

  /**
   * Lists issues. Status, labels, assignee, milestone and ordering are applied
   * by GitHub, so the result is correct for repositories with any number of
   * issues. Use {@link listIssuesPage} to also learn the total and whether the
   * list was truncated.
   */
  async listIssues(options: ListIssuesOptions = {}): Promise<Issue[]> {
    return (await this.listIssuesPage(options)).issues;
  }

  /** Like {@link listIssues}, with `totalCount` and `truncated` for the same filters. */
  async listIssuesPage(options: ListIssuesOptions = {}): Promise<IssuePage> {
    return safeCall(async () => {
      const {
        status = "open",
        milestone,
        labels = [],
        assignee,
        sort = "created",
        direction = "desc",
        limit = 30,
      } = options;

      const resourceStatus = status === "all" ? undefined : parseResourceStatus(status, "issue");
      const state =
        resourceStatus === undefined
          ? "all"
          : resourceStatus === ResourceStatus.CLOSED || resourceStatus === ResourceStatus.COMPLETED
            ? "closed"
            : "open";

      return this.issueRepo.findPage({
        state,
        labels,
        assignee,
        milestoneId: milestone,
        sort: sort === "updated" ? "updated" : "created",
        direction: direction === "asc" ? "asc" : "desc",
        limit,
      });
    });
  }

  async getIssue(issueId: string): Promise<Issue | null> {
    return safeCall(async () => {
      const issue = await this.issueRepo.findById(issueId);
      // Return plain object for MCP compatibility
      return issue;
    });
  }

  /**
   * One page of issues as a `ListResult`. Status, labels, assignee, milestone
   * and ordering run on GitHub, so the page and `total` are right for a
   * repository of any size. `cursor` is the `pageInfo.nextCursor` of the
   * previous page (foreign or malformed: `ValidationError`); `total` is the
   * number of matches, reported on the first page.
   *
   * `milestone` and `assignee` take the sentinels `none` (has none) and `*`
   * (has any); a milestone is a number or a node id.
   */
  async listIssuesPaged(options: {
    status?: string;
    milestone?: string;
    labels?: string[];
    assignee?: string;
    sort?: "created" | "updated";
    direction?: "asc" | "desc";
    limit: number;
    cursor?: string;
  }): Promise<ListResult<Issue>> {
    return safeCall(async () => {
      const status = options.status ?? "open";
      const resourceStatus = status === "all" ? undefined : parseResourceStatus(status, "issue");
      const state =
        resourceStatus === undefined
          ? "all"
          : resourceStatus === ResourceStatus.CLOSED || resourceStatus === ResourceStatus.COMPLETED
            ? "closed"
            : "open";
      const page = await this.issueRepo.findIssuePage({
        state,
        labels: options.labels,
        assignee: options.assignee,
        milestoneId: options.milestone,
        sort: options.sort,
        direction: options.direction,
        limit: options.limit,
        after: connectionAfterFromCursor(options.cursor),
      });
      return listFromConnection(page, (issue) => issue, { cursor: options.cursor });
    });
  }

  async updateIssue(
    issueId: string,
    updates: {
      title?: string;
      description?: string;
      status?: string;
      milestoneId?: string | null;
      assignees?: string[];
      labels?: string[];
      type?: string;
    }
  ): Promise<Issue> {
    return safeCall(async () => {
      const data: Partial<Issue> = {};
      if (updates.title) data.title = updates.title;
      if (updates.description) data.description = updates.description;
      if (updates.status) {
        data.status = parseResourceStatus(updates.status, "issue");
      }
      if (updates.assignees) data.assignees = updates.assignees;
      if (updates.labels) data.labels = updates.labels;
      if (updates.milestoneId === null) {
        data.milestoneId = undefined;
      } else if (updates.milestoneId !== undefined) {
        data.milestoneId = updates.milestoneId;
      }

      const issue = await this.issueRepo.update(issueId, data);
      // The issue type is a separate write: the native organization issue
      // type is not part of the issue update input.
      if (updates.type) {
        await this.issueRepo.setIssueType(issueId, updates.type);
      }
      // Return plain object for MCP compatibility
      return issue;
    });
  }

  /**
   * The native "blocked by" edges of an issue.
   *
   * `direction` selects which side of the edge is read: `blocked_by` are the
   * issues that block this one, `blocking` are the issues this one blocks.
   * The edges that predate the native API (`blocked-by:#123` labels) are
   * merged into the answer, so a board wired up before the native edge
   * exists keeps working.
   */
  async listIssueBlockers(
    issueId: string,
    direction: "blocked_by" | "blocking" = "blocked_by"
  ): Promise<IssueDependency[]> {
    return safeCall(async () => {
      return direction === "blocking"
        ? await this.issueRepo.listBlocking(issueId)
        : await this.issueRepo.listBlockers(issueId);
    });
  }

  /** Makes an issue blocked by another one (native edge). */
  async addIssueBlocker(issueId: string, blockingIssueId: string): Promise<IssueDependency> {
    return safeCall(async () => this.issueRepo.addBlocker(issueId, blockingIssueId));
  }

  /** Removes a native "blocked by" edge. */
  async removeIssueBlocker(issueId: string, blockingIssueId: string): Promise<void> {
    return safeCall(async () => this.issueRepo.removeBlocker(issueId, blockingIssueId));
  }

  /** The issue types the organization defines. */
  async listIssueTypes(): Promise<IssueTypeDefinition[]> {
    return safeCall(async () => this.issueRepo.listIssueTypes());
  }

  /**
   * Sets the issue type.
   *
   * The native organization issue type is written when the deployment knows
   * it; otherwise the `type:<name>` label emulation is used.
   */
  async setIssueType(issueId: string, issueType: string): Promise<IssueTypeDefinition | null> {
    return safeCall(async () => this.issueRepo.setIssueType(issueId, issueType));
  }

  /** The projects an issue is tracked on (native reverse membership). */
  async getIssueProjectMembership(issueId: string): Promise<IssueProjectMembership> {
    return safeCall(async () => this.issueRepo.getProjectMembership(issueId));
  }

  async createIssueComment(data: { issueNumber: number; body: string }): Promise<IssueComment> {
    return safeCall(async () => this.commentRepo.create(data.issueNumber, data.body));
  }

  async updateIssueComment(data: { commentId: number; body: string }): Promise<IssueComment> {
    return safeCall(async () => this.commentRepo.update(data.commentId, data.body));
  }

  async deleteIssueComment(data: {
    commentId: number;
  }): Promise<{ success: boolean; message: string }> {
    return safeCall(async () => {
      await this.commentRepo.delete(data.commentId);
      return { success: true, message: `Comment ${data.commentId} deleted successfully` };
    });
  }

  async listIssueComments(data: { issueNumber: number; limit?: number }): Promise<IssueComment[]> {
    return safeCall(async () => this.commentRepo.list(data.issueNumber, data.limit || 30));
  }

  /**
   * One page of an issue's comments, oldest first, as a `ListResult`. `cursor`
   * is the `pageInfo.nextCursor` of the previous page; a foreign or malformed
   * one is a `ValidationError`, never a silent restart.
   */
  async listIssueCommentsPage(data: {
    issueNumber: number;
    limit: number;
    cursor?: string;
  }): Promise<ListResult<IssueComment>> {
    return safeCall(async () => {
      const page = restPageFromCursor(data.cursor);
      const result = await this.commentRepo.listPage(data.issueNumber, {
        page,
        perPage: data.limit,
      });
      return listFromRestPage(result.items, {
        page,
        perPage: data.limit,
        hasNext: result.hasNext,
      });
    });
  }

  /**
   * Every blocking edge of an issue as a complete `ListResult` (an issue has few
   * edges; nothing is capped). See {@link listIssueBlockers} for `direction`.
   */
  async listIssueBlockersPage(
    issueId: string,
    direction: "blocked_by" | "blocking" = "blocked_by"
  ): Promise<ListResult<IssueDependency>> {
    const edges = await this.listIssueBlockers(issueId, direction);
    return makeListResult(edges, { total: edges.length, view: "detail" });
  }

  /** The organization's issue types as a complete `ListResult`. */
  async listIssueTypesPage(): Promise<ListResult<IssueTypeDefinition>> {
    const types = await this.listIssueTypes();
    return makeListResult(types, { total: types.length, view: "detail" });
  }

  async createDraftIssue(data: {
    projectId: string;
    title: string;
    body?: string;
    assigneeIds?: string[];
  }): Promise<DraftIssue> {
    return safeCall(async () => this.draftRepo.create(data));
  }

  async updateDraftIssue(data: {
    draftIssueId: string;
    title?: string;
    body?: string;
    assigneeIds?: string[];
  }): Promise<Omit<DraftIssue, "itemId">> {
    return safeCall(async () => this.draftRepo.update(data));
  }

  /** Delete a draft by deleting its project item (`PVTI_…`). */
  async deleteDraftIssue(data: {
    projectId: string;
    itemId: string;
  }): Promise<{ success: boolean; message: string }> {
    return safeCall(async () => {
      await this.draftRepo.delete(data.projectId, data.itemId);
      return { success: true, message: `Draft item ${data.itemId} deleted successfully` };
    });
  }
}
