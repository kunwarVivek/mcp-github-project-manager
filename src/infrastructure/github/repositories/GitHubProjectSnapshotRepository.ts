import { AGENT_FIELDS } from "../../../domain/agent-orchestration-types";
import { deliveringAgent } from "../../../domain/insights/delivery";
import { REJECTION_MARKER } from "../../../domain/insights/rework";
import type {
  SnapshotCiState,
  SnapshotItem,
  SnapshotIteration,
  SnapshotMilestone,
  SnapshotPullRequest,
  SnapshotTruncation,
} from "../../../domain/insights/snapshot";
import {
  BOARD_FIELD_VALUES_PAGE_SIZE,
  type BoardItemFieldsNode,
  boardItemFieldsSelection,
  readBoardClaimFields,
} from "../board-item-fields";
import { projectFieldUnionSelection } from "../project-field-fragments";
import { BaseGitHubRepository } from "./BaseRepository";

/** Hard caps: a board larger than this is reported as truncated, never read unbounded. */
export const SNAPSHOT_DEFAULT_MAX_ITEMS = 2000;
export const SNAPSHOT_DEFAULT_MAX_PULL_REQUESTS = 500;
export const SNAPSHOT_DEFAULT_MAX_MILESTONES = 200;
/** Recently merged PRs feed `pr_merged_unsettled`: a short window and one page, never a history. */
export const SNAPSHOT_DEFAULT_MERGED_PR_DAYS = 7;
export const SNAPSHOT_DEFAULT_MAX_MERGED_PULL_REQUESTS = 50;
const PAGE_SIZE = 100;

const RATE_LIMIT = "rateLimit { cost remaining limit resetAt }";

const META_QUERY = `
  query SnapshotMeta($projectId: ID!) {
    ${RATE_LIMIT}
    node(id: $projectId) {
      ... on ProjectV2 {
        id
        title
        fields(first: 50) {
          nodes {
            ${projectFieldUnionSelection({
              iteration:
                "configuration { iterations { id title startDate duration } completedIterations { id title startDate duration } }",
            })}
          }
        }
      }
    }
  }
`;

/** The generic field values a snapshot item carries (the claim fields are also read by name). */
const SNAPSHOT_VALUE_FRAGMENTS = `
                __typename
                ... on ProjectV2ItemFieldTextValue { text field { ... on ProjectV2FieldCommon { name } } }
                ... on ProjectV2ItemFieldNumberValue { number field { ... on ProjectV2FieldCommon { name } } }
                ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } }
                ... on ProjectV2ItemFieldDateValue { date field { ... on ProjectV2FieldCommon { name } } }
                ... on ProjectV2ItemFieldIterationValue { iterationId title startDate duration field { ... on ProjectV2FieldCommon { name } } }`;

const ITEMS_QUERY = `
  query SnapshotItems($projectId: ID!, $first: Int!, $after: String) {
    ${RATE_LIMIT}
    node(id: $projectId) {
      ... on ProjectV2 {
        items(first: $first, after: $after) {
          totalCount
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            content {
              __typename
              ... on Issue {
                id
                number
                title
                url
                state
                createdAt
                updatedAt
                closedAt
                labels(first: 20) { nodes { name } }
                assignees(first: 10) { nodes { login } }
                milestone { number }
                blockedBy(first: 20) { nodes { number state } }
                parent { number }
                issueType { name }
                repository { nameWithOwner }
                comments(last: 10) { totalCount nodes { body } }
              }
            }
            ${boardItemFieldsSelection(SNAPSHOT_VALUE_FRAGMENTS)}
          }
        }
      }
    }
  }
`;

const MILESTONES_QUERY = `
  query SnapshotMilestones($owner: String!, $repo: String!, $first: Int!, $after: String) {
    ${RATE_LIMIT}
    repository(owner: $owner, name: $repo) {
      milestones(first: $first, after: $after, states: [OPEN], orderBy: { field: DUE_DATE, direction: ASC }) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          number
          title
          dueOn
          state
          open: issues(first: 1, states: [OPEN]) { totalCount }
          closed: issues(first: 1, states: [CLOSED]) { totalCount }
        }
      }
    }
  }
`;

const PULL_REQUESTS_QUERY = `
  query SnapshotPullRequests($owner: String!, $repo: String!, $first: Int!, $after: String) {
    ${RATE_LIMIT}
    repository(owner: $owner, name: $repo) {
      pullRequests(first: $first, after: $after, states: [OPEN], orderBy: { field: UPDATED_AT, direction: DESC }) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          number
          title
          url
          state
          isDraft
          author { login }
          createdAt
          updatedAt
          reviewDecision
          commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
          closingIssuesReferences(first: 10) { nodes { number } }
        }
      }
    }
  }
`;

