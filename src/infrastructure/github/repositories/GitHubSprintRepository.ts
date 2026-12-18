import { IntegrationError, ValidationError } from "../../../domain/errors";
import { parseRepoRef, sameRepo } from "../../../domain/repo-ref";
import {
  ResourceNotFoundError,
  ResourceStatus,
  ResourceType,
} from "../../../domain/resource-types";
import type {
  CreateSprint,
  Issue,
  IssueId,
  Sprint,
  SprintId,
  SprintIssueOutcome,
  SprintItem,
  SprintItemList,
  SprintRepository,
} from "../../../domain/types";
import type { GitHubConfig } from "../GitHubConfig"; // Import the class, not the interface
import { projectFieldUnionSelection } from "../project-field-fragments";
import type { OctokitInstance } from "../types";
import { mapWithConcurrency } from "../util/mapWithConcurrency";
import { BaseGitHubRepository } from "./BaseRepository";
import { GitHubIssueRepository } from "./GitHubIssueRepository";
import { SNAPSHOT_DEFAULT_MAX_ITEMS } from "./GitHubProjectSnapshotRepository";

/** Board scans stop here, like the snapshot's: a larger board is reported truncated, never read unbounded. */
const SPRINT_BOARD_MAX_ITEMS = SNAPSHOT_DEFAULT_MAX_ITEMS;
/** Concurrent issue reads when hydrating a sprint's issues (secondary rate limit guard). */
const ISSUE_READ_CONCURRENCY = 5;

interface IterationNode {
  id: string;
  title: string;
  startDate: string;
  duration: number;
}

/** One iteration field of a project, with its iterations. */
interface IterationFieldInfo {
  fieldId: string;
  fieldName: string;
  iterations: IterationNode[];
}

interface IterationFieldNode {
  id?: string;
  name?: string;
  configuration?: { iterations: IterationNode[] };
}

/** A project item that carries an issue, with its value on the iteration field. */
interface ProjectIssueItem extends SprintItem {
  /** `owner/repo` of the issue: a board holds issues of several repositories. */
  repo: string;
  iterationId: string | null;
}

const ITERATION_FIELD_QUERY = (projectFields: string) => `
  query($id: ID!) {
    node(id: $id) {
      ... on ProjectV2 {
        id
        fields(first: 100) {
          nodes {
            ${projectFields}
          }
        }
      }
    }
  }
`;

const ITERATIONS_SELECTION = projectFieldUnionSelection({
  iteration: `configuration {
    ... on ProjectV2IterationFieldConfiguration {
      iterations { id title startDate duration }
    }
  }`,
});

const UPDATE_ITERATION_FIELD_MUTATION = `
  mutation($input: UpdateProjectV2FieldInput!) {
    updateProjectV2Field(input: $input) {
      projectV2Field {
        ... on ProjectV2IterationField {
          id
          configuration {
            ... on ProjectV2IterationFieldConfiguration {
              iterations { id title startDate duration }
            }
          }
        }
      }
    }
  }
`;

/** Items of a project with their value on the (named) iteration field; paginated. */
const SPRINT_ITEMS_QUERY = `
  query($projectId: ID!, $fieldName: String!, $after: String) {
    node(id: $projectId) {
      ... on ProjectV2 {
        items(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            content { ... on Issue { id number state repository { nameWithOwner } } }
            sprintValue: fieldValueByName(name: $fieldName) {
              ... on ProjectV2ItemFieldIterationValue { iterationId }
            }
          }
        }
      }
    }
  }
`;

const ADD_ITEM_MUTATION = `
  mutation($input: AddProjectV2ItemByIdInput!) {
    addProjectV2ItemById(input: $input) {
      item { id content { ... on Issue { id number state repository { nameWithOwner } } } }
    }
  }
`;

const SET_ITERATION_MUTATION = `
  mutation($input: UpdateProjectV2ItemFieldValueInput!) {
    updateProjectV2ItemFieldValue(input: $input) {
      projectV2Item { id }
    }
  }
`;

