/**
 * Serves the real HttpServer (dashboard API, AG-UI stream, built /ui) over fixture
 * data, so the SPA can be developed and checked without GitHub.
 *
 *   pnpm run build:ui && pnpm run dev:ui:fixture
 *   open http://127.0.0.1:3901/ui/   (token: fixture-token)
 *
 * Data is deterministic; FIXTURE_DRIFT=1 makes it move every few seconds (budgets climb,
 * a stale agent recovers) so STATE_DELTA handling is visible. The API is the real
 * DashboardApi over fixture services, so validation and defaults are the server's own.
 * Fixture mode only: nothing here talks to GitHub.
 */
import "reflect-metadata";
import { classifyAgentHealth } from "../src/domain/agent-health";
import type { AgentActivityEntry } from "../src/domain/agent-orchestration-types";
import {
  assessSprintHealth,
  type SwarmAttention,
  summarizeFleetBudget,
} from "../src/domain/briefs";
import { buildReleaseReadiness } from "../src/domain/briefs/release-readiness";
import type { NextAction } from "../src/domain/contract/actions";
import type { DashboardBriefName } from "../src/domain/dashboard/api";
import type { DashboardAttention, DashboardState } from "../src/domain/dashboard/state";
import {
  INSIGHT_FAMILY_BY_TYPE,
  type Insight,
  type InsightRole,
} from "../src/domain/insights/types";
import { ResourceNotFoundError, ResourceStatus, ResourceType } from "../src/domain/resource-types";
import type { Milestone, Sprint } from "../src/domain/types";
import { DashboardApi } from "../src/infrastructure/dashboard/DashboardApi";
import { EventStore } from "../src/infrastructure/events/EventStore";
import { EventSubscriptionManager } from "../src/infrastructure/events/EventSubscriptionManager";
import type { GitHubWebhookHandler } from "../src/infrastructure/events/GitHubWebhookHandler";
import type {
  InboundAuthenticator,
  InboundAuthResult,
} from "../src/infrastructure/http/auth/InboundAuthenticator";
import { HttpServer } from "../src/infrastructure/http/HttpServer";
import { pageOfArray } from "../src/services/agent/AgentQueryService";
import { pluralize } from "../ui/src/lib/format";

const PORT = Number(process.env.FIXTURE_PORT ?? 3901);
const TOKEN = "fixture-token";
const PROJECT = "PVT_fixture";
const started = Date.now();

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
const inDays = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString();

/**
 * One dataset, every panel. Agents, claims, budgets, the review queue, the sprint and the
 * milestones are defined once below; each API response is derived from them, so the Fleet
 * figures, the roster, the budget table and the insights always agree.
 *
 * FIXTURE_SCENARIO=empty  nothing registered, no sprint, no milestones (empty states)
 * FIXTURE_SCENARIO=error  every section and endpoint fails (error states)
 */
const SCENARIO = process.env.FIXTURE_SCENARIO ?? "default";
const EMPTY = SCENARIO === "empty";
const FAILING = SCENARIO === "error";

const WARNING_FRACTION = 0.8;
const STALE_AFTER_MINUTES = 30;

/**
 * Off by default: every load of the page shows the same numbers. FIXTURE_DRIFT=1 makes the
 * state move every few seconds (budgets climb, a stale agent recovers) to exercise STATE_DELTA.
 */
const DRIFT = process.env.FIXTURE_DRIFT === "1";
let tick = 0;
const drift = (): number => (DRIFT ? tick : 0);

interface FixtureAgent {
  id: string;
  name: string;
  role: string;
  runtime: string;
  status: "working" | "idle" | "blocked";
  task?: { number: number; title: string; claimedMinutesAgo: number };
  heartbeatMinutesAgo: number;
  budgetTotal: number;
  budgetUsed: number;
  completedToday: number;
}

