import { useAttention, useBrief, useLiveRefreshToken } from "../app/data";
import {
  AttentionLedger,
  DecisionsPanel,
  ExecGatesPanel,
  ExecVerdictPanel,
  MilestonePanel,
  SpendPanel,
  StatusDraftPanel,
  TrendsPanel,
  VelocityPanel,
} from "../organisms";
import { RoleFrame } from "./RoleFrame";

/** Will the release land, what does it cost, and what only an executive can decide. */
export function ExecPage() {
  const token = useLiveRefreshToken();
  const summary = useBrief("exec_summary", token);
  const readiness = useBrief("release_readiness", token);
  const trends = useBrief("trends", token);
  const attention = useAttention("exec");
  return (
    <RoleFrame audience="exec">
      <div className="page__wide">
        <ExecVerdictPanel resource={summary} />
      </div>
      <div className="page__wide">
        <DecisionsPanel
          id="exec-decisions-title"
          attention={attention}
          briefDecisions={summary.data?.decisions}
        />
      </div>
      <SpendPanel resource={summary} />
      <ExecGatesPanel resource={readiness} milestoneNumber={summary.data?.milestone?.number} />
      <TrendsPanel id="exec-trends-title" resource={trends} />
      <VelocityPanel
        id="exec-velocity-title"
        description="Is delivery speeding up or slowing down: committed against completed, per sprint."
      />
      <div className="page__wide">
        <MilestonePanel />
      </div>
      <div className="page__wide">
        <StatusDraftPanel />
      </div>
      <div className="page__wide">
        <AttentionLedger
          audience="exec"
          resource={attention}
          omitDecided
          id="risks-title"
          title="Risks"
          description="Forecasts first, then what is already happening. Acknowledge what you have seen."
        />
      </div>
    </RoleFrame>
  );
}
