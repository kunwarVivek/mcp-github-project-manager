import type { Octokit } from "@octokit/rest";
import type {
  IssueRepository,
  MilestoneRepository,
  ProjectRepository,
  SprintRepository,
} from "../../../domain/types";
import type { GitHubConfig } from "../GitHubConfig";
import type { BaseGitHubRepository } from "./BaseRepository";

export type OctokitWithExtensions = InstanceType<typeof Octokit>;

export interface GitHubRepositoryConstructor<T extends BaseGitHubRepository> {
  new (octokit: OctokitWithExtensions, config: GitHubConfig): T;
}

export interface GitHubIssueRepositoryConstructor
  extends GitHubRepositoryConstructor<BaseGitHubRepository & IssueRepository> {}
export interface GitHubMilestoneRepositoryConstructor
  extends GitHubRepositoryConstructor<BaseGitHubRepository & MilestoneRepository> {}
export interface GitHubProjectRepositoryConstructor
  extends GitHubRepositoryConstructor<BaseGitHubRepository & ProjectRepository> {}
export interface GitHubSprintRepositoryConstructor
  extends GitHubRepositoryConstructor<BaseGitHubRepository & SprintRepository> {}

export type GitHubRepository =
  | (BaseGitHubRepository & IssueRepository)
  | (BaseGitHubRepository & MilestoneRepository)
  | (BaseGitHubRepository & ProjectRepository)
  | (BaseGitHubRepository & SprintRepository);

// ============================================================================
// Sub-Issue Types
// ============================================================================

/**
 * A sub-issue item returned from list operations
 */
export interface SubIssueListItem {
  id: string;
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  url: string;
  position?: number;
}

/**
 * Summary statistics for sub-issues
 */
export interface SubIssueSummary {
  total: number;
  completed: number;
  percentCompleted: number;
}

/**
 * Result of sub-issue list operation with pagination
 */
export interface SubIssueListResult {
  subIssues: SubIssueListItem[];
  summary: SubIssueSummary;
  pageInfo: {
    hasNextPage: boolean;
    endCursor?: string;
  };
  totalCount: number;
}

/**
 * Result of the add sub-issue operation
 */
export interface SubIssueResult {
  issue: {
    id: string;
    title: string;
  };
  subIssue: SubIssueListItem;
}

/**
 * Result of the reprioritize sub-issue operation: GitHub answers with the parent issue only.
 */
export interface ReprioritizeSubIssueResult {
  issue: {
    id: string;
    title: string;
  };
}

/**
 * Parent issue information
 */
export interface ParentIssueResult {
  id: string;
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  url: string;
}

// ============================================================================
// Status Update Types
// ============================================================================

/**
 * Status update status enum - matches GitHub's ProjectV2StatusUpdateStatus
 */
export enum StatusUpdateStatus {
  ON_TRACK = "ON_TRACK",
  AT_RISK = "AT_RISK",
  OFF_TRACK = "OFF_TRACK",
  COMPLETE = "COMPLETE",
  INACTIVE = "INACTIVE",
}

/**
 * Creator information for status updates
 */
export interface StatusUpdateCreator {
  login: string;
}

/**
 * A project status update
 */
export interface StatusUpdate {
  id: string;
  body: string;
  bodyHTML: string;
  /** `null` when the update was posted without a verdict (GitHub allows it). */
  status: StatusUpdateStatus | null;
  startDate?: string;
  targetDate?: string;
  createdAt: string;
  creator: StatusUpdateCreator;
}

/**
 * Options for creating a status update
 */
export interface StatusUpdateOptions {
  status?: StatusUpdateStatus;
  startDate?: string;
  targetDate?: string;
}

/**
 * Result of status update list operation with pagination
 */
export interface StatusUpdateListResult {
  statusUpdates: StatusUpdate[];
  pageInfo: {
    hasNextPage: boolean;
    endCursor?: string;
  };
  totalCount: number;
}

// ============================================================================
// Template Operation Types
// ============================================================================

/**
 * A project marked as a template.
 *
 * Template projects can be copied to create new projects with the same
 * structure, fields, and optionally draft issues.
 */
export interface TemplateProject {
  id: string;
  title: string;
  isTemplate: boolean;
  url: string;
  number?: number;
  shortDescription?: string;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * A project created by copying from a template.
 */
export interface CopiedProject {
  id: string;
  title: string;
  number: number;
  url: string;
  createdAt: string;
  shortDescription?: string;
}

// ============================================================================
// Linking Operation Types
// ============================================================================

/**
 * A repository linked to a project.
 *
 * Linking repositories to projects allows issues and PRs from those
 * repositories to be added to the project.
 */
export interface LinkedRepository {
  id: string;
  name: string;
  nameWithOwner: string;
  url: string;
  description?: string;
}

/**
 * A team linked to a project.
 *
 * Linking teams to projects grants team members access to the project.
 */
export interface LinkedTeam {
  id: string;
  name: string;
  slug: string;
  description?: string;
}

/**
 * Result of linked repositories list operation with pagination.
 */
export interface LinkedRepositoriesResult {
  repositories: LinkedRepository[];
  pageInfo: {
    hasNextPage: boolean;
    endCursor: string | null;
  };
  totalCount: number;
}

/**
 * Result of linked teams list operation with pagination.
 */
export interface LinkedTeamsResult {
  teams: LinkedTeam[];
  pageInfo: {
    hasNextPage: boolean;
    endCursor: string | null;
  };
  totalCount: number;
}

/**
 * Result of template list operation with pagination.
 */
export interface TemplateListResult {
  templates: TemplateProject[];
  pageInfo: {
    hasNextPage: boolean;
    endCursor: string | null;
  };
  totalCount: number;
}

// ============================================================================
// Project Lifecycle Types (Phase 8)
// ============================================================================

/**
 * Result of close/reopen project operations.
 *
 * Returns the updated project state after the lifecycle change.
 */
export interface ProjectLifecycleResult {
  id: string;
  title: string;
  closed: boolean;
  url: string;
}

/**
 * Result of converting a draft issue to a real GitHub issue.
 *
 * Contains information about both the updated project item and the
 * newly created issue.
 */
export interface ConvertedDraftIssueResult {
  itemId: string;
  issueId: string;
  issueNumber: number;
  title: string;
  url: string;
  repository: string;
}

/**
 * Result of updating an item's position within a project.
 */
export interface ItemPositionResult {
  success: boolean;
  itemId: string;
  position: string;
}

/**
 * An issue from search results.
 */
export interface SearchIssueResult {
  id: string;
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  url: string;
  labels: string[];
  assignees: string[];
  repository: string;
}

/**
 * A project item returned from filter operations.
 *
 * Contains item metadata, content information, and field values.
 */
export interface FilteredProjectItem {
  id: string;
  type: "Issue" | "PullRequest" | "DraftIssue";
  contentId: string | null;
  title: string;
  state: string | null;
  labels: string[];
  fieldValues: Record<string, string | null>;
}