/** The registry as it is at this tick: lead-1 burns budget, builder-2 recovers after a few ticks. */
function registry(): FixtureAgent[] {
  if (EMPTY) return [];
  return [
    {
      id: "lead-1",
      name: "Lead 1",
      role: "general",
      runtime: "claude-code",
      status: "working",
      task: { number: 219, title: "Dashboard role routing", claimedMinutesAgo: 130 },
      heartbeatMinutesAgo: 2,
      budgetTotal: 20000,
      budgetUsed: Math.min(19000, 16400 + drift() * 150),
      completedToday: 3,
    },
    {
      id: "builder-2",
      name: "Builder 2",
      role: "engineer",
      runtime: "codex",
      status: "working",
      task: { number: 231, title: "Budget meter component", claimedMinutesAgo: 220 },
      heartbeatMinutesAgo: drift() > 3 ? 1 : 47,
      budgetTotal: 20000,
      budgetUsed: 5200,
      completedToday: 1,
    },
    {
      id: "scout-3",
      name: "Scout 3",
      role: "qa",
      runtime: "cli",
      status: "blocked",
      heartbeatMinutesAgo: 190,
      budgetTotal: 20000,
      budgetUsed: 20000,
      completedToday: 0,
    },
    {
      id: "reviewer-1",
      name: "Reviewer 1",
      role: "reviewer",
      runtime: "claude-code",
      status: "idle",
      heartbeatMinutesAgo: 1,
      budgetTotal: 20000,
      budgetUsed: 3000,
      completedToday: 5,
    },
  ];
}

const isStale = (a: FixtureAgent): boolean => a.heartbeatMinutesAgo >= STALE_AFTER_MINUTES;
const percentOf = (a: FixtureAgent): number =>
  Math.round((a.budgetUsed / a.budgetTotal) * 1000) / 10;
const isExhausted = (a: FixtureAgent): boolean => a.budgetUsed >= a.budgetTotal;
const isWarning = (a: FixtureAgent): boolean =>
  isExhausted(a) || a.budgetUsed / a.budgetTotal >= WARNING_FRACTION;
const LEAD_RUNS_OUT_HOURS = 3;

const BLOCKED_ON = 212;
const UNCLAIMED_READY = 5;

interface FixtureReview {
  number: number;
  title: string;
  waitingMinutes: number;
  submittedBy: string;
}

function reviews(): FixtureReview[] {
  if (EMPTY) return [];
  return [
    {
      number: 244,
      title: "Role routing for the dashboard",
      waitingMinutes: 1860,
      submittedBy: "lead-1",
    },
    { number: 240, title: "Add budget meter", waitingMinutes: 1700, submittedBy: "builder-2" },
    {
      number: 236,
      title: "Attention digest endpoint",
      waitingMinutes: 1530,
      submittedBy: "lead-1",
    },
    {
      number: 229,
      title: "Heartbeat staleness window",
      waitingMinutes: 1450,
      submittedBy: "builder-2",
    },
  ];
}

const MILESTONE_DUE_DAYS = 8;
const MILESTONE_SLIP_DAYS = 6;
const MILESTONE_OPEN = 14;
const MILESTONE_CLOSED = 22;
const dayMonth = (iso: string): string =>
  new Date(iso).toLocaleDateString("en", { day: "numeric", month: "short", timeZone: "UTC" });

function sprintHealth() {
  if (EMPTY) return null;
  return assessSprintHealth({
    sprint: { id: "s14", title: "Sprint 14", startsAt: ago(60 * 24 * 9), endsAt: inDays(5) },
    unit: "points",
    scope: 48,
    completed: 25,
    scopeAdded: 6,
    scopeRemoved: 2,
    now: new Date(),
  });
}

const sprintActions = (): NextAction[] => [
  {
    tool: "manage_sprints",
    args: { action: "plan", sprintId: "s14" },
    effect: "read",
    reason: "See which items to cut or defer to bring the sprint back on the ideal line",
  },
  {
    tool: "manage_sprints",
    args: { action: "remove_issues", sprintId: "s14", issueNumbers: [231, 219] },
    effect: "write",
    reason: "Move the lowest-priority open items out of the sprint",
  },
];

function insight(
  type: keyof typeof INSIGHT_FAMILY_BY_TYPE,
  severity: Insight["severity"],
  score: number,
  headline: string,
  subject: Insight["subject"],
  evidence: Insight["evidence"],
  roles: InsightRole[],
  next: Insight["next"],
  extra: Partial<Insight> = {}
): Insight {
  return {
    id: `${type}:${subject.ref}`,
    family: INSIGHT_FAMILY_BY_TYPE[type],
    type,
    severity,
    score,
    headline,
    subject,
    evidence,
    relatedSubjects: [],
    roles,
    next,
    firstSeenAt: ago(90),
    ...extra,
  };
}