const MERGED_PULL_REQUESTS_QUERY = `
  query SnapshotMergedPullRequests($owner: String!, $repo: String!, $first: Int!, $after: String) {
    ${RATE_LIMIT}
    repository(owner: $owner, name: $repo) {
      pullRequests(first: $first, after: $after, states: [MERGED], orderBy: { field: UPDATED_AT, direction: DESC }) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          number
          title
          url
          state
          isDraft
          author { login }
          createdAt
          updatedAt
          mergedAt
          reviewDecision
          closingIssuesReferences(first: 10) { nodes { number } }
        }
      }
    }
  }
`;

interface RateLimitNode {
  cost: number;
  remaining: number;
  limit: number;
  resetAt: string;
}

interface Connection<T> {
  totalCount: number;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: Array<T | null>;
}

interface IterationNode {
  id: string;
  title: string;
  startDate: string;
  duration: number;
}

interface MetaResponse {
  rateLimit?: RateLimitNode;
  node?: {
    id?: string;
    title?: string;
    fields?: {
      nodes: Array<{
        dataType?: string;
        configuration?: {
          iterations?: IterationNode[];
          completedIterations?: IterationNode[];
        };
      } | null>;
    };
  } | null;
}

interface FieldValueNode {
  __typename?: string;
  text?: string | null;
  number?: number | null;
  name?: string | null;
  date?: string | null;
  iterationId?: string;
  title?: string;
  startDate?: string;
  duration?: number;
  field?: { name?: string } | null;
}

interface ItemNode extends Omit<BoardItemFieldsNode, "fieldValues"> {
  id: string;
  content?: {
    __typename?: string;
    id?: string;
    number?: number;
    title?: string;
    url?: string;
    state?: string;
    createdAt?: string;
    updatedAt?: string;
    closedAt?: string | null;
    labels?: { nodes: Array<{ name: string } | null> };
    assignees?: { nodes: Array<{ login: string } | null> };
    milestone?: { number: number } | null;
    blockedBy?: { nodes: Array<{ number: number; state: string } | null> };
    parent?: { number: number } | null;
    issueType?: { name: string } | null;
    repository?: { nameWithOwner: string } | null;
    comments?: { totalCount?: number; nodes: Array<{ body?: string } | null> };
  } | null;
  fieldValues?: {
    pageInfo?: { hasNextPage?: boolean } | null;
    nodes: Array<FieldValueNode | null>;
  };
}

interface ItemsResponse {
  rateLimit?: RateLimitNode;
  node?: { items?: Connection<ItemNode> } | null;
}

interface MilestoneNode {
  number: number;
  title: string;
  dueOn?: string | null;
  state: string;
  open?: { totalCount: number };
  closed?: { totalCount: number };
}

interface MilestonesResponse {
  rateLimit?: RateLimitNode;
  repository?: { milestones?: Connection<MilestoneNode> } | null;
}

interface PullRequestNode {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  author?: { login: string } | null;
  createdAt: string;
  updatedAt: string;
  mergedAt?: string | null;
  reviewDecision?: string | null;
  commits?: {
    nodes: Array<{ commit?: { statusCheckRollup?: { state: string } | null } | null } | null>;
  };
  closingIssuesReferences?: { nodes: Array<{ number: number } | null> };
}

interface PullRequestsResponse {
  rateLimit?: RateLimitNode;
  repository?: { pullRequests?: Connection<PullRequestNode> } | null;
}

export interface SnapshotReadOptions {
  maxItems?: number;
  maxPullRequests?: number;
  maxMilestones?: number;
  /** Merged PRs newer than this many days are read (default 7). */
  mergedPullRequestDays?: number;
  maxMergedPullRequests?: number;
  now?: Date;
}

/** What GitHub knows: everything of a snapshot except the agent registry. */
export interface GitHubSnapshotData {
  projectId: string;
  title: string;
  repo: { owner: string; repo: string };
  takenAt: string;
  graphqlCost: number;
  rateLimitRemaining?: number;
  rateLimitLimit?: number;
  rateLimitResetAt?: string;
  pages: number;
  truncation: SnapshotTruncation;
  totals: { items: number; pullRequests: number; milestones: number };
  items: SnapshotItem[];
  milestones: SnapshotMilestone[];
  iterations: SnapshotIteration[];
  pullRequests: SnapshotPullRequest[];
}

