import type { HealthVerdict } from "../../../src/domain/briefs";
import { Badge } from "../atoms";
import { verdictBadge } from "../lib/briefs";

export function VerdictBadge({ verdict }: { verdict: HealthVerdict }) {
  const { label, tone } = verdictBadge(verdict);
  return <Badge tone={tone}>{label}</Badge>;
}