function insights(): Insight[] {
  if (EMPTY) return [];
  const agents = registry();
  const found: Insight[] = [];
  const dueOn = inDays(MILESTONE_DUE_DAYS);
  found.push(
    insight(
      "milestone_at_risk",
      "critical",
      91,
      `Milestone v2.1 will miss ${dayMonth(dueOn)} by about ${pluralize(MILESTONE_SLIP_DAYS, "day")}`,
      {
        kind: "milestone",
        ref: "v2.1",
        title: "Dashboard release",
        url: "https://github.com/acme/app/milestone/4",
      },
      [
        { metric: "projected_slip_days", value: MILESTONE_SLIP_DAYS, threshold: 3 },
        { metric: "open_items", value: MILESTONE_OPEN, window: "14d" },
      ],
      ["exec", "pm"],
      [
        {
          tool: "manage_milestones",
          args: { action: "get", milestoneNumber: 4 },
          effect: "read",
          reason: "Inspect the open items behind the slip",
        },
        {
          tool: "manage_milestones",
          args: {
            action: "update",
            milestoneNumber: 4,
            dueOn: inDays(MILESTONE_DUE_DAYS + MILESTONE_SLIP_DAYS).slice(0, 10),
          },
          effect: "write",
          reason: "Move the due date, or cut scope to hold it",
        },
      ],
      {
        forecast: { confidence: "medium", breachAt: inDays(1) },
        relatedSubjects: [
          { kind: "issue", ref: "#212" },
          { kind: "issue", ref: "#219" },
        ],
      }
    ),
    insight(
      "blocked_chain",
      "high",
      78,
      `Three issues are blocked behind #${BLOCKED_ON} (OAuth callback)`,
      {
        kind: "issue",
        ref: `#${BLOCKED_ON}`,
        title: "OAuth callback fails behind proxy",
        url: `https://github.com/acme/app/issues/${BLOCKED_ON}`,
      },
      [
        { metric: "blocked_items", value: 3 },
        { metric: "blocked_for_days", value: 5, threshold: 2 },
      ],
      ["exec", "pm", "em", "orchestrator"],
      [
        {
          tool: "manage_issues",
          args: { action: "get", issueNumber: BLOCKED_ON },
          effect: "read",
          reason: "Read the blocker and its dependents",
        },
      ],
      { agentIds: ["scout-3"] }
    )
  );
  for (const agent of agents.filter(isStale).filter((a) => a.task !== undefined)) {
    found.push(
      insight(
        "agent_stale",
        "high",
        72,
        `Agent ${agent.id} has not reported in for ${agent.heartbeatMinutesAgo} minutes`,
        { kind: "agent", ref: agent.id },
        [
          {
            metric: "minutes_since_heartbeat",
            value: agent.heartbeatMinutesAgo,
            threshold: STALE_AFTER_MINUTES,
          },
        ],
        ["em", "orchestrator"],
        [
          {
            tool: "agent_manage",
            args: { action: "reclaim_stale", dryRun: true },
            effect: "read",
            reason: "Preview which claims would return to the pool",
          },
          {
            tool: "agent_manage",
            args: { action: "reclaim_stale" },
            effect: "write",
            reason: `Release the stale claim so another agent can take #${agent.task?.number}`,
          },
        ],
        { agentIds: [agent.id] }
      )
    );
  }
  const lead = agents.find((a) => a.id === "lead-1");
  if (lead !== undefined) {
    found.push(
      insight(
        "budget_burn_risk",
        "medium",
        55,
        `Budget for ${lead.id} runs out in about ${pluralize(LEAD_RUNS_OUT_HOURS, "hour")}`,
        { kind: "agent", ref: lead.id },
        [{ metric: "usage_percent", value: percentOf(lead), threshold: WARNING_FRACTION * 100 }],
        ["em", "orchestrator"],
        [
          {
            tool: "agent_manage",
            args: { action: "get_budget", agentId: lead.id },
            effect: "read",
            reason: "Check the budget and its sub-agents",
          },
        ],
        { agentIds: [lead.id] }
      )
    );
  }
  const queue = reviews();
  if (queue.length > 0) {
    const oldest = Math.max(...queue.map((r) => r.waitingMinutes));
    found.push(
      insight(
        "review_queue_aging",
        "high",
        69,
        `${pluralize(queue.length, "review")} ${queue.length === 1 ? "has" : "have"} waited more than a day`,
        { kind: "repo", ref: "acme/app" },
        [
          { metric: "oldest_review_hours", value: Math.round(oldest / 60), threshold: 24 },
          { metric: "queue_depth", value: queue.length },
        ],
        ["reviewer", "em"],
        [
          {
            tool: "agent_work",
            args: { action: "get_review_queue" },
            effect: "read",
            reason: "List the work waiting for review, oldest first",
          },
        ],
        { agentIds: [...new Set(queue.map((r) => r.submittedBy))] }
      )
    );
  }
  found.push(
    insight(
      "pr_ci_red",
      "medium",
      48,
      "PR #240 has failing checks and a request for review",
      {
        kind: "pr",
        ref: "#240",
        title: "Add budget meter",
        url: "https://github.com/acme/app/pull/240",
      },
      [{ metric: "failing_checks", value: 2 }],
      ["reviewer", "pm"],
      [
        {
          tool: "manage_prs",
          args: { action: "get", prNumber: 240 },
          effect: "read",
          reason: "Open the pull request and its check results",
        },
      ],
      { agentIds: ["builder-2"] }
    ),
    insight(
      "rate_limit_pressure",
      "low",
      22,
      "GitHub API budget is at 61% for this hour",
      { kind: "repo", ref: "acme/app" },
      [{ metric: "graphql_remaining", value: 1950, threshold: 1000 }],
      ["em", "orchestrator", "exec"],
      [
        {
          tool: "system",
          args: { action: "health" },
          effect: "read",
          reason: "Check API quota and server health",
        },
      ]
    )
  );
  return found;
}

