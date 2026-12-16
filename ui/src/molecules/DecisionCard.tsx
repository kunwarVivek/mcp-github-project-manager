import { useId } from "react";
import type { InsightDecision } from "../../../src/domain/insights";
import { Badge } from "../atoms";
import { decisionModel } from "../lib/decision";
import { ToolCallBlock } from "./ToolCallBlock";

/**
 * A choice a person must make, decision first: the question, who owns it and by when, then each
 * option with what it costs and the call that carries it out (copy it; the page never sends it).
 */
export function DecisionCard({
  decision,
  now = new Date(),
}: {
  decision: InsightDecision;
  now?: Date;
}) {
  const titleId = useId();
  const model = decisionModel(decision, now);
  return (
    <section className="decision" aria-labelledby={titleId}>
      <p className="decision__kicker">Decision needed</p>
      <h3 className="decision__question" id={titleId}>
        {model.question}
      </h3>
      {model.owner !== undefined || model.deadline !== undefined ? (
        <p className="decision__meta">
          {model.owner !== undefined ? <span>Owner: {model.owner}</span> : null}
          {model.deadline !== undefined ? (
            <span>
              Decide by {model.deadline.label}
              {model.deadline.overdue ? <Badge tone="bad">Overdue</Badge> : null}
            </span>
          ) : null}
        </p>
      ) : null}
      <ol className="decision__options">
        {model.options.map((option) => (
          <li className="decision__option" key={option.label}>
            <p className="decision__label">{option.label}</p>
            <p className="decision__consequence">{option.consequence}</p>
            {option.call !== undefined ? <ToolCallBlock call={option.call} /> : null}
          </li>
        ))}
      </ol>
    </section>
  );
}
