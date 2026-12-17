import type { Insight } from "../../../src/domain/insights";
import { useInsight, useInsights } from "../app/data";
import { useWriteGate } from "../app/useInsightWrites";
import { useNow } from "../app/useNow";
import { Badge } from "../atoms";
import { formatEvidence, toolCallModel } from "../lib/digest";
import { formatDate, formatRelative, humanize } from "../lib/format";
import { activeAck, activeSnooze, roleLabel, subjectLink } from "../lib/related";
import { insightHref } from "../lib/routes";
import {
  DecisionCard,
  EvidenceList,
  KeyValueList,
  PanelHeader,
  RegionState,
  ToolCallBlock,
  VerdictBanner,
} from "../molecules";
import { InsightControls } from "../organisms";

function SubjectLinks({ insight }: { insight: Insight }) {
  const subjects = [insight.subject, ...insight.relatedSubjects];
  return (
    <ul className="detail__list">
      {subjects.map((s) => {
        const link = subjectLink(s);
        const label = s.title ? `${s.ref} ${s.title}` : s.ref;
        return (
          <li key={`${s.kind}:${s.ref}`}>
            {link === undefined ? (
              label
            ) : (
              <a
                href={link.href}
                {...(link.external ? { target: "_blank", rel: "noreferrer noopener" } : {})}
              >
                {label}
              </a>
            )}{" "}
            <span className="item-meta">{humanize(s.kind)}</span>
          </li>
        );
      })}
    </ul>
  );
}

function FoldedInsights({ insight, all }: { insight: Insight; all: readonly Insight[] }) {
  const ids = insight.foldedIds ?? [];
  if (ids.length === 0) return null;
  return (
    <section className="panel" aria-labelledby="ins-folded">
      <PanelHeader
        id="ins-folded"
        title="Folded into this one"
        description="Other insights with the same root cause; nothing is dropped."
      />
      <ul className="detail__list">
        {ids.map((id) => {
          const found = all.find((i) => i.id === id);
          return (
            <li key={id}>
              <a href={insightHref(id)}>{found?.headline ?? id}</a>
              {found !== undefined ? (
                <>
                  {" "}
                  <Badge tone={found.severity}>{humanize(found.severity)}</Badge>
                </>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Detail({ insight, reload }: { insight: Insight; reload: () => void }) {
  const now = useNow();
  const all = useInsights();
  const disabledReason = useWriteGate();
  const role = insight.roles[0] ?? "pm";
  const ack = activeAck(insight, role, now);
  const snooze = activeSnooze(insight, role, now);
  const status = snooze
    ? `Snoozed until ${formatDate(snooze.until)} by ${snooze.by}.`
    : ack
      ? `Acknowledged by ${ack.by}.`
      : undefined;
  const forecast = insight.forecast;
  return (
    <div className="page__grid">
      <div className="page__wide">
        <section className="panel" aria-labelledby="ins-verdict">
          <PanelHeader
            id="ins-verdict"
            title={humanize(insight.type)}
            description={`${humanize(insight.family)} insight for ${insight.roles.map(roleLabel).join(", ")}`}
          />
          <VerdictBanner
            label={humanize(insight.severity)}
            tone={
              insight.severity === "critical" || insight.severity === "high"
                ? "bad"
                : insight.severity === "medium"
                  ? "warn"
                  : "neutral"
            }
            reason={insight.headline}
          >
            <KeyValueList
              items={[
                { label: "First seen", value: formatRelative(insight.firstSeenAt, now) },
                {
                  label: "Forecast",
                  value:
                    forecast === undefined
                      ? undefined
                      : `${humanize(forecast.confidence)} confidence${forecast.breachAt === undefined ? "" : `, breach expected ${formatDate(forecast.breachAt)}`}`,
                },
                { label: "Status", value: status },
              ]}
            />
          </VerdictBanner>
        </section>
      </div>
      {insight.decision !== undefined ? (
        <div className="page__wide">
          <DecisionCard decision={insight.decision} now={now} />
        </div>
      ) : null}
      <section className="panel" aria-labelledby="ins-why">
        <PanelHeader
          id="ins-why"
          title="Why this is raised"
          description="What was measured, against which limit."
        />
        <div className="detail__stack">
          <EvidenceList items={insight.evidence.map(formatEvidence)} />
          <div>
            <h3 className="sub-title">What it is about</h3>
            <SubjectLinks insight={insight} />
          </div>
          {insight.group !== undefined ? (
            <p className="detail__sub">
              Stands for {insight.group.count} similar insights, strongest first:{" "}
              {insight.group.refs.join(", ")}.
            </p>
          ) : null}
        </div>
      </section>
      <section className="panel" aria-labelledby="ins-act">
        <PanelHeader
          id="ins-act"
          title="Acknowledge or snooze"
          description="Hides this for the chosen role only; it resurfaces if it worsens."
        />
        <InsightControls insight={insight} disabledReason={disabledReason} onChanged={reload} />
      </section>
      <div className="page__wide">
        <section className="panel" aria-labelledby="ins-next">
          <PanelHeader
            id="ins-next"
            title="Next calls"
            description="Copy a call into your agent; the dashboard never sends it."
          />
          <div className="detail__stack">
            {insight.next.map((next) => (
              <ToolCallBlock
                key={`${next.tool}:${JSON.stringify(next.args)}`}
                call={toolCallModel(next)}
              />
            ))}
          </div>
        </section>
      </div>
      <div className="page__wide">
        <RegionState resource={all} label="related insights">
          {(doc) => <FoldedInsights insight={insight} all={doc.items} />}
        </RegionState>
      </div>
    </div>
  );
}

/** What is wrong, why, what decision it asks for, and what to send to fix it. */
export function InsightDetailPage({ id }: { id: string }) {
  const resource = useInsight(id);
  return (
    <RegionState resource={resource} label="insight" skeletonLines={6}>
      {(doc) => <Detail insight={doc.insight} reload={resource.reload} />}
    </RegionState>
  );
}