function digestFor(role: InsightRole): DashboardAttention {
  const items =
    role === "worker" || EMPTY
      ? []
      : insights()
          .filter((i) => i.roles.includes(role))
          .sort((a, b) => b.score - a.score);
  return {
    items,
    total: items.length,
    pageInfo: { hasMore: false },
    snapshot: { truncated: false, truncationNotes: [] },
    suppressed:
      EMPTY || role === "worker"
        ? { count: 0, byType: {} }
        : { count: 3, byType: { stalled_item: 2, throughput_drop: 1 } },
    warnings: [],
  };
}

const envelope = (caveats: string[] = []) => ({
  generatedAt: new Date().toISOString(),
  projectId: PROJECT,
  snapshot: { takenAt: ago(1), complete: true, truncation: {}, graphqlCost: 14 },
  caveats,
  nextActions: [],
});

function budgetSummary() {
  const owners = registry().map((a) => ({
    agentId: a.id,
    totalTokens: a.budgetTotal,
    usedTokens: a.budgetUsed,
    warningFraction: WARNING_FRACTION,
    ...(a.id === "lead-1" ? { projectedExhaustionAt: inDays(LEAD_RUNS_OUT_HOURS / 24) } : {}),
  }));
  return summarizeFleetBudget(owners, new Date());
}

