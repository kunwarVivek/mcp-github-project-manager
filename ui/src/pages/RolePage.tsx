import type { ReactNode } from "react";
import { useFleet } from "../app/data";
import { ROLE_VIEWS, type UiRole } from "../lib/roles";
import {
  AgentAttentionPanel,
  AgentRosterPanel,
  AttentionLedger,
  BudgetPanel,
  FleetSummary,
  MilestonePanel,
  ReleasePanel,
  ReviewQueuePanel,
  SprintPanel,
  StatusDraftPanel,
} from "../organisms";

function PageFrame({ role, children }: { role: UiRole; children: ReactNode }) {
  return (
    <div className="page">
      <header className="page__head">
        <h1 className="page__title">{ROLE_VIEWS[role].label}</h1>
        <p className="page__summary">{ROLE_VIEWS[role].summary}</p>
      </header>
      {children}
    </div>
  );
}

function ExecPage({ role }: { role: UiRole }) {
  return (
    <PageFrame role={role}>
      <div className="page__grid">
        <ReleasePanel />
        <MilestonePanel />
        <div className="page__wide">
          <AttentionLedger
            role={role}
            id="risks-title"
            title="Risks and decisions"
            description="The few things that need a decision, strongest first."
          />
        </div>
      </div>
    </PageFrame>
  );
}

function PmPage({ role }: { role: UiRole }) {
  return (
    <PageFrame role={role}>
      <div className="page__grid">
        <div className="page__wide">
          <AttentionLedger
            role={role}
            id="digest-title"
            title="Attention digest"
            description="What needs attention, ranked. Each item shows its evidence and the call that would address it."
          />
        </div>
        <SprintPanel role={role} />
        <StatusDraftPanel />
      </div>
    </PageFrame>
  );
}

function FleetPage({ role }: { role: UiRole }) {
  const fleet = useFleet(role);
  return (
    <PageFrame role={role}>
      <div className="page__grid">
        <div className="page__wide">
          <FleetSummary resource={fleet} />
        </div>
        <AgentAttentionPanel resource={fleet} />
        <BudgetPanel resource={fleet} />
        <div className="page__wide">
          <AgentRosterPanel fleet={fleet} />
        </div>
        <div className="page__wide">
          <AttentionLedger
            role={role}
            id="fleet-attention-title"
            title="Attention"
            description="Insights about agents, flow and the platform."
          />
        </div>
      </div>
    </PageFrame>
  );
}

function ReviewerPage({ role }: { role: UiRole }) {
  const fleet = useFleet(role);
  return (
    <PageFrame role={role}>
      <div className="page__grid">
        <div className="page__wide">
          <ReviewQueuePanel resource={fleet} />
        </div>
        <div className="page__wide">
          <AttentionLedger
            role={role}
            id="review-attention-title"
            title="Needs your review"
            description="Aging reviews, failing checks and work products that did not validate."
          />
        </div>
      </div>
    </PageFrame>
  );
}

/** One page per view kind; the role picks the kind (`ROLE_VIEWS`). */
export function RolePage({ role }: { role: UiRole }) {
  switch (ROLE_VIEWS[role].kind) {
    case "exec":
      return <ExecPage role={role} />;
    case "pm":
      return <PmPage role={role} />;
    case "fleet":
      return <FleetPage role={role} />;
    case "review":
      return <ReviewerPage role={role} />;
  }
}
