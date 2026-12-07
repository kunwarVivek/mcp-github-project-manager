import {
  type ProjectSnapshot,
  ProjectSnapshotSchema,
  type SnapshotAgent,
  type SnapshotItem,
  type SnapshotPullRequest,
} from "../../../../domain/insights/snapshot";

/** Fixed "now" for every insight test. */
export const NOW = new Date("2026-03-10T12:00:00.000Z");

export const DAY = 86_400_000;
export const MIN = 60_000;

export function ago(ms: number): string {
  return new Date(NOW.getTime() - ms).toISOString();
}

export function inFuture(ms: number): string {
  return new Date(NOW.getTime() + ms).toISOString();
}

type ItemInput = Partial<Omit<SnapshotItem, "number">> & { number: number };

export function item(input: ItemInput): SnapshotItem {
  const base = {
    itemId: `PVTI_${input.number}`,
    nodeId: `I_${input.number}`,
    title: `Issue ${input.number}`,
    url: `https://github.com/o/r/issues/${input.number}`,
    state: "open" as const,
    labels: [],
    assignees: [],
    createdAt: ago(2 * DAY),
    updatedAt: ago(1 * DAY),
    fields: {},
    rejectionCount: 0,
    blockedBy: [],
  };
  return { ...base, ...input } as SnapshotItem;
}

/** A closed item that took `tookDays` to finish and closed `closedDaysAgo` ago. */
export function closed(
  number: number,
  closedDaysAgo: number,
  tookDays = 2,
  extra: Partial<SnapshotItem> = {}
): SnapshotItem {
  return item({
    number,
    state: "closed",
    status: "Done",
    createdAt: ago((closedDaysAgo + tookDays) * DAY),
    updatedAt: ago(closedDaysAgo * DAY),
    closedAt: ago(closedDaysAgo * DAY),
    ...extra,
  });
}

export function agent(input: Partial<SnapshotAgent> & { id: string }): SnapshotAgent {
  return { name: input.id, status: "working", ...input } as SnapshotAgent;
}

export function pr(input: Partial<SnapshotPullRequest> & { number: number }): SnapshotPullRequest {
  return {
    title: `PR ${input.number}`,
    url: `https://github.com/o/r/pull/${input.number}`,
    state: "open",
    isDraft: false,
    createdAt: ago(2 * DAY),
    updatedAt: ago(1 * DAY),
    reviewDecision: "none",
    ciState: "success",
    linkedIssueNumbers: [],
    ...input,
  } as SnapshotPullRequest;
}

export function snapshot(overrides: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
  return ProjectSnapshotSchema.parse({
    meta: {
      projectId: "PVT_1",
      title: "Board",
      repo: { owner: "o", repo: "r" },
      takenAt: NOW.toISOString(),
      graphqlCost: 3,
      rateLimitRemaining: 4000,
      rateLimitLimit: 5000,
      pages: 1,
      truncation: {},
      totals: { items: 0, pullRequests: 0, milestones: 0 },
    },
    items: [],
    milestones: [],
    iterations: [],
    pullRequests: [],
    agents: [],
    platform: { unpaidDebitCount: 0, claimDrift: {} },
    ...overrides,
  });
}

/**
 * A project in good shape: steady throughput (3 closed/week, last week included),
 * work moving, a fresh agent heartbeat, a sprint on its ideal burndown, a milestone
 * finishing early. Every detector must stay silent on it.
 */
export function healthySnapshot(): ProjectSnapshot {
  const recentClosed = [1, 3, 5].map((d, i) => closed(10 + i, d, 2, { milestoneNumber: 1 }));
  const baselineClosed = [9, 11, 13, 15, 17, 19, 21, 23, 25].map((d, i) =>
    closed(20 + i, d, 2, { milestoneNumber: 1 })
  );
  const sprintClosed = closed(40, 1, 1, {
    sprint: { iterationId: "it1", title: "S1", startDate: "2026-03-09", durationDays: 14 },
  });
  const working = item({
    number: 50,
    status: "In Progress",
    claimedBy: "a1",
    claimedAt: ago(30 * MIN),
    heartbeat: ago(5 * MIN),
    sprint: { iterationId: "it1", title: "S1", startDate: "2026-03-09", durationDays: 14 },
    milestoneNumber: 1,
  });
  const sprintMates = [51, 52, 53].map((n) =>
    item({
      number: n,
      status: "Todo",
      assignees: ["alice"],
      sprint: { iterationId: "it1", title: "S1", startDate: "2026-03-09", durationDays: 14 },
    })
  );
  return snapshot({
    items: [...recentClosed, ...baselineClosed, sprintClosed, working, ...sprintMates],
    milestones: [
      {
        number: 1,
        title: "v1",
        dueOn: inFuture(50 * DAY),
        state: "open",
        openIssues: 2,
        closedIssues: 12,
      },
    ],
    iterations: [
      { id: "it1", title: "S1", startDate: "2026-03-09", durationDays: 14, done: false },
    ],
    pullRequests: [pr({ number: 7, linkedIssueNumbers: [50] })],
    agents: [
      agent({
        id: "a1",
        role: "engineer",
        status: "working",
        currentTaskId: "50",
        lastHeartbeat: ago(5 * MIN),
        budget: { used: 100, total: 1000, warningFraction: 0.8, ownerId: "a1" },
      }),
    ],
    platform: {
      unpaidDebitCount: 0,
      claimDrift: {
        registryClaims: [{ agentId: "a1", taskId: "50" }],
        boardClaims: [{ number: 50, claimedBy: "a1" }],
      },
    },
  });
}