function swarmSummary() {
  const agents = registry();
  const attention: SwarmAttention["attention"]["items"] = [];
  for (const a of agents) {
    if (isStale(a) && a.task !== undefined) {
      attention.push({
        agentId: a.id,
        reason: "stale",
        detail: `No heartbeat while holding #${a.task.number}`,
        sinceMinutes: a.heartbeatMinutesAgo,
        next: [
          {
            tool: "agent_manage",
            args: { action: "reclaim_stale", dryRun: true },
            effect: "read",
            reason: "Preview the reclaim",
          },
        ],
      });
    }
    if (isExhausted(a)) {
      attention.push({
        agentId: a.id,
        reason: "budget_exhausted",
        detail: "Token budget is used up",
        next: [
          {
            tool: "agent_manage",
            args: { action: "get_budget", agentId: a.id },
            effect: "read",
            reason: "Inspect the budget",
          },
        ],
      });
    } else if (isWarning(a)) {
      attention.push({
        agentId: a.id,
        reason: "budget_warning",
        detail: `${percentOf(a)}% of the token budget is used`,
        next: [
          {
            tool: "agent_manage",
            args: { action: "get_budget", agentId: a.id },
            effect: "read",
            reason: "Inspect the budget",
          },
        ],
      });
    }
    if (a.status === "blocked") {
      attention.push({
        agentId: a.id,
        reason: "blocked",
        detail: `Waiting on #${BLOCKED_ON}`,
        sinceMinutes: a.heartbeatMinutesAgo,
        next: [
          {
            tool: "manage_issues",
            args: { action: "get", issueNumber: BLOCKED_ON },
            effect: "read",
            reason: "Read the blocker",
          },
        ],
      });
    }
  }
  const flagged = new Set(attention.map((row) => row.agentId));
  const queue = reviews();
  const reviewer = agents.find((a) => a.role === "reviewer");
  return {
    agentsTotal: agents.length,
    healthy: agents.filter((a) => !flagged.has(a.id)).length,
    fleet: {
      exhausted: agents.filter((a) => isExhausted(a)).length,
      stale: agents.filter((a) => !isExhausted(a) && isStale(a) && a.task !== undefined).length,
      blocked: agents.filter((a) => !isExhausted(a) && a.status === "blocked").length,
      working: agents.filter((a) => !isExhausted(a) && a.status === "working").length,
      idle: agents.filter((a) => !isExhausted(a) && a.status === "idle").length,
      offline: 0,
    },
    groups: [],
    attention: {
      items: attention,
      total: attention.length,
      pageInfo: { hasMore: false },
      truncated: false,
      view: "summary" as const,
    },
    reviewQueue: {
      depth: queue.length,
      ...(queue.length > 0
        ? { oldestMinutes: Math.max(...queue.map((r) => r.waitingMinutes)) }
        : {}),
      items: queue.map((r) => {
        const taskId = String(r.number);
        const reviewerId = reviewer?.id ?? "reviewer-1";
        return {
          taskId,
          number: r.number,
          title: r.title,
          url: `https://github.com/acme/app/pull/${r.number}`,
          waitingMinutes: r.waitingMinutes,
          submittedBy: r.submittedBy,
          next: [
            {
              tool: "agent_work",
              args: {
                action: "checkout_task",
                agentId: reviewerId,
                projectId: PROJECT,
                reviewQueue: true,
              },
              effect: "write" as const,
              reason: `Have ${reviewerId} take the next submitted task from the review queue.`,
            },
            {
              tool: "agent_work",
              args: { action: "validate_work_product", taskId },
              effect: "read" as const,
              reason: `Judge the work submitted for #${r.number} before deciding.`,
            },
            {
              tool: "agent_work",
              args: { action: "approve_task", reviewerId, taskId },
              effect: "write" as const,
              reason: `Approve #${r.number} once validation passes (reject_task with feedback otherwise).`,
            },
          ],
        };
      }),
    },
    unclaimedReady: EMPTY ? 0 : UNCLAIMED_READY,
  };
}

function fleet() {
  const { asOf: _asOf, ...budget } = budgetSummary();
  return { budget, swarm: swarmSummary() };
}

function state(role: InsightRole): DashboardState {
  if (FAILING) {
    const why = 'Fixture scenario "error": GitHub returned 502 Bad Gateway';
    return {
      projectId: PROJECT,
      role,
      asOf: new Date(started + drift() * 1000).toISOString(),
      attention: null,
      fleet: null,
      sprint: null,
      errors: { attention: why, fleet: why, sprint: why },
    };
  }
  const health = sprintHealth();
  return {
    projectId: PROJECT,
    role,
    asOf: new Date(started + drift() * 1000).toISOString(),
    attention: digestFor(role),
    fleet: fleet(),
    sprint: health === null ? null : { ...health, nextActions: sprintActions() },
    errors: {},
  };
}

