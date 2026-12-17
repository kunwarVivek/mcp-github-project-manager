import type { ProjectSnapshot } from "../../../../../domain/insights/snapshot";
import type { InsightType } from "../../../../../domain/insights/types";
import {
  agent,
  ago,
  closed,
  DAY,
  healthySnapshot,
  inFuture,
  item,
  MIN,
  pr,
} from "../snapshotFixture";

/** One crafted snapshot per insight type on which its detector fires; shared by detector and closure tests. */

export function withHealthy(extra: Partial<ProjectSnapshot>): ProjectSnapshot {
  const base = healthySnapshot();
  return { ...base, ...extra };
}

const sprintRef = { iterationId: "it2", title: "S2", startDate: "2026-03-02", durationDays: 14 };

/** `count` unscheduled, unstarted, untouched-for-`idleDays` items: backlog for the hygiene detectors. */
const backlog = (count: number, idleDays = 2, first = 700) =>
  Array.from({ length: count }, (_, i) =>
    item({ number: first + i, status: "Todo", updatedAt: ago(idleDays * DAY) })
  );

/** Agent a1 silent for 25 of its 30 minutes: close to the stale limit, not past it. */
const staleSoonSnapshot = () =>
  withHealthy({
    agents: [
      agent({
        id: "a1",
        role: "engineer",
        status: "working",
        currentTaskId: "50",
        lastHeartbeat: ago(25 * MIN),
      }),
    ],
    items: healthySnapshot().items.map((i) =>
      i.number === 50 ? { ...i, heartbeat: ago(25 * MIN) } : i
    ),
  });

/** A milestone 20 issues short of done, 10 days from due, closing 1/day, with a blocked chain in scope. */
const releaseUnlikelySnapshot = () =>
  withHealthy({
    milestones: [
      {
        number: 2,
        title: "v2",
        dueOn: inFuture(10 * DAY),
        state: "open",
        openIssues: 20,
        closedIssues: 14,
      },
    ],
    items: [
      ...healthySnapshot().items,
      ...Array.from({ length: 14 }, (_, i) => closed(500 + i, i, 2, { milestoneNumber: 2 })),
      item({ number: 600, milestoneNumber: 2 }),
      item({ number: 601, milestoneNumber: 2, blockedBy: [{ number: 600, state: "open" }] }),
      item({ number: 602, milestoneNumber: 2, blockedBy: [{ number: 600, state: "open" }] }),
    ],
  });

