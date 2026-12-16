import { useMemo } from "react";
import { useAttention } from "../app/data";
import { useNow } from "../app/useNow";
import { summarizeDigest, toInsightCards } from "../lib/digest";
import type { AttentionModel } from "../lib/models";
import type { UiRole } from "../lib/roles";
import { Caveats, InsightRow, Notice, PanelHeader, RegionState } from "../molecules";

function Ledger({ model }: { model: AttentionModel }) {
  const now = useNow();
  const cards = useMemo(() => toInsightCards(model.items, now), [model.items, now]);
  const summary = summarizeDigest(model);
  const counts = (["critical", "high", "medium", "low"] as const)
    .filter((severity) => summary.bySeverity[severity] > 0)
    .map((severity) => `${summary.bySeverity[severity]} ${severity}`)
    .join(", ");
  return (
    <>
      <p className="ledger__summary">
        {summary.paged ? (
          <>
            Showing the top <span className="num">{summary.shown}</span> of{" "}
            {summary.atLeast ? "at least " : ""}
            <span className="num">{summary.total}</span> items that need attention
            {counts ? `; of those shown: ${counts}` : ""}.
          </>
        ) : (
          <>
            <span className="num">{summary.total}</span>{" "}
            {summary.total === 1 ? "item needs" : "items need"} attention
            {counts ? `: ${counts}` : ""}.
          </>
        )}
      </p>
      {model.incomplete ? (
        <Notice tone="caution">This read is a lower bound: {model.incomplete}</Notice>
      ) : null}
      <Caveats items={model.warnings} />
      <ol className="ledger">
        {cards.map((card, index) => (
          <InsightRow key={card.id} card={card} rank={index + 1} />
        ))}
      </ol>
      {summary.suppressedLine ? (
        <p className="ledger__suppressed">{summary.suppressedLine}</p>
      ) : null}
    </>
  );
}

export function AttentionLedger({
  role,
  id,
  title,
  description,
}: {
  role: UiRole;
  id: string;
  title: string;
  description: string;
}) {
  const resource = useAttention(role);
  return (
    <section aria-labelledby={id} className="panel">
      <PanelHeader id={id} title={title} description={description} />
      <RegionState
        resource={resource}
        label={title}
        skeletonLines={5}
        empty={(model) =>
          model.items.length === 0 ? (
            <>
              <p className="region__title">Nothing needs attention</p>
              <p className="region__text">
                No risk is raised for this role right now. This page updates by itself when that
                changes.
              </p>
            </>
          ) : undefined
        }
      >
        {(model) => <Ledger model={model} />}
      </RegionState>
    </section>
  );
}