function brief(name: DashboardBriefName): unknown {
  switch (name) {
    case "milestone_health": {
      if (EMPTY) return { ...envelope(), windowDays: 14, milestones: [] };
      const due = inDays(MILESTONE_DUE_DAYS);
      return {
        ...envelope(),
        windowDays: 14,
        milestones: [
          {
            milestone: { number: 4, title: "v2.1 Dashboard release", dueOn: due },
            verdict: "off_track",
            rationale: `${MILESTONE_OPEN} items open, projected ${MILESTONE_SLIP_DAYS} days after the due date.`,
            progress: {
              open: MILESTONE_OPEN,
              closed: MILESTONE_CLOSED,
              percent: Math.round((MILESTONE_CLOSED / (MILESTONE_OPEN + MILESTONE_CLOSED)) * 100),
            },
            projectedFinish: inDays(MILESTONE_DUE_DAYS + MILESTONE_SLIP_DAYS),
            slipDays: MILESTONE_SLIP_DAYS,
            throughputPerDay: 1.4,
            daysRemaining: MILESTONE_DUE_DAYS,
            nextActions: [
              {
                tool: "manage_milestones",
                args: { action: "get", milestoneNumber: 4 },
                effect: "read",
                reason: "Inspect the open items",
              },
            ],
          },
          {
            milestone: { number: 6, title: "v2.1.1 Hardening", dueOn: inDays(12) },
            verdict: "at_risk",
            rationale: "1 item open and nothing completed in the sampling window.",
            progress: { open: 1, closed: 5, percent: 83 },
            nextActions: [],
          },
          {
            milestone: { number: 5, title: "v2.2 Remote MCP", dueOn: inDays(30) },
            verdict: "on_track",
            rationale: "At 1.40 items/day the remaining 9 finish before the due date.",
            progress: { open: 9, closed: 3, percent: 25 },
            nextActions: [],
          },
          {
            milestone: { title: "Backlog grooming" },
            verdict: "unknown",
            rationale: "No due date set; cannot judge schedule.",
            progress: { open: 0, closed: 0, percent: 0 },
            nextActions: [],
          },
        ],
      };
    }
    case "release_readiness": {
      const unreviewed = reviews()[0];
      return {
        ...envelope(),
        readiness: {
          milestone: "v2.1 Dashboard release",
          checkedAt: new Date().toISOString(),
          ready: false,
          blocking: [
            {
              kind: "failing_ci",
              ref: "#240",
              reason: "2 required checks failing on Add budget meter",
              next: {
                tool: "manage_prs",
                args: { action: "get", prNumber: 240 },
                effect: "read",
                reason: "Open the failing checks",
              },
            },
            ...(unreviewed
              ? [
                  {
                    kind: "unreviewed_pr",
                    ref: `#${unreviewed.number}`,
                    reason: `No review after ${Math.round(unreviewed.waitingMinutes / 60)} hours`,
                  },
                ]
              : []),
            {
              kind: "open_issue",
              ref: `#${BLOCKED_ON}`,
              reason: `OAuth callback fails behind proxy (blocks 3 items)`,
            },
            { kind: "open_issue", ref: "#219", reason: "Dashboard role routing" },
            { kind: "missing_notes", ref: "v2.1", reason: "No release notes drafted" },
          ],
        },
      };
    }
    case "status_draft": {
      const health = sprintHealth();
      return {
        ...envelope(
          EMPTY ? [] : ["Sprint 14 has no estimates on 6 items; points are counted as 1 each."]
        ),
        draft: EMPTY
          ? {
              suggestedStatus: "ON_TRACK",
              rationale: ["Nothing is open and no sprint is running."],
              body: "## Shipped\n- Nothing this period\n",
            }
          : {
              suggestedStatus: "AT_RISK",
              rationale: [
                `Milestone v2.1 is projected ${pluralize(MILESTONE_SLIP_DAYS, "day")} late.`,
                health === null
                  ? "No sprint is running."
                  : `Sprint 14 is ${health.burndown.delta} points behind the ideal burndown.`,
              ],
              body: `## Shipped\n- Budget gate for agent checkout\n- Attention digest API\n\n## In flight\n- Dashboard UI (#219)\n\n## Risks\n- OAuth callback blocks three items (#${BLOCKED_ON})\n\n## Asks\n- Decide: cut scope or move v2.1 to ${dayMonth(inDays(MILESTONE_DUE_DAYS + MILESTONE_SLIP_DAYS))}`,
              targetDate: inDays(MILESTONE_DUE_DAYS + MILESTONE_SLIP_DAYS).slice(0, 10),
            },
        components: EMPTY
          ? []
          : [
              {
                subject: "Milestone v2.1",
                verdict: "off_track",
                rationale: `Projected ${pluralize(MILESTONE_SLIP_DAYS, "day")} late.`,
              },
              {
                subject: "Sprint 14",
                verdict: health?.verdict ?? "unknown",
                rationale: `${health?.burndown.delta ?? 0} points behind the ideal burndown.`,
              },
            ],
      };
    }
    case "sprint_health": {
      const health = sprintHealth();
      if (health === null) throw new Error("No sprint is running");
      return { ...envelope(), health, nextActions: sprintActions() };
    }
    case "swarm_attention":
      return {
        ...envelope(),
        swarm: { asOf: new Date().toISOString(), ...swarmSummary() },
      };
    case "fleet_budget":
      return { ...envelope(), fleet: budgetSummary() };
    default:
      return envelope();
  }
}

