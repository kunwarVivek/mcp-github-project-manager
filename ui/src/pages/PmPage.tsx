import { useAttention, useBrief, useLiveRefreshToken } from "../app/data";
import {
  AttentionLedger,
  BacklogHealthPanel,
  DecisionsPanel,
  PlanPreviewPanel,
  PrdFunnelPanel,
  ReleasePanel,
  SprintPanel,
  StandupPanel,
  StatusDraftPanel,
  VelocityPanel,
} from "../organisms";
import { RoleFrame } from "./RoleFrame";

/** What changed, what is stuck and what the product manager must decide today. */
export function PmPage() {
  const standup = useBrief("standup", useLiveRefreshToken());
  const attention = useAttention("pm");
  return (
    <RoleFrame audience="pm">
      <div className="page__wide">
        <DecisionsPanel
          id="pm-decisions-title"
          attention={attention}
          briefDecisions={standup.data?.decisionsNeeded}
        />
      </div>
      <div className="page__wide">
        <StandupPanel resource={standup} />
      </div>
      <div className="page__wide">
        <SprintPanel audience="pm" />
      </div>
      <div className="page__wide">
        <VelocityPanel id="pm-velocity-title" />
      </div>
      <div className="page__wide">
        <PlanPreviewPanel />
      </div>
      <div className="page__wide">
        <ReleasePanel />
      </div>
      <BacklogHealthPanel />
      <PrdFunnelPanel />
      <div className="page__wide">
        <StatusDraftPanel />
      </div>
      <div className="page__wide">
        <AttentionLedger
          audience="pm"
          resource={attention}
          id="digest-title"
          title="Attention digest"
          description="Forecasts first, then what is already happening, each with the call that addresses it."
        />
      </div>
    </RoleFrame>
  );
}