const CLEAR_ITERATION_MUTATION = `
  mutation($input: ClearProjectV2ItemFieldValueInput!) {
    clearProjectV2ItemFieldValue(input: $input) {
      projectV2Item { id }
    }
  }
`;

// Note: GitHub Projects V2 API doesn't support creating individual iterations
// Iterations are managed through the project's iteration field configuration

const DAY_MS = 1000 * 60 * 60 * 24;

/** Midnight UTC of the given date - GitHub stores iteration dates as plain days. */
function startOfDayUtc(value: string | Date): Date {
  const date = typeof value === "string" ? new Date(value) : value;
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** `days` days after `start` (UTC days). */
function addDaysUtc(start: Date, days: number): Date {
  return new Date(start.getTime() + days * DAY_MS);
}

/**
 * Where a new iteration may start.
 *
 * GitHub drops iterations it does not accept, and it does so SILENTLY: the
 * mutation succeeds, the response simply does not contain the new iteration,
 * and the caller sees "Iteration X was not found after creation". Verified
 * against the live API, two things make GitHub drop an iteration:
 *
 *  1. It overlaps an existing one - GitHub keeps ONE iteration per start
 *     date, so a new sprint that starts on a day already taken is ignored.
 *  2. It starts in the PAST - an iteration with a start date before today
 *     comes back as an empty list.
 *
 * So the effective start is the latest of: the requested start, today, and
 * the end of the last existing iteration. Sprints are sequential, so a new
 * sprint starts when the last one ends. The caller sees the effective start
 * in the result, so a clamped date is visible rather than silent.
 */
export function nextIterationStart(
  requestedStart: string | Date,
  existingIterations: Array<{ startDate: string; duration: number }>
): Date {
  const wanted = startOfDayUtc(requestedStart);
  const today = startOfDayUtc(new Date());
  const lastEnd = existingIterations.reduce<Date>((latest, iteration) => {
    const iterationEnd = addDaysUtc(startOfDayUtc(iteration.startDate), iteration.duration);
    return iterationEnd.getTime() > latest.getTime() ? iterationEnd : latest;
  }, new Date(0));

  const start = wanted.getTime() > today.getTime() ? wanted : today;
  return lastEnd.getTime() > start.getTime() ? lastEnd : start;
}

const isoDay = (date: Date): string => date.toISOString().split("T")[0];

/**
 * `Sprint.endDate` is the LAST day of the sprint, inclusive (as GitHub's UI shows an iteration of
 * 14 days from Dec 17 as "Dec 17 - Dec 30"). Storage is half-open: `[start, start + duration)`.
 * These two convert between the views.
 */

/** Number of days of a sprint that runs from `start` to the last day `lastDay`, both inclusive. */
function inclusiveDays(start: Date, lastDay: Date): number {
  return Math.round((lastDay.getTime() - start.getTime()) / DAY_MS) + 1;
}

/** The last instant of the sprint's last day, so `now <= endDate` holds all through that day. */
function lastMomentOf(start: Date, duration: number): Date {
  return new Date(addDaysUtc(start, duration).getTime() - 1);
}

/**
 * GitHub silently DROPS an iteration that overlaps another one. Returns the
 * first overlapping pair (iterations occupy `[start, start + duration)`, so
 * back-to-back sprints do not overlap), or null.
 */
export function findIterationOverlap(
  iterations: IterationNode[]
): [IterationNode, IterationNode] | null {
  const spans = iterations
    .map((iteration) => {
      const start = startOfDayUtc(iteration.startDate).getTime();
      return { iteration, start, end: start + iteration.duration * DAY_MS };
    })
    .sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].start < spans[i - 1].end) {
      return [spans[i - 1].iteration, spans[i].iteration];
    }
  }
  return null;
}

function describeIteration(iteration: IterationNode): string {
  const start = startOfDayUtc(iteration.startDate);
  return `"${iteration.title}" (${isoDay(start)} to ${isoDay(lastMomentOf(start, iteration.duration))})`;
}

