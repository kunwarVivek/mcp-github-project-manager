import { useAttention, useBrief, useFleet, useLiveRefreshToken } from "../app/data";
import {
  AgentRosterPanel,
  AssignmentPlanPanel,
  AT_RISK_TYPES,
  AttentionLedger,
  CriticalPathPanel,
  DispatchPanel,
  ForecastPanel,
  ReclaimPanel,
} from "../organisms";
import { RoleFrame } from "./RoleFrame";

/** What to dispatch, reclaim and reassign right now. */
export function OrchestratorPage() {
  const token = useLiveRefreshToken();
  const fleet = useFleet("orchestrator");
  const attention = useAttention("orchestrator");
  const plan = useBrief("assignment_plan", token);
  const path = useBrief("critical_path", token);
  return (
    <RoleFrame audience="orchestrator">
      <div className="page__wide">
        <DispatchPanel fleet={fleet} attention={attention} plan={plan} />
      </div>
      <div className="page__wide">
        <ForecastPanel
          audience="orchestrator"
          resource={attention}
          id="claims-risk-title"
          title="Claims at risk"
          description="Claims whose holder is about to go quiet or run out of budget. Soonest first."
          types={AT_RISK_TYPES}
          emptyTitle="No claim is forecast to fail"
          emptyText="Every claim holder is reporting in and has budget to finish."
        />
      </div>
      <AssignmentPlanPanel resource={plan} />
      <ReclaimPanel fleet={fleet} />
      <div className="page__wide">
        <CriticalPathPanel resource={path} />
      </div>
      <div className="page__wide">
        <AgentRosterPanel fleet={fleet} />
      </div>
      <div className="page__wide">
        <AttentionLedger
          audience="orchestrator"
          resource={attention}
          id="orch-attention-title"
          title="Attention"
          description="Other forecasts first, then what is already happening."
          omit={AT_RISK_TYPES}
        />
      </div>
    </RoleFrame>
  );
}
