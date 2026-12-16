import type { InsightDecision } from "../../../src/domain/insights";
import { type ToolCallModel, toolCallModel } from "./digest";
import { formatDate, formatRelative } from "./format";

export interface DecisionModel {
  question: string;
  deadline?: { label: string; overdue: boolean };
  /** "@maria (pm)" or "pm". */
  owner?: string;
  options: Array<{ label: string; consequence: string; call?: ToolCallModel }>;
}

/** A decision as a card shows it: the question, who decides by when, and what each option costs. */
export function decisionModel(decision: InsightDecision, now: Date): DecisionModel {
  const due = decision.decideBy === undefined ? undefined : Date.parse(decision.decideBy);
  return {
    question: decision.question,
    deadline:
      decision.decideBy === undefined || due === undefined || Number.isNaN(due)
        ? undefined
        : {
            label: `${formatDate(decision.decideBy)} (${formatRelative(decision.decideBy, now)})`,
            overdue: due < now.getTime(),
          },
    owner:
      decision.owner === undefined
        ? undefined
        : decision.owner.login === undefined
          ? decision.owner.role
          : `@${decision.owner.login} (${decision.owner.role})`,
    options: decision.options.map((option) => ({
      label: option.label,
      consequence: option.consequence,
      call: option.next === undefined ? undefined : toolCallModel(option.next),
    })),
  };
}
