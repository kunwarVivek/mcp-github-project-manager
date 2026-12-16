import type { AgentHealth } from "../../../src/domain/agent-health";
import type { AgentActivityEntry } from "../../../src/domain/agent-orchestration-types";
import type { FleetBudget, SwarmAttention } from "../../../src/domain/briefs";
import type { FleetBudgetBrief, SwarmAttentionBrief } from "../../../src/domain/briefs/types";
import type { DashboardAttention as RestAttention } from "../../../src/domain/dashboard/api";
import type {
  DashboardFleet,
  DashboardState,
  DashboardAttention as StateAttention,
} from "../../../src/domain/dashboard/state";
import type { Insight, SuppressedSummary } from "../../../src/domain/insights/types";
import type { UiRole } from "./roles";

/** What the attention ledger renders, whether it came from REST or the live AG-UI state. */
export interface AttentionModel {
  items: Insight[];
  suppressed: SuppressedSummary;
  warnings: string[];
  /** Everything visible to the role; `items` is only the ranked top of it. Absent when not reported. */
  total?: number;
  /** More visible items exist beyond `items`. */
  hasMore: boolean;
  /** Why the underlying read is a lower bound, when the snapshot was cut short. */
  incomplete?: string;
}

/** The attention fields REST and the live state share (the state frame mirrors the REST names). */
interface AttentionWire {
  items: Insight[];
  suppressed: SuppressedSummary;
  warnings: string[];
  total?: number;
  pageInfo?: { hasMore: boolean };
  snapshot?: { truncated: boolean; truncationNotes: string[] };
}

export function attentionFromWire(dto: AttentionWire): AttentionModel {
  return {
    items: dto.items,
    suppressed: dto.suppressed,
    warnings: dto.warnings,
    total: dto.total,
    hasMore: dto.pageInfo?.hasMore ?? false,
    incomplete: dto.snapshot?.truncated
      ? dto.snapshot.truncationNotes.join(" ") || "The project snapshot was cut short."
      : undefined,
  };
}

export function attentionFromRest(dto: RestAttention): AttentionModel {
  return attentionFromWire(dto);
}

export function attentionFromState(state: StateAttention): AttentionModel {
  return attentionFromWire(state);
}

/**
 * A live frame that does not say how complete the read was (or how many items exist in all)
 * must not erase what the REST read already told the reader: the lower-bound notice and the
 * total survive until a frame carries its own.
 */
export function mergeLiveAttention(
  live: AttentionModel,
  rest: AttentionModel | undefined
): AttentionModel {
  if (rest === undefined) return live;
  return {
    ...live,
    total: live.total ?? rest.total,
    hasMore: live.hasMore || (live.total === undefined && rest.hasMore),
    incomplete: live.incomplete ?? rest.incomplete,
  };
}

export interface FleetModel {
  budget: Omit<FleetBudget, "asOf">;
  swarm: Omit<SwarmAttention, "asOf">;
  /** The registry could not be read: an empty fleet then means "unknown", not "no agents". */
  registryError?: string;
  caveats: string[];
}

export function fleetFromRest(swarm: SwarmAttentionBrief, budget: FleetBudgetBrief): FleetModel {
  const caveats = [...new Set([...swarm.caveats, ...budget.caveats])];
  return { budget: budget.fleet, swarm: swarm.swarm, registryError: swarm.registryError, caveats };
}

export function fleetFromState(fleet: DashboardFleet): FleetModel {
  return {
    budget: fleet.budget,
    swarm: fleet.swarm,
    registryError: fleet.registryError,
    caveats: [],
  };
}

/** The live state is shaped for one role; it is only usable for the view showing that role. */
export function liveStateFor(
  state: DashboardState | undefined,
  role: UiRole
): DashboardState | undefined {
  return state !== undefined && state.role === role ? state : undefined;
}

/** A roster row as the server sends it: the registry entry plus the one verdict (`classifyAgentHealth`). */
export type RosterEntry = AgentActivityEntry & { health: AgentHealth };
