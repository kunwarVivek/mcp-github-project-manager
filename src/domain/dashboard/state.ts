import type { FleetBudget, SprintHealth, SwarmAttention } from "../briefs";
import type { NextAction } from "../contract/actions";
import type { PageInfo } from "../contract/list-result";
import type { Insight, InsightRole, SuppressedSummary } from "../insights/types";

/**
 * The dashboard's shared state, streamed over AG-UI (`POST /agui`): one
 * `STATE_SNAPSHOT` carries a whole {@link DashboardState}, every later
 * `STATE_DELTA` is an RFC 6902 patch against the previous state.
 *
 * Volatile timestamps (`generatedAt`, `asOf` of the parts) are deliberately left
 * out: a recomputation that finds nothing new must produce an empty patch. The
 * single {@link DashboardState.asOf} moves only when the content changed.
 *
 * The dashboard UI imports this type (type-only); keep it JSON-serializable.
 */
export interface DashboardState {
  projectId: string;
  /** Role the attention digest is shaped for. */
  role: InsightRole;
  /** When this content was computed; moves only together with a content change. */
  asOf: string;
  /** Role-shaped top-K insights. `null` when the section could not be computed (see `errors`). */
  attention: DashboardAttention | null;
  /** Agent fleet: budget roll-up and who needs a decision. `null` when it could not be computed. */
  fleet: DashboardFleet | null;
  /** Health of the sprint running now; `null` when no sprint is current. */
  sprint: DashboardSprint | null;
  /** Section name -> why it is `null`. Empty when every section was computed. */
  errors: Partial<Record<DashboardSection, string>>;
}

export type DashboardSection = "attention" | "fleet" | "sprint";

export const DASHBOARD_SECTIONS: readonly DashboardSection[] = ["attention", "fleet", "sprint"];

/** The running sprint's health and the calls the sprint brief recommends (copyable on the dashboard). */
export interface DashboardSprint extends SprintHealth {
  nextActions: NextAction[];
}

export interface DashboardAttention {
  items: Insight[];
  /** Everything visible to the role is `total` (first page only); `items` is the top of it. Same fields as `GET /attention`. */
  total?: number;
  pageInfo: PageInfo;
  /** Whether the snapshot behind the digest was capped; a capped read makes `total` a lower bound. */
  snapshot: { truncated: boolean; truncationNotes: string[] };
  suppressed: SuppressedSummary;
  /** Non-fatal problems (a detector that failed, unreadable ack state). */
  warnings: string[];
}

export interface DashboardFleet {
  budget: Omit<FleetBudget, "asOf">;
  swarm: Omit<SwarmAttention, "asOf">;
  /** Set when the registry could not be read; `swarm` is then empty, not "no agents". */
  registryError?: string;
}
