import type { AgentHealth, AgentHealthState } from "../../../src/domain/agent-health";
import { formatMinutes } from "./format";
import type { RosterEntry } from "./models";

export type HealthTone = "good" | "warn" | "bad" | "neutral";

/** The one word and tone per verdict; the roster, the state bar and any future surface share it. */
export const HEALTH_VIEW: Record<AgentHealthState, { label: string; tone: HealthTone }> = {
  exhausted: { label: "Out of budget", tone: "bad" },
  stale: { label: "Stale", tone: "warn" },
  blocked: { label: "Blocked", tone: "bad" },
  working: { label: "Working", tone: "good" },
  idle: { label: "Idle", tone: "neutral" },
  offline: { label: "Offline", tone: "neutral" },
};

/** Most urgent first; mirrors the server's `AGENT_HEALTH_STATES`. */
export const HEALTH_ORDER: readonly AgentHealthState[] = [
  "exhausted",
  "stale",
  "blocked",
  "working",
  "idle",
  "offline",
];

/** Sort rank, most urgent first: same order as the server's `healthSeverityRank`. */
export function healthRank(health: AgentHealth): number {
  switch (health.state) {
    case "exhausted":
      return 0;
    case "stale":
      return health.holdsClaim ? 1 : 2;
    case "blocked":
      return 3;
    case "working":
      return 4;
    case "idle":
      return 5;
    case "offline":
      return 6;
  }
}

/** Urgent agents first; ties keep the server's order (it is stable). */
export function sortByHealth(entries: readonly RosterEntry[]): RosterEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => healthRank(a.entry.health) - healthRank(b.entry.health) || a.index - b.index)
    .map(({ entry }) => entry);
}

/** Why the verdict is what it is, when the state alone is not enough ("silent 3 h, limit 30 min"). */
export function healthDetail(health: AgentHealth): string | undefined {
  if (health.state !== "stale") return undefined;
  return health.silentMinutes === undefined
    ? "Never reported in"
    : `Silent ${formatMinutes(health.silentMinutes)}, limit ${formatMinutes(health.staleLimitMinutes)}`;
}
