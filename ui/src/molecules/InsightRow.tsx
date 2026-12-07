import { Badge, type BadgeTone } from "../atoms";
import type { InsightCardModel } from "../lib/digest";
import { EvidenceList } from "./EvidenceList";
import { ToolCallBlock } from "./ToolCallBlock";

const SEVERITY_LABEL: Record<InsightCardModel["severity"], string> = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
};

/** One ranked insight: outcome first, then the measurements behind it and what to do next. */
export function InsightRow({ card, rank }: { card: InsightCardModel; rank: number }) {
  const tone: BadgeTone = card.severity;
  return (
    <li className={`insight insight--${card.severity}`}>
      <div className="insight__rank num" aria-hidden="true">
        {rank}
      </div>
      <div className="insight__body">
        <div className="insight__head">
          <h3 className="insight__headline">{card.headline}</h3>
          <Badge tone={tone}>{SEVERITY_LABEL[card.severity]}</Badge>
        </div>
        <p className="insight__meta">
          {card.subject.url ? (
            <a href={card.subject.url} target="_blank" rel="noreferrer noopener">
              {card.subject.label}
            </a>
          ) : (
            card.subject.label
          )}
          <span>{card.family}</span>
          <span>First seen {card.firstSeen}</span>
          <span className="num">Score {card.score}</span>
          {card.relatedCount > 0 ? <span>{card.relatedCount} related</span> : null}
        </p>
        {card.status ? <p className="insight__status">{card.status}</p> : null}
        <EvidenceList items={card.evidence} />
        {card.forecast ? <p className="insight__forecast">{card.forecast}</p> : null}
        <details className="insight__next">
          <summary>
            Next actions <span className="num">({card.actions.length})</span>
          </summary>
          {card.actions.map((call) => (
            <ToolCallBlock key={call.text} call={call} />
          ))}
        </details>
      </div>
    </li>
  );
}
