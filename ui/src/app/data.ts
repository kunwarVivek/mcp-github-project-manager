import type {
  DashboardAgentActivity,
  DashboardAgentDetail,
  DashboardAgents,
  DashboardAttention,
  DashboardAuditSummary,
  DashboardBriefName,
  DashboardBriefs,
  DashboardInsight,
  DashboardInsights,
  DashboardMilestone,
  DashboardPolicy,
  DashboardProjects,
  DashboardReviewQueue,
  DashboardSetup,
  DashboardTask,
  DashboardAttention as RestAttention,
} from "../../../src/domain/dashboard/api";
import type { DashboardSprint } from "../../../src/domain/dashboard/state";
import {
  type AttentionQuery,
  getAgent,
  getAgentActivity,
  getAttention,
  getAuditSummary,
  getInsight,
  getInsights,
  getMilestone,
  getMilestoneReadiness,
  getPolicy,
  getProjects,
  getReviewQueue,
  getSetup,
  getTask,
} from "../lib/endpoints";
import {
  type AttentionModel,
  attentionFromRest,
  attentionFromState,
  type FleetModel,
  fleetFromRest,
  fleetFromState,
  liveStateFor,
  mergeLiveAttention,
} from "../lib/models";
import type { UiRole } from "../lib/roles";
import { useDashboard } from "./context";
import { preferLive, type Resource, useResource } from "./useResource";

const API = "/api/v1";

export function useBrief<N extends DashboardBriefName>(
  name: N,
  refreshToken?: unknown
): Resource<DashboardBriefs[N]> {
  return useResource(
    `brief:${name}`,
    (api, signal) => api.get<DashboardBriefs[N]>(`${API}/briefs/${name}`, signal),
    refreshToken
  );
}

/** Briefs the live state does not carry refresh when its content moves (`asOf`), not on every delta. */
export function useLiveRefreshToken(): string | undefined {
  return useDashboard().live.state?.asOf;
}

export function useAttention(role: UiRole): Resource<AttentionModel> {
  const { live } = useDashboard();
  const rest = useResource(`attention:${role}`, async (api, signal) =>
    attentionFromRest(await api.get<RestAttention>(`${API}/attention?role=${role}`, signal))
  );
  const state = liveStateFor(live.state, role);
  const liveModel = state?.attention
    ? mergeLiveAttention(attentionFromState(state.attention), rest.data)
    : undefined;
  return preferLive(rest, liveModel, live.updatedAt);
}

export function useFleet(role: UiRole): Resource<FleetModel> {
  const { live } = useDashboard();
  const rest = useResource(`fleet:${role}`, async (api, signal) => {
    const [swarm, budget] = await Promise.all([
      api.get<DashboardBriefs["swarm_attention"]>(`${API}/briefs/swarm_attention`, signal),
      api.get<DashboardBriefs["fleet_budget"]>(`${API}/briefs/fleet_budget`, signal),
    ]);
    return fleetFromRest(swarm, budget);
  });
  const state = liveStateFor(live.state, role);
  // A live frame carries no brief caveats; keep the ones the REST read reported.
  const liveFleet = state?.fleet
    ? { ...fleetFromState(state.fleet), caveats: rest.data?.caveats ?? [] }
    : undefined;
  return preferLive(rest, liveFleet, live.updatedAt);
}

/** The running sprint as the panel shows it: health, the calls to fix it, and what the brief could not measure. */
export interface SprintModel {
  health: DashboardSprint;
  caveats: string[];
}

/** `null` data means no sprint is running, not a failed read. */
export function useSprintHealth(role: UiRole): Resource<SprintModel | null> {
  const { live } = useDashboard();
  const rest = useResource<SprintModel | null>(`sprint:${role}`, async (api, signal) => {
    const brief = await api.get<DashboardBriefs["sprint_health"]>(
      `${API}/briefs/sprint_health`,
      signal
    );
    return {
      health: { ...brief.health, nextActions: brief.nextActions },
      caveats: brief.caveats,
    };
  });
  const state = liveStateFor(live.state, role);
  // State carries `sprint: null` when no sprint runs today; only a section error leaves it unknown.
  const liveSprint =
    state !== undefined && state.errors.sprint === undefined ? state.sprint : undefined;
  const liveModel =
    liveSprint === undefined
      ? undefined
      : liveSprint === null
        ? null
        : { health: liveSprint, caveats: rest.data?.caveats ?? [] };
  return preferLive(rest, liveModel, live.updatedAt);
}

export function useAgents(refreshToken?: unknown): Resource<DashboardAgents> {
  return useResource(
    "agents",
    (api, signal) =>
      api.get<DashboardAgents>(`${API}/agents?limit=100&includeOffline=true`, signal),
    refreshToken
  );
}

/** One page of the attention digest for a role, with the filters the server applies. */
export function useAttentionPage(
  query: AttentionQuery,
  refreshToken?: unknown
): Resource<DashboardAttention> {
  const key = `attention-page:${JSON.stringify(query)}`;
  return useResource(key, (api, signal) => getAttention(api, query, signal), refreshToken);
}

