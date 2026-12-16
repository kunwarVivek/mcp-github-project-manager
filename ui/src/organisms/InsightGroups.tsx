import { useState } from "react";
import type { Insight, InsightRole } from "../../../src/domain/insights";
import { useInsightWrites, useWriteGate } from "../app/useInsightWrites";
import { useNow } from "../app/useNow";
import { Badge } from "../atoms";
import { formatEvidence, toolCallModel } from "../lib/digest";
import { formatDate, formatRelative, humanize } from "../lib/format";
import { activeAck, activeSnooze, groupByHorizon, roleLabel } from "../lib/related";
import { insightHref } from "../lib/routes";
import { AckSnoozeControl, EvidenceList, GroupedList, ToolCallBlock } from "../molecules";

/** Acknowledge or snooze one insight as one of the roles it is addressed to. */
export function InsightControls({
  insight,
  disabledReason,
  onChanged,
  actingAs,
}: {
  insight: Insight;
  disabledReason: string | undefined;
  onChanged: () => void;
  /** The role the viewer is acting as (the page's role). Without it the viewer picks among the insight's roles. */
  actingAs?: InsightRole;
}) {
  const now = useNow();
  const [chosen, setRole] = useState(insight.roles[0] ?? "pm");
  const role = actingAs ?? chosen;
  const writes = useInsightWrites(onChanged);
  return (
    <div className="insight-controls">
      {actingAs === undefined && insight.roles.length > 1 ? (
        <p className="insight-controls__role">
          <label htmlFor={`role-${insight.id}`}>Acting as</label>
          <select
            id={`role-${insight.id}`}
            className="ack__select"
            value={role}
            onChange={(e) => setRole(e.target.value as typeof role)}
          >
            {insight.roles.map((r) => (
              <option key={r} value={r}>
                {roleLabel(r)}
              </option>
            ))}
          </select>
        </p>
      ) : null}
      <AckSnoozeControl
        ack={activeAck(insight, role, now)}
        snooze={activeSnooze(insight, role, now)}
        disabledReason={disabledReason}
        busy={writes.busy}
        error={writes.error}
        now={now}
        onAck={(hours) => writes.ack(insight.id, role, hours)}
        onSnooze={(until) => writes.snooze(insight.id, role, until)}
        onUnsnooze={() => writes.unsnooze(insight.id, role)}
      />
    </div>
  );
}

function InsightItem({
  insight,
  disabledReason,
  onChanged,
}: {
  insight: Insight;
  disabledReason: string | undefined;
  onChanged: () => void;
}) {
  const now = useNow();
  const [first, ...rest] = insight.next;
  const state = activeSnooze(insight, insight.roles[0] ?? "pm", now)
    ? `Snoozed until ${formatDate(insight.snooze?.until ?? "")}`
    : activeAck(insight, insight.roles[0] ?? "pm", now)
      ? "Acknowledged"
      : undefined;
  return (
    <article className="rel">
      <p className="rel__head">
        <Badge tone={insight.severity}>{humanize(insight.severity)}</Badge>
        <a className="rel__headline" href={insightHref(insight.id)}>
          {insight.headline}
        </a>
      </p>
      <p className="rel__meta">
        <span>
          {insight.subject.title
            ? `${insight.subject.ref} ${insight.subject.title}`
            : insight.subject.ref}
        </span>
        <span>First seen {formatRelative(insight.firstSeenAt, now)}</span>
        {insight.forecast?.breachAt !== undefined ? (
          <span>Breach expected {formatDate(insight.forecast.breachAt)}</span>
        ) : null}
        {state !== undefined ? <span>{state}</span> : null}
      </p>
      <EvidenceList items={insight.evidence.map(formatEvidence)} />
      {first !== undefined ? <ToolCallBlock call={toolCallModel(first)} /> : null}
      <details className="table__details">
        <summary>
          {rest.length > 0
            ? `${rest.length} more ${rest.length === 1 ? "call" : "calls"} and acknowledge or snooze`
            : "Acknowledge or snooze"}
        </summary>
        {rest.map((next) => (
          <ToolCallBlock
            key={`${next.tool}:${JSON.stringify(next.args)}`}
            call={toolCallModel(next)}
          />
        ))}
        <InsightControls insight={insight} disabledReason={disabledReason} onChanged={onChanged} />
      </details>
    </article>
  );
}

/**
 * Insights about one record, forecasts before what is already wrong, each with its next call and
 * ack/snooze. `onChanged` reloads the list after a write.
 */
export function InsightGroups({
  insights,
  onChanged,
  empty = "Nothing is raised about this.",
}: {
  insights: readonly Insight[];
  onChanged: () => void;
  empty?: string;
}) {
  const disabledReason = useWriteGate();
  return (
    <GroupedList
      groups={groupByHorizon(insights)}
      itemKey={(i) => i.id}
      limit={4}
      empty={empty}
      renderItem={(insight) => (
        <InsightItem insight={insight} disabledReason={disabledReason} onChanged={onChanged} />
      )}
    />
  );
}
