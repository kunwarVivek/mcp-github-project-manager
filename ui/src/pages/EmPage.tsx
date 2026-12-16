import { useAttention, useBrief, useFleet, useLiveRefreshToken } from "../app/data";
import { PREVENTIVE_TYPES } from "../lib/preventive";
import {
  AgentRosterPanel,
  AttentionLedger,
  BottlenecksPanel,
  BudgetPanel,
  CapacityPanel,
  CycleTimePanel,
  EtaPanel,
  ForecastPanel,
  PolicyActualPanel,
  ScorecardsPanel,
  TeamHealthPanel,
  TrendsPanel,
  VelocityPanel,
} from "../organisms";
import { RoleFrame } from "./RoleFrame";

/** Is the team healthy, where is capacity short and where does work wait. */
export function EmPage() {
  const token = useLiveRefreshToken();
  const fleet = useFleet("em");
  const attention = useAttention("em");
  const capacity = useBrief("capacity", token);
  const scorecards = useBrief("agent_scorecards", token);
  const bottlenecks = useBrief("bottlenecks", token);
  const trends = useBrief("trends", token);
  const etas = useBrief("inflight_etas", token);
  const policyActual = useBrief("policy_vs_actual", token);
  return (
    <RoleFrame audience="em">
      <div className="page__wide">
        <TeamHealthPanel
          fleet={fleet}
          capacity={capacity}
          bottlenecks={bottlenecks}
          attention={attention}
        />
      </div>
      <div className="page__wide">
        <ForecastPanel
          audience="em"
          resource={attention}
          id="em-forecast-title"
          title="Ahead of trouble"
          description="Single points of failure and agents about to go quiet, with the call that prevents each."
        />
      </div>
      <div className="page__wide">
        <EtaPanel resource={etas} />
      </div>
      <div className="page__wide">
        <PolicyActualPanel resource={policyActual} />
      </div>
      <CapacityPanel resource={capacity} />
      <BottlenecksPanel resource={bottlenecks} />
      <div className="page__wide">
        <ScorecardsPanel resource={scorecards} />
      </div>
      <CycleTimePanel id="em-cycle-title" title="Team cycle time" />
      <VelocityPanel id="em-velocity-title" />
      <TrendsPanel id="em-trends-title" resource={trends} />
      <BudgetPanel resource={fleet} />
      <div className="page__wide">
        <AgentRosterPanel fleet={fleet} />
      </div>
      <div className="page__wide">
        <AttentionLedger
          audience="em"
          resource={attention}
          id="fleet-attention-title"
          title="Already happening"
          description="Problems that have landed: agents, flow and the platform."
          omit={PREVENTIVE_TYPES}
        />
      </div>
    </RoleFrame>
  );
}
