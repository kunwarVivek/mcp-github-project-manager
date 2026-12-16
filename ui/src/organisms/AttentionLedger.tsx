import { useMemo } from "react";
import { useWriteGate } from "../app/useInsightWrites";
import { useNow } from "../app/useNow";
import type { Resource } from "../app/useResource";
import { summarizeDigest, toInsightCards } from "../lib/digest";
import { undecidedInsights } from "../lib/exec";
import type { AttentionModel } from "../lib/models";
import { splitPreventive } from "../lib/preventive";
import type { UiRole } from "../lib/roles";
import { Caveats, InsightRow, Notice, PanelHeader, RegionState } from "../molecules";
import { InsightControls } from "./InsightGroups";

/** The digest without the insight types a sibling panel on the page already shows. */
function without(
  model: AttentionModel,
  omit: readonly string[],
  omitDecided = false
): AttentionModel {
  if (omit.length === 0 && !omitDecided) return model;
  const kept = model.items.filter((i) => !omit.includes(i.type));
  const items = omitDecided ? undecidedInsights(kept) : kept;
  const removed = model.items.length - items.length;
  return {
    ...model,
    items,
    total: model.total === undefined ? undefined : Math.max(items.length, model.total - removed),
  };
}

function Ledger({
  model: full,
  audience,
  omit,
  omitDecided,
  onChanged,
}: {
  model: AttentionModel;
  audience: UiRole;
  omit: readonly string[];
  omitDecided: boolean;
  onChanged: () => void;
}) {
  const model = useMemo(() => without(full, omit, omitDecided), [full, omit, omitDecided]);
  const now = useNow();
  const disabledReason = useWriteGate();
  const { preventive, reactive } = useMemo(() => splitPreventive(model.items), [model.items]);
  const byId = useMemo(() => new Map(model.items.map((i) => [i.id, i])), [model.items]);
  const cards = useMemo(
    () => ({
      preventive: toInsightCards(preventive, now),
      reactive: toInsightCards(reactive, now),
    }),
    [preventive, reactive, now]
  );
  const summary = summarizeDigest(model);
  const counts = (["critical", "high", "medium", "low"] as const)
    .filter((severity) => summary.bySeverity[severity] > 0)
    .map((severity) => `${summary.bySeverity[severity]} ${severity}`)
    .join(", ");

  const renderList = (list: typeof cards.preventive, offset: number) => (
    <ol className="ledger">
      {list.map((card, index) => {
        const insight = byId.get(card.id);
        return (
          <InsightRow
            key={card.id}
            card={card}
            hideFamily={audience === "exec"}
            rank={offset + index + 1}
            controls={
              insight === undefined ? undefined : (
                <InsightControls
                  insight={insight}
                  actingAs={audience}
                  disabledReason={disabledReason}
                  onChanged={onChanged}
                />
              )
            }
          />
        );
      })}
    </ol>
  );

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
      {preventive.length > 0 ? (
        <section aria-labelledby={`ledger-ahead-${audience}`}>
          <h3 className="ledger__group" id={`ledger-ahead-${audience}`}>
            Ahead of trouble <span className="grouped__count num">{preventive.length}</span>
          </h3>
          <p className="ledger__note">
            Forecasts: acting now prevents the problem, soonest breach first.
          </p>
          {renderList(cards.preventive, 0)}
        </section>
      ) : null}
      {reactive.length > 0 ? (
        <section aria-labelledby={`ledger-now-${audience}`}>
          {preventive.length > 0 ? (
            <h3 className="ledger__group" id={`ledger-now-${audience}`}>
              Already happening <span className="grouped__count num">{reactive.length}</span>
            </h3>
          ) : null}
          {renderList(cards.reactive, preventive.length)}
        </section>
      ) : null}
      {summary.suppressedLine ? (
        <p className="ledger__suppressed">{summary.suppressedLine}</p>
      ) : null}
    </>
  );
}

/** The ranked digest for one role: forecasts first, then what already happened, each with ack/snooze. */
export function AttentionLedger({
  audience,
  resource,
  id,
  title,
  description,
  omit = [],
  omitDecided = false,
}: {
  /** The role whose digest this is; acknowledgements are recorded as this role. */
  audience: UiRole;
  resource: Resource<AttentionModel>;
  id: string;
  title: string;
  description: string;
  /** Insight types another panel on the page already shows, so nothing appears twice. */
  omit?: readonly string[];
  /** Leave out insights that carry a decision: a decision panel on the page already shows them. */
  omitDecided?: boolean;
}) {
  return (
    <section aria-labelledby={id} className="panel">
      <PanelHeader id={id} title={title} description={description} />
      <RegionState
        resource={resource}
        label={title}
        skeletonLines={5}
        empty={(model) =>
          without(model, omit, omitDecided).items.length === 0 ? (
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
        {(model) => (
          <Ledger
            model={model}
            audience={audience}
            omit={omit}
            omitDecided={omitDecided}
            onChanged={resource.reload}
          />
        )}
      </RegionState>
    </section>
  );
}