interface SprintContext {
  projectId: string;
  field: IterationFieldInfo;
  items: ProjectIssueItem[];
  /** The board scan hit the cap: `items` may be incomplete. */
  truncated: boolean;
}

const isIssueNumber = (ref: string): boolean => /^\d+$/.test(ref);

export class GitHubSprintRepository extends BaseGitHubRepository implements SprintRepository {
  private readonly factory: { createIssueRepository: () => GitHubIssueRepository };

  constructor(octokit: OctokitInstance, config: GitHubConfig) {
    super(octokit, config);
    // We need to add a factory field to the class in order to create other repositories
    this.factory = {
      createIssueRepository: () => {
        return new GitHubIssueRepository(octokit, config);
      },
    };
  }

  /**
   * A sprint is an iteration of ONE project's iteration field, so every
   * operation needs an explicit project. There is deliberately no "newest
   * project" fallback: it let any later-created project steal sprint
   * operations.
   */
  private resolveProjectId(projectId?: string): string {
    const resolved = projectId || this.config.projectId;
    if (!resolved) {
      throw new ValidationError(
        "projectId is required: sprints are iterations of a specific GitHub project's iteration field"
      );
    }
    return resolved;
  }

  /** All iteration fields of a project (normally one), each with its iterations. */
  private async loadIterationFields(projectId: string): Promise<IterationFieldInfo[]> {
    const response = await this.graphql<{
      node: { id?: string; fields?: { nodes: IterationFieldNode[] } } | null;
    }>(ITERATION_FIELD_QUERY(ITERATIONS_SELECTION), { id: projectId });

    if (!response.node?.fields) {
      throw new ResourceNotFoundError(ResourceType.PROJECT, projectId);
    }
    const result: IterationFieldInfo[] = [];
    for (const field of response.node.fields.nodes ?? []) {
      if (field.configuration?.iterations && field.id) {
        result.push({
          fieldId: field.id,
          fieldName: field.name ?? "Sprint",
          iterations: field.configuration.iterations,
        });
      }
    }
    return result;
  }

