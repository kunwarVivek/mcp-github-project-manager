import type {
  DashboardAgents,
  DashboardBriefName,
  DashboardBriefs,
  DashboardAttention as RestAttention,
} from "../../../src/domain/dashboard/api";
import type { DashboardSprint } from "../../../src/domain/dashboard/state";
import {
  type AttentionModel,
  attentionFromRest,
  attentionFromState,
  type FleetModel,
  fleetFromRest,
  fleetFromState,
  liveStateFor,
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
  return preferLive(rest, state?.attention ? attentionFromState(state.attention) : undefined);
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
  return preferLive(rest, state?.fleet ? fleetFromState(state.fleet) : undefined);
}

/** `null` data means no sprint is running, not a failed read. */
export function useSprintHealth(role: UiRole): Resource<DashboardSprint | null> {
  const { live } = useDashboard();
  const rest = useResource<DashboardSprint | null>(`sprint:${role}`, async (api, signal) => {
    const brief = await api.get<DashboardBriefs["sprint_health"]>(
      `${API}/briefs/sprint_health`,
      signal
    );
    return { ...brief.health, nextActions: brief.nextActions };
  });
  const state = liveStateFor(live.state, role);
  // State carries `sprint: null` when no sprint runs today; only a section error leaves it unknown.
  const liveSprint =
    state !== undefined && state.errors.sprint === undefined ? state.sprint : undefined;
  return preferLive(rest, liveSprint);
}

export function useAgents(refreshToken?: unknown): Resource<DashboardAgents> {
  return useResource(
    "agents",
    (api, signal) =>
      api.get<DashboardAgents>(`${API}/agents?limit=100&includeOffline=true`, signal),
    refreshToken
  );
}
