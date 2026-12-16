import { describe, expect, it, vi } from "vitest";
import { ValidationError } from "../../../../domain/errors";
import {
  type DashboardBriefs,
  type DashboardInsights,
  DashboardStateService,
} from "../../../../services/dashboard/DashboardStateService";

const NOW = new Date("2026-12-07T10:00:00Z");

const digest = {
  role: "pm",
  generatedAt: "2026-12-07T09:59:00.000Z",
  items: [],
  total: 14,
  pageInfo: { hasMore: true, nextCursor: "c2" },
  suppressed: { count: 2, byType: { stalled_item: 2 } },
  projectId: "P1",
  snapshot: { takenAt: "x", truncated: true, truncationNotes: ["items capped at 500"] },
  warnings: ["detector x failed"],
};
const fleet = {
  asOf: "2026-12-07T09:59:00.000Z",
  totalTokens: 100,
  usedTokens: 90,
  usagePercent: 90,
  warning: 1,
  exhausted: 0,
  owners: [],
};
const swarm = {
  asOf: "2026-12-07T09:59:00.000Z",
  agentsTotal: 3,
  healthy: 3,
  attention: [],
  reviewQueue: { depth: 0, items: [] },
  unclaimedReady: 0,
};
const health = { sprint: { id: "s1" }, verdict: "at_risk" };

function build(
  overrides: { insights?: Partial<DashboardInsights>; briefs?: Partial<DashboardBriefs> } = {}
) {
  const insights = {
    list: vi.fn(async () => digest),
    ...overrides.insights,
  } as unknown as DashboardInsights;
  const briefs = {
    fleetBudget: vi.fn(async () => ({ fleet })),
    swarmAttention: vi.fn(async () => ({ swarm })),
    sprintHealth: vi.fn(async () => ({ health })),
    ...overrides.briefs,
  } as unknown as DashboardBriefs;
  return new DashboardStateService({ insights, briefs }, () => NOW);
}

describe("DashboardStateService", () => {
  it("assembles attention, fleet and sprint without volatile timestamps", async () => {
    const state = await build().compute("P1", "pm");
    expect(state).toMatchObject({
      projectId: "P1",
      role: "pm",
      asOf: NOW.toISOString(),
      errors: {},
      sprint: { verdict: "at_risk" },
      attention: { suppressed: { count: 2 }, warnings: ["detector x failed"] },
      fleet: { budget: { usedTokens: 90 }, swarm: { agentsTotal: 3 } },
    });
    // A recomputation that finds nothing new must serialize identically.
    expect(JSON.stringify(state)).not.toContain("09:59:00");
  });

  it("carries the same total, pageInfo and truncation notes as GET /attention, so a live frame never overstates completeness", async () => {
    const state = await build().compute("P1", "pm");
    expect(state.attention).toMatchObject({
      total: 14,
      pageInfo: { hasMore: true, nextCursor: "c2" },
      snapshot: { truncated: true, truncationNotes: ["items capped at 500"] },
    });
  });

  it("treats 'no sprint running' as a normal null section, not an error", async () => {
    const state = await build({
      briefs: {
        sprintHealth: vi.fn(async () => {
          throw new ValidationError("No sprint is running now");
        }),
      },
    }).compute("P1", "pm");
    expect(state.sprint).toBeNull();
    expect(state.errors).toEqual({});
  });

  it("keeps the healthy sections when one fails and names the failure", async () => {
    const state = await build({
      briefs: {
        swarmAttention: vi.fn(async () => {
          throw new Error("registry unreadable");
        }),
      },
    }).compute("P1", "pm");
    expect(state.fleet).toBeNull();
    expect(state.errors.fleet).toBe("registry unreadable");
    expect(state.attention).not.toBeNull();
    expect(state.sprint).not.toBeNull();
  });

  it("throws when nothing could be computed, rather than streaming an empty dashboard", async () => {
    const boom = vi.fn(async () => {
      throw new Error("GitHub down");
    });
    await expect(
      build({
        insights: { list: boom },
        briefs: { fleetBudget: boom, swarmAttention: boom, sprintHealth: boom },
      }).compute("P1", "pm")
    ).rejects.toThrow(/GitHub down/);
  });
});

describe("DashboardStateService live-state contract", () => {
  const call = {
    tool: "manage_sprints",
    args: { action: "remove_issues", projectId: "P1", sprintId: "s1", issueIds: ["9"] },
    effect: "write" as const,
    reason: "~3 points will spill",
  };

  it("carries the sprint brief's recommended calls so an at-risk sprint is actionable on the dashboard", async () => {
    const insights = { list: vi.fn(async () => digest) } as unknown as DashboardInsights;
    const briefs = {
      fleetBudget: vi.fn(async () => ({ fleet })),
      swarmAttention: vi.fn(async () => ({ swarm })),
      sprintHealth: vi.fn(async () => ({ health, nextActions: [call] })),
    } as unknown as DashboardBriefs;
    const state = await new DashboardStateService({ insights, briefs }, () => NOW).compute(
      "P1",
      "pm"
    );
    expect(state.sprint?.verdict).toBe("at_risk");
    expect(state.sprint?.nextActions).toEqual([call]);
  });

  it("invalidate drops the shared project snapshot so the next compute re-reads GitHub", () => {
    const snapshots = { invalidate: vi.fn() };
    const service = new DashboardStateService(
      {
        insights: { list: vi.fn() } as unknown as DashboardInsights,
        briefs: {} as unknown as DashboardBriefs,
        snapshots,
      },
      () => NOW
    );
    service.invalidate("P1");
    expect(snapshots.invalidate).toHaveBeenCalledWith("P1");
  });
});