/** A crafted snapshot that must make exactly this detector fire. */
export const FIRING: Record<InsightType, () => ProjectSnapshot> = {
  milestone_at_risk: () =>
    withHealthy({
      milestones: [
        {
          number: 2,
          title: "v2",
          dueOn: inFuture(5 * DAY),
          state: "open",
          openIssues: 10,
          closedIssues: 2,
        },
      ],
    }),
  sprint_off_track: () =>
    withHealthy({
      iterations: [
        { id: "it2", title: "S2", startDate: "2026-03-02", durationDays: 14, done: false },
      ],
      items: [
        ...Array.from({ length: 9 }, (_, i) => item({ number: 300 + i, sprint: sprintRef })),
        closed(309, 1, 1, { sprint: sprintRef }),
      ],
    }),
  throughput_drop: () =>
    withHealthy({
      // 12 items closed in the three weeks before last week, none since
      items: Array.from({ length: 12 }, (_, i) => closed(400 + i, 9 + i)),
    }),
  cycle_time_outlier: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({ number: 410, status: "In Progress", createdAt: ago(20 * DAY), assignees: ["dave"] }),
      ],
    }),
  wip_overload: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        ...Array.from({ length: 6 }, (_, i) =>
          item({ number: 420 + i, status: "In Progress", assignees: ["bob"] })
        ),
      ],
    }),
  blocked_chain: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({ number: 100 }),
        item({ number: 101, blockedBy: [{ number: 100, state: "open" }] }),
        item({ number: 102, blockedBy: [{ number: 101, state: "open" }] }),
        item({ number: 103, blockedBy: [{ number: 100, state: "open" }] }),
      ],
    }),
  stalled_item: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({
          number: 430,
          status: "In Progress",
          assignees: ["carol"],
          updatedAt: ago(10 * DAY),
        }),
      ],
    }),
  unowned_ready_work: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({ number: 440, status: "Todo" }),
        item({ number: 441, status: "Todo" }),
      ],
      agents: [...healthySnapshot().agents, agent({ id: "a2", status: "idle", role: "engineer" })],
    }),
  dependency_cycle: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({ number: 200, blockedBy: [{ number: 201, state: "open" }] }),
        item({ number: 201, blockedBy: [{ number: 202, state: "open" }] }),
        item({ number: 202, blockedBy: [{ number: 200, state: "open" }] }),
      ],
    }),
  agent_stale: () =>
    withHealthy({
      agents: [
        agent({
          id: "a1",
          role: "engineer",
          status: "working",
          currentTaskId: "50",
          lastHeartbeat: ago(90 * MIN),
        }),
      ],
      items: healthySnapshot().items.map((i) =>
        i.number === 50 ? { ...i, heartbeat: ago(90 * MIN) } : i
      ),
    }),
  claim_without_progress: () =>
    withHealthy({
      pullRequests: [],
      items: healthySnapshot().items.map((i) =>
        i.number === 50 ? { ...i, claimedAt: ago(5 * 60 * MIN) } : i
      ),
    }),
  budget_burn_risk: () =>
    withHealthy({
      agents: [
        agent({
          id: "a1",
          currentTaskId: "50",
          lastHeartbeat: ago(5 * MIN),
          budget: { used: 850, total: 1000, warningFraction: 0.8, ownerId: "a1" },
        }),
      ],
    }),
  budget_exhausted: () =>
    withHealthy({
      agents: [
        agent({
          id: "a1",
          currentTaskId: "50",
          lastHeartbeat: ago(5 * MIN),
          budget: { used: 1000, total: 1000, ownerId: "a1" },
        }),
      ],
    }),
  agent_blocked: () =>
    withHealthy({
      agents: [
        agent({ id: "a1", status: "blocked", currentTaskId: "50", lastHeartbeat: ago(40 * MIN) }),
      ],
    }),
  review_queue_aging: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({
          number: 450,
          status: "Review",
          reviewState: "awaiting_review",
          updatedAt: ago(3 * DAY),
        }),
      ],
    }),
  review_submitter_silent: () =>
    withHealthy({
      agents: [
        agent({
          id: "w1",
          role: "engineer",
          status: "needs_review",
          currentTaskId: "452",
          lastHeartbeat: ago(90 * MIN),
        }),
      ],
      items: [
        ...healthySnapshot().items,
        item({
          number: 452,
          status: "Review",
          reviewState: "awaiting_review",
          updatedAt: ago(2 * 60 * MIN),
        }),
      ],
    }),
  review_pending: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({
          number: 451,
          status: "Review",
          reviewState: "awaiting_review",
          updatedAt: ago(2 * 60 * MIN),
        }),
      ],
    }),
  prd_unplanned: () =>
    withHealthy({
      prds: [
        {
          number: 90,
          title: "Checkout PRD",
          url: "https://github.com/o/r/issues/90",
          createdAt: ago(10 * DAY),
          subIssueCount: 0,
          referencingIssueCount: 0,
        },
      ],
    }),
  pr_ci_red: () =>
    withHealthy({
      pullRequests: [pr({ number: 8, ciState: "failure" })],
    }),
  pr_stale: () =>
    withHealthy({
      pullRequests: [
        pr({ number: 9, updatedAt: ago(10 * DAY), reviewDecision: "review_required" }),
      ],
    }),
  work_product_failing: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({
          number: 460,
          status: "Review",
          reviewState: "awaiting_review",
          claimedBy: "a1",
          updatedAt: ago(2 * 60 * MIN),
        }),
      ],
      pullRequests: [pr({ number: 11, ciState: "failure", linkedIssueNumbers: [460] })],
    }),
  rejection_loop: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({ number: 470, rejectionCount: 3, assignees: ["erin"] }),
      ],
    }),
  rate_limit_pressure: () =>
    withHealthy({
      meta: { ...healthySnapshot().meta, rateLimitRemaining: 300, rateLimitLimit: 5000 },
    }),
  registry_drift: () =>
    withHealthy({
      platform: {
        unpaidDebitCount: 0,
        claimDrift: {
          registryClaims: [
            { agentId: "a1", taskId: "50" },
            { agentId: "a3", taskId: "77" },
          ],
          boardClaims: [{ number: 50, claimedBy: "a1" }],
        },
      },
    }),
  pr_merged_unsettled: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({ number: 460, status: "In Review", agentStatus: "review", claimedBy: "a1" }),
      ],
      pullRequests: [
        pr({
          number: 461,
          state: "merged",
          linkedIssueNumbers: [460],
          updatedAt: ago(3 * 60 * MIN),
        }),
      ],
      agents: [
        ...healthySnapshot().agents,
        agent({ id: "rev1", role: "reviewer", status: "idle" }),
      ],
    }),
  unpaid_debit_pending: () =>
    withHealthy({ platform: { ...healthySnapshot().platform, unpaidDebitCount: 3 } }),
  agent_stale_soon: staleSoonSnapshot,
  claim_at_risk: staleSoonSnapshot,
  review_sla_forecast: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({
          number: 480,
          status: "Review",
          reviewState: "awaiting_review",
          updatedAt: ago(20 * 60 * MIN),
        }),
      ],
    }),
  release_unlikely: releaseUnlikelySnapshot,
  scope_creep: () =>
    withHealthy({
      iterations: [
        { id: "it2", title: "S2", startDate: "2026-03-02", durationDays: 14, done: false },
      ],
      items: [
        ...Array.from({ length: 4 }, (_, i) =>
          item({ number: 300 + i, sprint: sprintRef, createdAt: ago(10 * DAY) })
        ),
        ...Array.from({ length: 4 }, (_, i) =>
          item({ number: 310 + i, sprint: sprintRef, createdAt: ago(2 * DAY) })
        ),
      ],
    }),
  single_point_of_failure: () =>
    withHealthy({
      milestones: [
        {
          number: 2,
          title: "v2",
          dueOn: inFuture(30 * DAY),
          state: "open",
          openIssues: 6,
          closedIssues: 0,
        },
      ],
      items: [
        ...healthySnapshot().items,
        ...Array.from({ length: 5 }, (_, i) =>
          item({ number: 610 + i, milestoneNumber: 2, claimedBy: "a1", status: "In Progress" })
        ),
        item({ number: 615, milestoneNumber: 2 }),
      ],
    }),
  backlog_unprioritized: () => withHealthy({ items: [...healthySnapshot().items, ...backlog(5)] }),
  backlog_unestimated: () => withHealthy({ items: [...healthySnapshot().items, ...backlog(5)] }),
  backlog_stale: () => withHealthy({ items: [...healthySnapshot().items, ...backlog(5, 40)] }),
  backlog_orphaned: () => withHealthy({ items: [...healthySnapshot().items, ...backlog(5)] }),
};
