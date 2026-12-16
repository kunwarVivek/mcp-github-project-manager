import type { AgentHealthState } from "../../../src/domain/agent-health";
import { Badge } from "../atoms";
import { HEALTH_ORDER, HEALTH_VIEW } from "../lib/health";

/** The fleet by verdict, most urgent first; zero states are left out. Text carries the meaning. */
export function HealthCounts({ counts }: { counts: Record<AgentHealthState, number> }) {
  const present = HEALTH_ORDER.filter((state) => counts[state] > 0);
  if (present.length === 0) return null;
  return (
    <ul className="healthbar" aria-label="Agents by state">
      {present.map((state) => (
        <li key={state}>
          <Badge tone={HEALTH_VIEW[state].tone}>
            <span className="num">{counts[state]}</span> {HEALTH_VIEW[state].label.toLowerCase()}
          </Badge>
        </li>
      ))}
    </ul>
  );
}
