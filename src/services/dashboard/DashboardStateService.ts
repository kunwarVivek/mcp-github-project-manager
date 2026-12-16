import type { FleetBudgetBrief, SprintHealthBrief, SwarmAttentionBrief } from "../../domain/briefs";
import {
  DASHBOARD_SECTIONS,
  type DashboardSection,
  type DashboardState,
} from "../../domain/dashboard/state";
import { ValidationError } from "../../domain/errors";
import type { InsightRole } from "../../domain/insights/types";
import type { InsightListQuery, InsightListResult } from "../insights/InsightService";

/** What the dashboard needs from `InsightService`. */
export interface DashboardInsights {
  list(query: InsightListQuery): Promise<InsightListResult>;
}

/** What the dashboard needs from `BriefService`. */
export interface DashboardBriefs {
  fleetBudget(projectId: string): Promise<FleetBudgetBrief>;
  swarmAttention(projectId: string): Promise<SwarmAttentionBrief>;
  sprintHealth(projectId: string): Promise<SprintHealthBrief>;
}

/** Computes the dashboard state; the AG-UI stream depends only on this. */
export interface DashboardStateSource {
  compute(projectId: string, role: InsightRole): Promise<DashboardState>;
  /** The project changed on GitHub: the next `compute` must read it again, not reuse a recent read. */
  invalidate?(projectId: string): void;
}

/** What the dashboard needs from `ProjectSnapshotService`. */
export interface DashboardSnapshots {
  invalidate(projectId?: string): void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Builds {@link DashboardState} from the insight digest and the role briefs.
 * Sections fail independently (a registry outage must not blank the sprint);
 * the call throws only when every section failed, because that state would
 * tell the viewer nothing.
 */
export class DashboardStateService implements DashboardStateSource {
  constructor(
    private readonly deps: {
      insights: DashboardInsights;
      briefs: DashboardBriefs;
      snapshots?: DashboardSnapshots;
    },
    private readonly now: () => Date = () => new Date()
  ) {}

  invalidate(projectId: string): void {
    this.deps.snapshots?.invalidate(projectId);
  }

  async compute(projectId: string, role: InsightRole): Promise<DashboardState> {
    const { insights, briefs } = this.deps;
    const [attention, budget, swarm, sprint] = await Promise.allSettled([
      insights.list({ projectId, role }),
      briefs.fleetBudget(projectId),
      briefs.swarmAttention(projectId),
      briefs.sprintHealth(projectId),
    ]);

    const errors: DashboardState["errors"] = {};
    const fail = (section: DashboardSection, reason: unknown): null => {
      errors[section] = messageOf(reason);
      return null;
    };

    const attentionState =
      attention.status === "fulfilled"
        ? {
            items: attention.value.items,
            ...(attention.value.total === undefined ? {} : { total: attention.value.total }),
            pageInfo: attention.value.pageInfo,
            snapshot: {
              truncated: attention.value.snapshot.truncated,
              truncationNotes: attention.value.snapshot.truncationNotes,
            },
            suppressed: attention.value.suppressed,
            warnings: attention.value.warnings,
          }
        : fail("attention", attention.reason);

    let fleet: DashboardState["fleet"] = null;
    if (budget.status === "fulfilled" && swarm.status === "fulfilled") {
      const { asOf: _budgetAsOf, ...budgetPart } = budget.value.fleet;
      const { asOf: _swarmAsOf, ...swarmPart } = swarm.value.swarm;
      fleet = {
        budget: budgetPart,
        swarm: swarmPart,
        ...(swarm.value.registryError === undefined
          ? {}
          : { registryError: swarm.value.registryError }),
      };
    } else {
      const cause =
        budget.status === "rejected"
          ? budget.reason
          : swarm.status === "rejected"
            ? swarm.reason
            : undefined;
      fail("fleet", cause);
    }

    let sprintState: DashboardState["sprint"] = null;
    if (sprint.status === "fulfilled") {
      sprintState = { ...sprint.value.health, nextActions: sprint.value.nextActions };
    }
    // No running sprint is a normal state, not an error.
    else if (!(sprint.reason instanceof ValidationError)) fail("sprint", sprint.reason);

    if (DASHBOARD_SECTIONS.every((s) => errors[s] !== undefined)) {
      throw new Error(
        `Dashboard state unavailable: ${DASHBOARD_SECTIONS.map((s) => `${s}: ${errors[s]}`).join("; ")}`
      );
    }

    return {
      projectId,
      role,
      asOf: this.now().toISOString(),
      attention: attentionState,
      fleet,
      sprint: sprintState,
      errors,
    };
  }
}