/** ISO timestamp or `undefined`; a DATE field value (`YYYY-MM-DD`) means midnight UTC. */
function toIso(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const text = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

const POINTS_FIELDS = ["story points", "points"];
const ESTIMATE_FIELDS = ["estimate", "effort", "size"];

function pickNumber(numbers: Map<string, number>, names: string[]): number | undefined {
  for (const name of names) {
    const hit = numbers.get(name);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function pickText(fields: Record<string, string | number>, name: string): string | undefined {
  const key = Object.keys(fields).find((k) => k.toLowerCase() === name.toLowerCase());
  const value = key === undefined ? undefined : fields[key];
  return typeof value === "string" ? value : undefined;
}

const CI_STATES: Record<string, SnapshotCiState> = {
  SUCCESS: "success",
  FAILURE: "failure",
  ERROR: "error",
  PENDING: "pending",
  EXPECTED: "expected",
};

const REVIEW_DECISIONS: Record<string, SnapshotPullRequest["reviewDecision"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  REVIEW_REQUIRED: "review_required",
};

/** Reduce one raw project item to a snapshot item; `undefined` for non-issue items. */
export function toSnapshotItem(node: ItemNode): SnapshotItem | undefined {
  const content = node.content;
  if (content?.__typename !== "Issue" || content.number === undefined || !content.createdAt) {
    return undefined;
  }

  const fields: Record<string, string | number> = {};
  const numbers = new Map<string, number>();
  let sprint: SnapshotItem["sprint"];
  for (const value of node.fieldValues?.nodes ?? []) {
    if (!value) continue;
    const fieldName = value.field?.name;
    if (value.__typename === "ProjectV2ItemFieldIterationValue") {
      if (value.iterationId && value.startDate && typeof value.duration === "number") {
        sprint = {
          iterationId: value.iterationId,
          title: value.title ?? value.iterationId,
          startDate: value.startDate,
          durationDays: value.duration,
        };
      }
      continue;
    }
    if (!fieldName) continue;
    if (value.__typename === "ProjectV2ItemFieldNumberValue" && typeof value.number === "number") {
      fields[fieldName] = value.number;
      numbers.set(fieldName.toLowerCase(), value.number);
    } else if (value.__typename === "ProjectV2ItemFieldTextValue" && value.text) {
      fields[fieldName] = value.text;
    } else if (value.__typename === "ProjectV2ItemFieldSingleSelectValue" && value.name) {
      fields[fieldName] = value.name;
    } else if (value.__typename === "ProjectV2ItemFieldDateValue" && value.date) {
      fields[fieldName] = value.date;
    }
  }

  // The claim fields are read by name: a page that overflowed never hides who holds the task.
  const claim = readBoardClaimFields(node);
  if (claim.claimedBy && fields[AGENT_FIELDS.CLAIMED_BY] === undefined) {
    fields[AGENT_FIELDS.CLAIMED_BY] = claim.claimedBy;
  }
  if (claim.status && fields[AGENT_FIELDS.STATUS] === undefined) {
    fields[AGENT_FIELDS.STATUS] = claim.status;
  }

  const agentStatus = pickText(fields, AGENT_FIELDS.STATUS);
  const commentNodes = content.comments?.nodes ?? [];
  const rejectionCount = commentNodes.filter((c) => c?.body?.includes(REJECTION_MARKER)).length;
  const rejectionsPartial =
    (content.comments?.totalCount ?? commentNodes.length) > commentNodes.length;
  const state = content.state === "CLOSED" ? "closed" : "open";
  const deliveredBy =
    state === "closed" ? deliveringAgent(commentNodes.map((c) => c?.body ?? "")) : undefined;
  const blockedBy = (content.blockedBy?.nodes ?? []).flatMap((b) =>
    b
      ? [
          {
            number: b.number,
            state: b.state === "CLOSED" ? ("closed" as const) : ("open" as const),
          },
        ]
      : []
  );

  const claimedBy = pickText(fields, AGENT_FIELDS.CLAIMED_BY);
  const claimedAt = toIso(pickText(fields, AGENT_FIELDS.CLAIMED_AT));
  const startedAt = toIso(pickText(fields, AGENT_FIELDS.STARTED_AT));
  return {
    itemId: node.id,
    number: content.number,
    nodeId: content.id ?? "",
    repository: content.repository?.nameWithOwner,
    title: content.title ?? "",
    url: content.url ?? "",
    state,
    labels: (content.labels?.nodes ?? []).flatMap((l) => (l ? [l.name] : [])),
    assignees: (content.assignees?.nodes ?? []).flatMap((a) => (a ? [a.login] : [])),
    milestoneNumber: content.milestone?.number,
    createdAt: toIso(content.createdAt) ?? content.createdAt,
    updatedAt: toIso(content.updatedAt) ?? content.createdAt,
    closedAt: toIso(content.closedAt),
    status: pickText(fields, "status"),
    priority: pickText(fields, "priority"),
    estimate: pickNumber(numbers, ESTIMATE_FIELDS),
    points: pickNumber(numbers, POINTS_FIELDS),
    fields,
    sprint,
    claimedBy,
    claimedAt,
    startedAt,
    heartbeat: toIso(pickText(fields, AGENT_FIELDS.HEARTBEAT_AT)),
    statusEnteredAt: toIso(pickText(fields, AGENT_FIELDS.STATUS_ENTERED_AT)),
    agentStatus,
    reviewState: agentStatus === "review" ? "awaiting_review" : undefined,
    // Submission stamps claimed-at while it clears the claimant; a reviewer's claim overwrites it.
    reviewRequestedAt: agentStatus === "review" && claimedBy === undefined ? claimedAt : undefined,
    rejectionCount,
    ...(rejectionsPartial ? { rejectionsPartial } : {}),
    ...(deliveredBy === undefined ? {} : { deliveredBy }),
    blockedBy,
    parentNumber: content.parent?.number,
    issueType: content.issueType?.name,
  };
}

export function toSnapshotPullRequest(node: PullRequestNode): SnapshotPullRequest {
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
  return {
    number: node.number,
    title: node.title,
    url: node.url,
    state: node.state === "MERGED" ? "merged" : node.state === "CLOSED" ? "closed" : "open",
    isDraft: node.isDraft,
    author: node.author?.login,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    reviewDecision: REVIEW_DECISIONS[node.reviewDecision ?? ""] ?? "none",
    ciState: (rollup && CI_STATES[rollup]) || "none",
    linkedIssueNumbers: (node.closingIssuesReferences?.nodes ?? []).flatMap((i) =>
      i ? [i.number] : []
    ),
  };
}

/**
 * One bounded, cursor-paginated read of a project board plus the repository's
 * open milestones and pull requests, for the insight detectors and briefs.
 *
 * Every collection has a hard cap; hitting it is reported in `truncation`
 * (with GitHub's own totals) rather than returned as a silent partial list.
 * `graphqlCost` sums `rateLimit.cost` over every page.
 */
export class GitHubProjectSnapshotRepository extends BaseGitHubRepository {
  async read(projectId: string, options: SnapshotReadOptions = {}): Promise<GitHubSnapshotData> {
    const maxItems = options.maxItems ?? SNAPSHOT_DEFAULT_MAX_ITEMS;
    const maxPullRequests = options.maxPullRequests ?? SNAPSHOT_DEFAULT_MAX_PULL_REQUESTS;
    const maxMilestones = options.maxMilestones ?? SNAPSHOT_DEFAULT_MAX_MILESTONES;
    const takenAt = (options.now ?? new Date()).toISOString();

    let cost = 0;
    let pages = 0;
    let lastRate: RateLimitNode | undefined;
    const note = (rate: RateLimitNode | undefined) => {
      pages++;
      if (!rate) return;
      cost += rate.cost;
      lastRate = rate;
    };

    const meta = await this.graphql<MetaResponse>(META_QUERY, { projectId });
    note(meta.rateLimit);
    if (!meta.node?.id) throw new Error(`Project '${projectId}' not found`);
    const iterations = this.parseIterations(meta.node.fields?.nodes ?? [], takenAt);

    const items: SnapshotItem[] = [];
    const items$ = await this.paginate<ItemNode, ItemsResponse>(
      ITEMS_QUERY,
      { projectId },
      maxItems,
      (r) => r.node?.items,
      note
    );
    let fieldPagesOverflowed = 0;
    for (const node of items$.nodes) {
      const item = toSnapshotItem(node);
      if (item) items.push(item);
      if (node.fieldValues?.pageInfo?.hasNextPage) fieldPagesOverflowed++;
    }

    const milestonesPage = await this.paginate<MilestoneNode, MilestonesResponse>(
      MILESTONES_QUERY,
      {},
      maxMilestones,
      (r) => r.repository?.milestones,
      note
    );
    const milestones: SnapshotMilestone[] = milestonesPage.nodes.map((m) => ({
      number: m.number,
      title: m.title,
      dueOn: toIso(m.dueOn),
      state: m.state === "CLOSED" ? "closed" : "open",
      openIssues: m.open?.totalCount ?? 0,
      closedIssues: m.closed?.totalCount ?? 0,
    }));

    const prPage = await this.paginate<PullRequestNode, PullRequestsResponse>(
      PULL_REQUESTS_QUERY,
      {},
      maxPullRequests,
      (r) => r.repository?.pullRequests,
      note
    );
    const pullRequests = prPage.nodes.map(toSnapshotPullRequest);

    // Merged PRs of the last N days: the only way to see "PR merged, task still in review".
    const mergedSinceMs =
      Date.parse(takenAt) -
      (options.mergedPullRequestDays ?? SNAPSHOT_DEFAULT_MERGED_PR_DAYS) * 86_400_000;
    const mergedPage = await this.paginate<PullRequestNode, PullRequestsResponse>(
      MERGED_PULL_REQUESTS_QUERY,
      {},
      options.maxMergedPullRequests ?? SNAPSHOT_DEFAULT_MAX_MERGED_PULL_REQUESTS,
      (r) => r.repository?.pullRequests,
      note
    );
    const open = new Set(pullRequests.map((p) => p.number));
    for (const node of mergedPage.nodes) {
      const mergedAt = Date.parse(node.mergedAt ?? node.updatedAt);
      if (Number.isNaN(mergedAt) || mergedAt < mergedSinceMs || open.has(node.number)) continue;
      pullRequests.push(toSnapshotPullRequest({ ...node, state: "MERGED" }));
    }

    const notes: string[] = [];
    if (items$.truncated) {
      notes.push(`items capped at ${items$.nodes.length} of ${items$.total}`);
    }
    if (milestonesPage.truncated) {
      notes.push(`milestones capped at ${milestonesPage.nodes.length} of ${milestonesPage.total}`);
    }
    if (fieldPagesOverflowed > 0) {
      notes.push(
        `${fieldPagesOverflowed} items have more field values than one page of ${BOARD_FIELD_VALUES_PAGE_SIZE}: ` +
          `claim fields are read by name, other custom fields may be missing`
      );
    }
    if (prPage.truncated) {
      notes.push(`pull requests capped at ${prPage.nodes.length} of ${prPage.total}`);
    }

    return {
      projectId,
      title: meta.node.title ?? "",
      repo: { owner: this.owner, repo: this.repo },
      takenAt,
      graphqlCost: cost,
      rateLimitRemaining: lastRate?.remaining,
      rateLimitLimit: lastRate?.limit,
      rateLimitResetAt: lastRate?.resetAt,
      pages,
      truncation: {
        items: items$.truncated,
        pullRequests: prPage.truncated,
        milestones: milestonesPage.truncated,
        notes,
      },
      totals: { items: items$.total, pullRequests: prPage.total, milestones: milestonesPage.total },
      items,
      milestones,
      iterations,
      pullRequests,
    };
  }

  private parseIterations(
    fields: NonNullable<NonNullable<MetaResponse["node"]>["fields"]>["nodes"],
    takenAt: string
  ): SnapshotIteration[] {
    const result: SnapshotIteration[] = [];
    const seen = new Set<string>();
    const nowMs = Date.parse(takenAt);
    const add = (n: IterationNode, completed: boolean) => {
      if (seen.has(n.id)) return;
      seen.add(n.id);
      const endMs = Date.parse(`${n.startDate}T00:00:00Z`) + n.duration * 86_400_000;
      result.push({
        id: n.id,
        title: n.title,
        startDate: n.startDate,
        durationDays: n.duration,
        done: completed || endMs <= nowMs,
      });
    };
    for (const field of fields) {
      const config = field?.configuration;
      if (!config) continue;
      for (const n of config.completedIterations ?? []) add(n, true);
      for (const n of config.iterations ?? []) add(n, false);
    }
    return result;
  }

  /** Follow a connection until exhausted or `cap` nodes; truncated = more existed past the cap. */
  private async paginate<N, R extends { rateLimit?: RateLimitNode }>(
    query: string,
    variables: Record<string, unknown>,
    cap: number,
    select: (response: R) => Connection<N> | undefined,
    note: (rate: RateLimitNode | undefined) => void
  ): Promise<{ nodes: N[]; total: number; truncated: boolean }> {
    const nodes: N[] = [];
    let total = 0;
    let after: string | null = null;

    while (nodes.length < cap) {
      const response: R = await this.graphql<R>(query, {
        ...variables,
        first: Math.min(PAGE_SIZE, cap - nodes.length),
        after,
      });
      note(response.rateLimit);
      const connection = select(response);
      if (!connection) return { nodes, total, truncated: false };
      total = connection.totalCount;
      for (const n of connection.nodes) if (n) nodes.push(n);
      if (!connection.pageInfo.hasNextPage || !connection.pageInfo.endCursor) {
        return { nodes, total, truncated: false };
      }
      after = connection.pageInfo.endCursor;
    }
    return { nodes, total, truncated: true };
  }
}
