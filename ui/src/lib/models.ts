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
  /** Why the underlying read is a lower bound, when the snapshot was cut short. */
  incomplete?: string;
}

export function attentionFromRest(dto: RestAttention): AttentionModel {
  return {
    items: dto.items,
    suppressed: dto.suppressed,
    warnings: dto.warnings,
    incomplete: dto.snapshot.truncated
      ? dto.snapshot.truncationNotes.join(" ") || "The project snapshot was cut short."
      : undefined,
  };
}

export function attentionFromState(state: StateAttention): AttentionModel {
  return { items: state.items, suppressed: state.suppressed, warnings: state.warnings };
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