  /**
   * The issue items of the project (paginated, capped at `SPRINT_BOARD_MAX_ITEMS`
   * board items) with their value on `fieldName`. `truncated` means the board is larger.
   */
  private async loadIssueItems(
    projectId: string,
    fieldName: string
  ): Promise<{ items: ProjectIssueItem[]; truncated: boolean }> {
    const items: ProjectIssueItem[] = [];
    let scanned = 0;
    let truncated = false;
    let after: string | null = null;
    do {
      const response: {
        node: {
          items?: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: Array<{
              id: string;
              content: {
                id?: string;
                number?: number;
                state?: string;
                repository?: { nameWithOwner: string };
              } | null;
              sprintValue: { iterationId?: string } | null;
            } | null>;
          };
        } | null;
      } = await this.graphql(SPRINT_ITEMS_QUERY, { projectId, fieldName, after });

      const page = response.node?.items;
      if (!page) {
        throw new ResourceNotFoundError(ResourceType.PROJECT, projectId);
      }
      for (const node of page.nodes) {
        const content = node?.content;
        if (node && content?.id && content.number !== undefined) {
          items.push({
            itemId: node.id,
            issueId: content.id,
            issueNumber: content.number,
            state: content.state ?? "OPEN",
            repo: content.repository?.nameWithOwner ?? "",
            iterationId: node.sprintValue?.iterationId ?? null,
          });
        }
      }
      scanned += page.nodes.length;
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      if (after && scanned >= SPRINT_BOARD_MAX_ITEMS) {
        truncated = true;
        this.logger.warn(
          `Project ${projectId} board exceeds ${SPRINT_BOARD_MAX_ITEMS} items; sprint scan truncated`
        );
        break;
      }
    } while (after);
    return { items, truncated };
  }

  /** Locate the iteration field that owns `sprintId` and load its items. */
  private async loadSprintContext(
    sprintId: SprintId,
    projectId?: string,
    withItems = true
  ): Promise<SprintContext> {
    const resolved = this.resolveProjectId(projectId);
    const fields = await this.loadIterationFields(resolved);
    const field = fields.find((candidate) =>
      candidate.iterations.some((iteration) => iteration.id === sprintId)
    );
    if (!field) {
      throw new ResourceNotFoundError(ResourceType.SPRINT, sprintId);
    }
    const { items, truncated } = withItems
      ? await this.loadIssueItems(resolved, field.fieldName)
      : { items: [], truncated: false };
    return { projectId: resolved, field, items, truncated };
  }

  /**
   * `updateProjectV2Field` REPLACES the iteration list. Always send the full
   * list WITH ids (GitHub keeps iterations whose id it recognises) and return
   * what GitHub actually stored - it drops iterations silently.
   */
  private async writeIterations(
    fieldId: string,
    iterations: IterationNode[]
  ): Promise<IterationNode[]> {
    const anchor = iterations
      .slice()
      .sort(
        (a, b) => startOfDayUtc(a.startDate).getTime() - startOfDayUtc(b.startDate).getTime()
      )[0];
    const response = await this.graphql<{
      updateProjectV2Field: {
        projectV2Field: { configuration?: { iterations: IterationNode[] } } | null;
      } | null;
    }>(UPDATE_ITERATION_FIELD_MUTATION, {
      input: {
        fieldId,
        iterationConfiguration: {
          startDate: anchor?.startDate ?? isoDay(new Date()),
          duration: anchor?.duration ?? 14,
          iterations: iterations.map((iteration) => ({
            ...(iteration.id ? { id: iteration.id } : {}),
            title: iteration.title,
            startDate: iteration.startDate,
            duration: iteration.duration,
          })),
        },
      },
    });
    const stored = response.updateProjectV2Field?.projectV2Field?.configuration?.iterations;
    if (!stored) {
      throw new IntegrationError(
        "GitHub did not return the iteration configuration after updating the field",
        "github"
      );
    }
    return stored;
  }

  async create(data: CreateSprint): Promise<Sprint> {
    const projectId = this.resolveProjectId(data.projectId);
    // Find the target project's iteration field, creating one if needed
    const { fieldId, existingIterations } = await this.ensureIterationField(projectId);

    // Where the new iteration may start.
    //
    // GitHub keeps ONE iteration per start date: an iteration that overlaps
    // an existing one is silently dropped by the API, and the only symptom is
    // "Iteration X was not found after creation" (verified against the live
    // API - the mutation succeeds and the response simply does not contain the
    // new iteration). Sprints are sequential, so a new sprint starts when the
    // last one ends, unless the caller asked for a later start anyway.
    const startDate = nextIterationStart(data.startDate, existingIterations);

    // `endDate` is the last day, inclusive: a sprint from Dec 17 to Dec 30 lasts 14 days and a
    // one-day sprint ends the day it starts. When the start slid past the requested end (a start
    // in the past, or taken by an earlier iteration) the end cannot be honoured, so the sprint
    // keeps the length that was asked for.
    const requestedStart = startOfDayUtc(data.startDate);
    const endDate = startOfDayUtc(data.endDate);
    if (endDate.getTime() < requestedStart.getTime()) {
      throw new ValidationError("Sprint endDate must not be before its startDate");
    }
    const durationDays =
      endDate.getTime() >= startDate.getTime()
        ? inclusiveDays(startDate, endDate)
        : inclusiveDays(requestedStart, endDate);

    const existingIds = new Set(existingIterations.map((iteration) => iteration.id));
    const stored = await this.writeIterations(fieldId, [
      ...existingIterations,
      { id: "", title: data.title, startDate: isoDay(startDate), duration: durationDays },
    ]);

    // The new iteration is the one whose id GitHub just minted.
    const created =
      stored.find((iteration) => !existingIds.has(iteration.id)) ??
      stored.find((iteration) => iteration.title === data.title);
    if (!created) {
      throw new Error(`Iteration "${data.title}" was not found after creation`);
    }

    return this.toSprint(created, projectId, []);
  }

  /** Find or create the iteration field on the given project. */
  private async ensureIterationField(targetProjectId: string): Promise<{
    fieldId: string;
    projectId: string;
    existingIterations: IterationNode[];
  }> {
    const fields = await this.loadIterationFields(targetProjectId);
    const iterField = fields[0];
    if (iterField) {
      return {
        fieldId: iterField.fieldId,
        projectId: targetProjectId,
        existingIterations: iterField.iterations,
      };
    }

    // No iteration field — create one
    const createMutation = `
      mutation($input: CreateProjectV2FieldInput!) {
        createProjectV2Field(input: $input) {
          projectV2Field {
            ... on ProjectV2IterationField {
              id
              configuration {
                ... on ProjectV2IterationFieldConfiguration {
                  iterations { id title startDate duration }
                }
              }
            }
          }
        }
      }
    `;

    const createResult = await this.graphql<{
      createProjectV2Field: {
        projectV2Field: { id: string; configuration?: { iterations: IterationNode[] } };
      };
    }>(createMutation, {
      input: {
        projectId: targetProjectId,
        dataType: "ITERATION",
        name: "Sprint",
        iterationConfiguration: {
          startDate: isoDay(new Date()),
          duration: 14,
          iterations: [],
        },
      },
    });

    return {
      fieldId: createResult.createProjectV2Field.projectV2Field.id,
      projectId: targetProjectId,
      existingIterations:
        createResult.createProjectV2Field.projectV2Field.configuration?.iterations || [],
    };
  }

  /**
   * Persist title / start date / duration of an iteration via the field's
   * iteration configuration (ids stay stable). Description and status have no
   * GitHub storage: status is derived from the dates, so a status that
   * contradicts them is rejected rather than silently ignored. `issues`
   * replaces the sprint's membership.
   */
  async update(id: SprintId, data: Partial<Sprint>, projectId?: string): Promise<Sprint> {
    const context = await this.loadSprintContext(id, projectId, false);
    const target = context.field.iterations.find((iteration) => iteration.id === id);
    if (!target) {
      throw new ResourceNotFoundError(ResourceType.SPRINT, id);
    }
    if (data.description !== undefined) {
      throw new ValidationError(
        "GitHub iterations have no description; sprint description cannot be updated"
      );
    }

    const startDate = data.startDate
      ? startOfDayUtc(data.startDate)
      : startOfDayUtc(target.startDate);
    let duration = target.duration;
    if (data.endDate) {
      duration = inclusiveDays(startDate, startOfDayUtc(data.endDate));
      if (duration < 1) {
        throw new ValidationError("Sprint endDate must not be before its startDate");
      }
    }
    const title = data.title ?? target.title;

    if (data.status) {
      const derived = this.determineSprintStatus(startDate, lastMomentOf(startDate, duration));
      if (data.status !== derived) {
        throw new ValidationError(
          `Sprint status is derived from its dates (currently "${derived}"); it cannot be set to "${data.status}". Change startDate/endDate instead`
        );
      }
    }

    const changed =
      title !== target.title ||
      isoDay(startDate) !== isoDay(startOfDayUtc(target.startDate)) ||
      duration !== target.duration;

    if (changed) {
      const proposed = context.field.iterations.map((iteration) =>
        iteration.id === id
          ? { ...iteration, title, startDate: isoDay(startDate), duration }
          : iteration
      );
      const overlap = findIterationOverlap(proposed);
      if (overlap) {
        throw new ValidationError(
          `Sprint ${describeIteration(overlap[0])} overlaps ${describeIteration(overlap[1])}; GitHub silently drops overlapping iterations. Choose non-overlapping dates`
        );
      }
      const stored = await this.writeIterations(context.field.fieldId, proposed);
      const after = stored.find((iteration) => iteration.id === id);
      if (
        !after ||
        after.title !== title ||
        isoDay(startOfDayUtc(after.startDate)) !== isoDay(startDate) ||
        after.duration !== duration
      ) {
        throw new IntegrationError(
          `Sprint ${id} was not updated: GitHub did not store the requested title/dates`,
          "github"
        );
      }
    }

    if (data.issues) {
      const { items, truncated } = await this.loadIssueItems(
        context.projectId,
        context.field.fieldName
      );
      await this.replaceMembership({ ...context, items, truncated }, id, data.issues);
    }

    const updated = await this.findById(id, context.projectId);
    if (!updated) {
      throw new ResourceNotFoundError(ResourceType.SPRINT, id);
    }
    return updated;
  }

  /**
   * Remove an iteration from its field. GitHub has no `deleteIteration`
   * mutation: `updateProjectV2Field` REPLACES the iteration list, so deleting
   * is writing the list back without the target. Items assigned to the
   * iteration lose that field value. The response is verified, because GitHub
   * drops iterations silently - success is never reported without effect.
   */
  async delete(id: SprintId, projectId?: string): Promise<void> {
    const { field } = await this.loadSprintContext(id, projectId, false);
    const remaining = field.iterations.filter((iteration) => iteration.id !== id);

    const stored = await this.writeIterations(field.fieldId, remaining);
    if (stored.some((iteration) => iteration.id === id)) {
      throw new IntegrationError(
        `Sprint ${id} was not deleted: GitHub still lists the iteration after updating the field`,
        "github"
      );
    }
  }

  async findById(id: SprintId, projectId?: string): Promise<Sprint | null> {
    // Iteration ids are not node ids, so there is no direct node lookup; the
    // iteration field configuration is the source of truth.
    const resolved = this.resolveProjectId(projectId);
    for (const field of await this.loadIterationFields(resolved)) {
      const iteration = field.iterations.find((candidate) => candidate.id === id);
      if (iteration) {
        const { items } = await this.loadIssueItems(resolved, field.fieldName);
        return this.toSprint(iteration, resolved, this.issuesOf(items, id));
      }
    }
    return null;
  }

  private issuesOf(items: ProjectIssueItem[], sprintId: SprintId): IssueId[] {
    return items
      .filter((item) => item.iterationId === sprintId && this.isScopedRepo(item))
      .map((item) => String(item.issueNumber));
  }

  private toSprint(iteration: IterationNode, projectId: string, issues: IssueId[]): Sprint {
    const startDate = startOfDayUtc(iteration.startDate);
    const endDate = lastMomentOf(startDate, iteration.duration);

    return {
      id: iteration.id,
      title: iteration.title,
      // An iteration has no description. The goal lives in a project status update that
      // SprintPlanningService reads back; an empty string means "not read here", never text.
      description: "",
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
      status: this.determineSprintStatus(startDate, endDate),
      issues,
      projectId,
      createdAt: startDate.toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  async findAll(options?: { status?: ResourceStatus }, projectId?: string): Promise<Sprint[]> {
    const resolved = this.resolveProjectId(projectId);
    const sprints: Sprint[] = [];
    for (const field of await this.loadIterationFields(resolved)) {
      if (field.iterations.length === 0) continue;
      const { items } = await this.loadIssueItems(resolved, field.fieldName);
      for (const iteration of field.iterations) {
        sprints.push(this.toSprint(iteration, resolved, this.issuesOf(items, iteration.id)));
      }
    }

    return options?.status ? sprints.filter((sprint) => sprint.status === options.status) : sprints;
  }

  async findCurrent(projectId?: string): Promise<Sprint | null> {
    const now = new Date();
    const sprints = await this.findAll(undefined, projectId);

    // Find a sprint that contains the current date
    return (
      sprints.find((sprint) => {
        const startDate = new Date(sprint.startDate);
        const endDate = new Date(sprint.endDate);
        return startDate <= now && now <= endDate;
      }) || null
    );
  }

  async addIssue(sprintId: SprintId, issueId: IssueId, projectId?: string): Promise<Sprint> {
    const context = await this.loadSprintContext(sprintId, projectId);
    const outcome = await this.applyAdd(context, sprintId, [issueId]);
    if (outcome.failed.length > 0) {
      throw new Error(outcome.failed[0].reason);
    }
    return this.sprintFromContext(context, sprintId);
  }

  /** The sprint as the context's board scan (already updated by the mutations) sees it. */
  private sprintFromContext(context: SprintContext, sprintId: SprintId): Sprint {
    const iteration = context.field.iterations.find((candidate) => candidate.id === sprintId);
    if (!iteration) {
      throw new ResourceNotFoundError(ResourceType.SPRINT, sprintId);
    }
    return this.toSprint(iteration, context.projectId, this.issuesOf(context.items, sprintId));
  }

  async removeIssue(sprintId: SprintId, issueId: IssueId, projectId?: string): Promise<Sprint> {
    const context = await this.loadSprintContext(sprintId, projectId);
    const outcome = await this.applyRemove(context, sprintId, [issueId]);
    if (outcome.failed.length > 0) {
      throw new Error(outcome.failed[0].reason);
    }
    return this.sprintFromContext(context, sprintId);
  }

  /** The sprint's issue items (paginated), for metrics. */
  async getSprintItems(sprintId: SprintId, projectId?: string): Promise<SprintItemList> {
    const { items, truncated } = await this.loadSprintContext(sprintId, projectId);
    return {
      items: items
        .filter((item) => item.iterationId === sprintId && this.isScopedRepo(item))
        .map(({ itemId, issueId, issueNumber, state }) => ({
          itemId,
          issueId,
          issueNumber,
          state,
        })),
      truncated,
    };
  }

  async getIssues(sprintId: SprintId, projectId?: string): Promise<Issue[]> {
    const { items } = await this.getSprintItems(sprintId, projectId);
    if (items.length === 0) {
      return [];
    }

    // Use factory to create an issue repository
    const issueRepo = this.factory.createIssueRepository();
    const issues = await mapWithConcurrency(items, ISSUE_READ_CONCURRENCY, (item) =>
      issueRepo.findById(String(item.issueNumber))
    );
    return issues.filter((issue): issue is Issue => issue !== null);
  }

  private determineSprintStatus(startDate: Date, endDate: Date): ResourceStatus {
    const now = new Date();
    if (now < startDate) return ResourceStatus.PLANNED;
    if (now > endDate) return ResourceStatus.COMPLETED;
    return ResourceStatus.ACTIVE;
  }

  /**
   * Put issues into a sprint: ensure each has an item in the project, then
   * set the iteration field value on that item. `issueIds` are issue numbers
   * (digit strings) or issue node ids. Failures are reported per issue.
   */
  async addIssues(
    sprintId: SprintId,
    issueIds: IssueId[],
    projectId?: string
  ): Promise<SprintIssueOutcome> {
    const context = await this.loadSprintContext(sprintId, projectId);
    return this.applyAdd(context, sprintId, issueIds);
  }

  /** Take issues out of a sprint by clearing the iteration field value on their items. */
  async removeIssues(
    sprintId: SprintId,
    issueIds: IssueId[],
    projectId?: string
  ): Promise<SprintIssueOutcome> {
    const context = await this.loadSprintContext(sprintId, projectId);
    return this.applyRemove(context, sprintId, issueIds);
  }

  /** Is the item's issue in the configured repository (bare issue numbers mean that repository)? */
  private isScopedRepo(item: ProjectIssueItem): boolean {
    const ref = parseRepoRef(item.repo);
    return ref !== undefined && sameRepo(ref, this.config);
  }

  private findItem(items: ProjectIssueItem[], ref: string): ProjectIssueItem | undefined {
    return isIssueNumber(ref)
      ? items.find((item) => item.issueNumber === Number(ref) && this.isScopedRepo(item))
      : items.find((item) => item.issueId === ref);
  }

  private async applyAdd(
    context: SprintContext,
    sprintId: SprintId,
    issueIds: IssueId[]
  ): Promise<SprintIssueOutcome> {
    const outcome: SprintIssueOutcome = {
      succeeded: [],
      failed: [],
      ...(context.truncated ? { truncated: true } : {}),
    };
    // Node-id refs name their repository implicitly: check the allow-list once, up front.
    await this.assertNodesInAllowedRepos(
      issueIds.filter((ref) => !isIssueNumber(ref) && !this.findItem(context.items, ref))
    );
    for (const ref of issueIds) {
      try {
        let item = this.findItem(context.items, ref);
        if (!item) {
          const contentId = isIssueNumber(ref) ? await this.resolveIssueNodeId(Number(ref)) : ref;
          const added = await this.graphql<{
            addProjectV2ItemById: {
              item: {
                id: string;
                content: {
                  id?: string;
                  number?: number;
                  state?: string;
                  repository?: { nameWithOwner: string };
                } | null;
              };
            };
          }>(ADD_ITEM_MUTATION, {
            input: { projectId: context.projectId, contentId },
          });
          const node = added.addProjectV2ItemById.item;
          if (!node.content?.id || node.content.number === undefined) {
            throw new Error(`${ref} is not an issue and cannot be put in a sprint`);
          }
          item = {
            itemId: node.id,
            issueId: node.content.id,
            issueNumber: node.content.number,
            state: node.content.state ?? "OPEN",
            repo: node.content.repository?.nameWithOwner ?? "",
            iterationId: null,
          };
          context.items.push(item);
        }
        if (item.iterationId !== sprintId) {
          await this.graphql(SET_ITERATION_MUTATION, {
            input: {
              projectId: context.projectId,
              itemId: item.itemId,
              fieldId: context.field.fieldId,
              value: { iterationId: sprintId },
            },
          });
          item.iterationId = sprintId;
        }
        outcome.succeeded.push(ref);
      } catch (error) {
        outcome.failed.push({
          issue: ref,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return outcome;
  }

  private async applyRemove(
    context: SprintContext,
    sprintId: SprintId,
    issueIds: IssueId[]
  ): Promise<SprintIssueOutcome> {
    const outcome: SprintIssueOutcome = {
      succeeded: [],
      failed: [],
      ...(context.truncated ? { truncated: true } : {}),
    };
    for (const ref of issueIds) {
      try {
        const item = this.findItem(context.items, ref);
        if (!item) {
          throw new Error(
            context.truncated
              ? `Issue ${ref} was not found in the first ${SPRINT_BOARD_MAX_ITEMS} items of project ${context.projectId}; the board is larger, so it may exist beyond the scan`
              : `Issue ${ref} is not an item of project ${context.projectId}`
          );
        }
        if (item.iterationId !== sprintId) {
          throw new Error(`Issue ${ref} is not in sprint ${sprintId}`);
        }
        await this.graphql(CLEAR_ITERATION_MUTATION, {
          input: {
            projectId: context.projectId,
            itemId: item.itemId,
            fieldId: context.field.fieldId,
          },
        });
        item.iterationId = null;
        outcome.succeeded.push(ref);
      } catch (error) {
        outcome.failed.push({
          issue: ref,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return outcome;
  }

  /** Make `issueIds` the exact membership of the sprint. */
  private async replaceMembership(
    context: SprintContext,
    sprintId: SprintId,
    issueIds: IssueId[]
  ): Promise<void> {
    const wanted = new Set(
      issueIds.map((ref) => this.findItem(context.items, ref)?.itemId ?? `ref:${ref}`)
    );
    const stale = context.items
      .filter(
        (item) =>
          item.iterationId === sprintId && this.isScopedRepo(item) && !wanted.has(item.itemId)
      )
      .map((item) => String(item.issueNumber));

    const removed = await this.applyRemove(context, sprintId, stale);
    const added = await this.applyAdd(context, sprintId, issueIds);
    const failed = [...removed.failed, ...added.failed];
    if (failed.length > 0) {
      throw new IntegrationError(
        `Sprint ${sprintId} membership only partly updated; failed: ${failed
          .map((f) => `${f.issue} (${f.reason})`)
          .join("; ")}`,
        "github"
      );
    }
  }
}
