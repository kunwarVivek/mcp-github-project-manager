import { stripIdempotencyMarker } from "../../../domain/idempotency-marker";
import type { IssueInput } from "../../../domain/issue-intelligence-types";
import type { BacklogItem, PriorityTier } from "../../../domain/sprint-planning-types";
import type { Issue } from "../../../domain/types";
import type { ProjectManagementService } from "../../ProjectManagementService";
import { currentRecorder } from "./response-meta";

const POINTS_LABEL = /^(?:points|sp|estimate|size)[:/\s-]+(\d+)$/i;
const PRIORITY_LABEL = /^priority[:/\s-]+(critical|high|medium|low)$/i;
const DEFAULT_BACKLOG_LIMIT = 100;

/**
 * Project a real issue onto the sprint-planning input: story points from a
 * `points:5` style label, priority from `priority:high`, dependencies from the
 * issue's native `blockedBy` edges. Absent facts stay absent; nothing is guessed.
 */
export function issueToBacklogItem(issue: Issue): BacklogItem {
  let points: number | undefined;
  let priority: PriorityTier | undefined;
  for (const label of issue.labels) {
    const p = POINTS_LABEL.exec(label);
    if (p && points === undefined) points = Number(p[1]);
    const t = PRIORITY_LABEL.exec(label);
    if (t && priority === undefined) priority = t[1].toLowerCase() as PriorityTier;
  }
  return {
    id: String(issue.number),
    title: issue.title,
    ...(issue.description ? { description: stripIdempotencyMarker(issue.description) } : {}),
    ...(points !== undefined ? { points } : {}),
    ...(priority ? { priority } : {}),
    labels: issue.labels,
    ...(issue.blockedBy?.length ? { dependencies: issue.blockedBy.map(String) } : {}),
  };
}

export interface LoadedBacklog {
  items: BacklogItem[];
  /** Matching open issues in the repository. */
  total: number;
  /** More open issues exist than `items` holds. */
  truncated: boolean;
}

/**
 * The open backlog as sprint-planning input, so `suggest_composition`,
 * `prioritize_backlog` and `assess_risk` need no hand-typed item arrays.
 */
export async function loadBacklogItems(
  projectService: Pick<ProjectManagementService, "issues">,
  limit = DEFAULT_BACKLOG_LIMIT
): Promise<LoadedBacklog> {
  const page = await projectService.issues.listIssuesPage({ status: "open", limit });
  currentRecorder()?.ground({
    source: "backlog",
    items: page.issues.length,
    truncated: page.truncated,
  });
  return {
    items: page.issues.map(issueToBacklogItem),
    total: page.totalCount,
    truncated: page.truncated,
  };
}

/** Project a real issue onto the input of duplicate detection / related-issue linking. */
export function issueToIssueInput(issue: Issue): IssueInput {
  const closed = issue.status === "closed";
  return {
    id: issue.id,
    number: issue.number,
    title: issue.title,
    body: stripIdempotencyMarker(issue.description),
    labels: issue.labels,
    state: closed ? "closed" : "open",
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
  };
}

/**
 * Repository issues as input for `detect_duplicates` / `find_related`, so the
 * caller does not retype the repository. `truncated` says the comparison set is
 * a window onto a larger repository.
 */
export async function loadIssueInputs(
  projectService: Pick<ProjectManagementService, "issues">,
  options: { status?: "open" | "all"; limit?: number } = {}
): Promise<{ issues: IssueInput[]; total: number; truncated: boolean }> {
  const page = await projectService.issues.listIssuesPage({
    status: options.status ?? "all",
    limit: options.limit ?? DEFAULT_BACKLOG_LIMIT,
  });
  currentRecorder()?.ground({
    source: "issues",
    items: page.issues.length,
    truncated: page.truncated,
  });
  return {
    issues: page.issues.map(issueToIssueInput),
    total: page.totalCount,
    truncated: page.truncated,
  };
}