const failing = (what: string): never => {
  throw new Error(`Fixture scenario "error": ${what} is unavailable`);
};

const FIXTURE_ISO = new Date(started).toISOString();

/** The open milestones, as the milestone service would list them. */
function fixtureMilestones(): Milestone[] {
  if (EMPTY) return [];
  const make = (
    number: number,
    title: string,
    dueInDays: number,
    open: number,
    closed: number
  ) => ({
    id: String(number),
    number,
    title,
    description: "",
    status: ResourceStatus.ACTIVE,
    dueDate: inDays(dueInDays),
    createdAt: FIXTURE_ISO,
    updatedAt: FIXTURE_ISO,
    url: `https://github.com/acme/app/milestone/${number}`,
    progress: {
      percent: Math.round((closed / (open + closed)) * 100),
      complete: closed,
      total: open + closed,
    },
  });
  return [
    make(4, "v2.1 Dashboard release", MILESTONE_DUE_DAYS, MILESTONE_OPEN, MILESTONE_CLOSED),
    make(6, "v2.1.1 Hardening", 12, 1, 5),
    make(5, "v2.2 Remote MCP", 30, 9, 3),
  ];
}

const fixtureSprint = (): Sprint | null =>
  EMPTY
    ? null
    : {
        id: "s14",
        title: "Sprint 14",
        description: "",
        startDate: ago(60 * 24 * 9).slice(0, 10),
        endDate: inDays(5).slice(0, 10),
        status: ResourceStatus.ACTIVE,
        issues: [],
        createdAt: FIXTURE_ISO,
        updatedAt: FIXTURE_ISO,
      };

const activityEntry = (a: FixtureAgent): AgentActivityEntry => ({
  agent: {
    id: a.id,
    name: a.name,
    role: a.role as AgentActivityEntry["agent"]["role"],
    runtime: a.runtime as AgentActivityEntry["agent"]["runtime"],
    status: a.status,
  },
  ...(a.task
    ? {
        currentTask: {
          issueId: String(a.task.number),
          issueNumber: a.task.number,
          title: a.task.title,
          claimedAt: ago(a.task.claimedMinutesAgo),
        },
      }
    : {}),
  lastHeartbeat: ago(a.heartbeatMinutesAgo),
  isStale: isStale(a),
  health: classifyAgentHealth(
    {
      status: a.status,
      role: a.role,
      ...(a.task ? { currentTaskId: String(a.task.number) } : {}),
      lastSeenAt: ago(a.heartbeatMinutesAgo),
      budgetExhausted: isExhausted(a),
    },
    { now: Date.now(), staleLimitMinutes: STALE_AFTER_MINUTES }
  ),
  budgetStatus: {
    usagePercent: percentOf(a),
    isWarning: isWarning(a),
    isExhausted: isExhausted(a),
  },
  completedToday: a.completedToday,
});

const eventStore = new EventStore();

/**
 * The real DashboardApi over fixture services: route validation, project resolution, the
 * release_readiness default and every error mapping are the server's own code.
 */
