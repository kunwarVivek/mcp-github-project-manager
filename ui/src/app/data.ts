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