export const useTask = (number: number): Resource<DashboardTask> =>
  useResource(`task:${number}`, (api, signal) => getTask(api, number, signal));

export const useMilestone = (number: number): Resource<DashboardMilestone> =>
  useResource(`milestone:${number}`, (api, signal) => getMilestone(api, number, signal));

/** The milestone's release gates; a failed read leaves the rest of the page standing. */
export const useMilestoneReadiness = (
  number: number
): Resource<DashboardBriefs["release_readiness"]> =>
  useResource(`milestone-readiness:${number}`, (api, signal) =>
    getMilestoneReadiness(api, number, signal)
  );

export const useInsight = (insightId: string, refreshToken?: unknown): Resource<DashboardInsight> =>
  useResource(
    `insight:${insightId}`,
    (api, signal) => getInsight(api, insightId, signal),
    refreshToken
  );

/** Every raised insight (strongest first): what a record's page filters to "about this". */
export const useInsights = (refreshToken?: unknown): Resource<DashboardInsights> =>
  useResource("insights", (api, signal) => getInsights(api, signal), refreshToken);

export const useAgentDetail = (agentId: string): Resource<DashboardAgentDetail> =>
  useResource(`agent:${agentId}`, (api, signal) => getAgent(api, agentId, signal));

export const usePolicy = (): Resource<DashboardPolicy> =>
  useResource("policy", (api, signal) => getPolicy(api, signal));

export const useSetup = (): Resource<DashboardSetup> =>
  useResource("setup", (api, signal) => getSetup(api, signal));

export const useAuditSummary = (): Resource<DashboardAuditSummary> =>
  useResource("audit-summary", (api, signal) => getAuditSummary(api, signal));

export const useProjects = (): Resource<DashboardProjects> =>
  useResource("projects", (api, signal) => getProjects(api, signal));

const ACTIVITY_WANTED = 20;
const ACTIVITY_MAX_PAGES = 5;

/**
 * An agent's recent activity, newest first. A page can come back short while more exist, so
 * pages are followed until `ACTIVITY_WANTED` items are in hand or the feed ends.
 */
export const useAgentActivity = (
  agentId: string,
  refreshToken?: unknown
): Resource<DashboardAgentActivity["items"]> =>
  useResource(
    `agent-activity:${agentId}`,
    async (api, signal) => {
      const items: DashboardAgentActivity["items"] = [];
      let cursor: string | undefined;
      for (let page = 0; page < ACTIVITY_MAX_PAGES && items.length < ACTIVITY_WANTED; page++) {
        const result = await getAgentActivity(api, agentId, { limit: 50, cursor }, signal);
        items.push(...result.items);
        if (!result.pageInfo.hasMore || result.pageInfo.nextCursor === undefined) break;
        cursor = result.pageInfo.nextCursor;
      }
      return items;
    },
    refreshToken
  );

/** The review queue, longest wait first; `total` and `overSla` count the whole queue, `items` is bounded by `limit`. */
export const useReviewQueue = (
  limit?: number,
  refreshToken?: unknown
): Resource<DashboardReviewQueue> =>
  useResource(
    `review-queue:${limit ?? "default"}`,
    (api, signal) => getReviewQueue(api, limit, signal),
    refreshToken
  );

/** Committed against completed work of the last sprints (`lastN`, default 6). */
export const useVelocityChart = (
  lastN?: number,
  refreshToken?: unknown
): Resource<DashboardBriefs["velocity_chart"]> =>
  useResource(
    `velocity-chart:${lastN ?? "default"}`,
    (api, signal) =>
      api.get<DashboardBriefs["velocity_chart"]>(
        `${API}/briefs/velocity_chart${lastN === undefined ? "" : `?lastN=${lastN}`}`,
        signal
      ),
    refreshToken
  );

/** Remaining work per day of the running sprint against the ideal line. */
export const useBurndownChart = (
  refreshToken?: unknown
): Resource<DashboardBriefs["burndown_chart"]> =>
  useResource(
    "burndown-chart",
    (api, signal) =>
      api.get<DashboardBriefs["burndown_chart"]>(`${API}/briefs/burndown_chart`, signal),
    refreshToken
  );

/** The claimed-to-closed distribution of the team, or of one agent when `agentId` is given. */
export const useCycleTimeChart = (
  agentId?: string,
  refreshToken?: unknown
): Resource<DashboardBriefs["cycle_time_chart"]> =>
  useResource(
    `cycle-time-chart:${agentId ?? "team"}`,
    (api, signal) =>
      api.get<DashboardBriefs["cycle_time_chart"]>(
        `${API}/briefs/cycle_time_chart${
          agentId === undefined ? "" : `?agentId=${encodeURIComponent(agentId)}`
        }`,
        signal
      ),
    refreshToken
  );