const api = new DashboardApi({
  config: {
    owner: "acme",
    repo: "app",
    defaultProjectId: PROJECT,
    version: "0.0.0-fixture",
    features: { agui: true, dashboard: true },
  },
  briefs: () => {
    const run = async (name: DashboardBriefName) => {
      if (FAILING) failing(`the ${name} brief`);
      return brief(name) as never;
    };
    return {
      sprintHealth: () => run("sprint_health"),
      milestoneHealth: () => run("milestone_health"),
      statusUpdateDraft: () => run("status_draft"),
      sprintPlanPreview: () => run("sprint_plan_preview"),
      swarmAttention: () => run("swarm_attention"),
      fleetBudget: () => run("fleet_budget"),
      releaseReadiness: async (_projectId, ref) => {
        if (FAILING) failing("the release_readiness brief");
        const found = fixtureMilestones().find(
          (m) => m.number === Number(ref) || m.title.toLowerCase() === String(ref).toLowerCase()
        );
        if (!found) throw new ResourceNotFoundError(ResourceType.MILESTONE, String(ref));
        if (found.number === 4) return brief("release_readiness") as never;
        const open = found.progress ? found.progress.total - found.progress.complete : 0;
        return {
          ...envelope(),
          readiness: buildReleaseReadiness(
            open === 0
              ? []
              : [
                  {
                    kind: "open_issue" as const,
                    ref: `milestone:${found.number}`,
                    reason: `${pluralize(open, "issue")} still open in "${found.title}"`,
                  },
                ],
            new Date(),
            found.title
          ),
        } as never;
      },
    };
  },
  insights: () => ({
    list: async ({ projectId, role }) => {
      if (FAILING) failing("the attention digest");
      return {
        role,
        generatedAt: new Date().toISOString(),
        projectId,
        ...digestFor(role),
        snapshot: { takenAt: ago(1), truncated: false, truncationNotes: [] },
      } as never;
    },
    listAllPage: async (_projectId, page) => {
      if (FAILING) failing("the insights list");
      return pageOfArray(
        insights().sort((a, b) => b.score - a.score),
        page
      );
    },
  }),
  agents: () => ({
    activityPage: async ({ includeOffline, limit, cursor }) => {
      if (FAILING) failing("the agent registry");
      const rows = registry().map(activityEntry);
      return pageOfArray(
        includeOffline ? rows : rows.filter((r) => r.agent.status !== ("offline" as string)),
        { limit, cursor }
      );
    },
    getAgentState: async (agentId) => {
      if (FAILING) failing("the agent registry");
      const a = registry().find((r) => r.id === agentId);
      if (!a) return undefined;
      const entry = activityEntry(a);
      return {
        agent: { ...entry.agent, capabilities: [] },
        task: a.task
          ? { taskId: String(a.task.number), issueNumber: a.task.number, title: a.task.title }
          : null,
        budget: null,
        heartbeat: {
          lastHeartbeat: entry.lastHeartbeat,
          staleAfterMinutes: STALE_AFTER_MINUTES,
          isStale: entry.isStale,
        },
        caveats: [],
      } as never;
    },
  }),
  sprints: () => ({
    listSprintsPage: async (options) => {
      if (FAILING) failing("the sprint list");
      const current = fixtureSprint();
      return pageOfArray(current ? [current] : [], options);
    },
    getCurrentSprint: async () => {
      if (FAILING) failing("the current sprint");
      return fixtureSprint();
    },
  }),
  milestones: () => ({
    listMilestonesPage: async (options) => {
      if (FAILING) failing("the milestone list");
      return pageOfArray(fixtureMilestones(), options);
    },
  }),
  events: () => eventStore,
  audit: () => ({
    enabled: false,
    queryPage: async () => failing("the audit log"),
  }),
  doctor: () => ({
    run: async () => ({
      status: "ok" as const,
      checkedAt: new Date().toISOString(),
      checks: {} as never,
      findings: [],
    }),
  }),
});

class FixtureAuthenticator implements InboundAuthenticator {
  async authenticate(header: string | undefined): Promise<InboundAuthResult> {
    if (header === `Bearer ${TOKEN}`)
      return { ok: true, method: "shared-bearer", subject: "fixture" };
    return { ok: false, status: 401, reason: "bad_token", error: "invalid_token" };
  }
}

const server = new HttpServer(
  {} as unknown as GitHubWebhookHandler,
  new EventSubscriptionManager(),
  eventStore,
  {
    port: PORT,
    host: "127.0.0.1",
    enableSSE: false,
    trustedProxies: [],
    allowedOrigins: "",
    credentialsConfigured: true,
    dashboardApi: api,
    agui: {
      source: {
        compute: async (_projectId, role) => {
          tick += 1;
          return state(role);
        },
      },
      defaultProjectId: PROJECT,
      debounceMs: 100,
      refreshMs: 6000,
      keepAliveMs: 15000,
      maxQueue: 100,
    },
  },
  undefined,
  undefined,
  new FixtureAuthenticator()
);

await server.start();
process.stderr.write(`UI fixture server: http://127.0.0.1:${PORT}/ui/ (token: ${TOKEN})\n`);
