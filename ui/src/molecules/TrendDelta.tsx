import { Badge } from "../atoms";
import { describeDelta, type GoodWhen } from "../lib/trend";

const ARROW = { up: "\u2191", down: "\u2193", flat: "\u2192" } as const;

/**
 * A signed change with its meaning: the arrow shows direction, the colour and the word ("better",
 * "worse") show whether that direction is good for this metric. `format` renders the magnitude.
 */
export function TrendDelta({
  label,
  delta,
  goodWhen,
  format,
  suffix,
}: {
  /** What moved: "Throughput". Read out in full to assistive tech. */
  label: string;
  delta: number | undefined;
  goodWhen: GoodWhen;
  format?: (magnitude: number) => string;
  /** Short context after the number, e.g. "vs last week". */
  suffix?: string;
}) {
  if (delta === undefined) {
    return (
      <span className="trend trend--unknown">
        <span aria-hidden="true">{"\u2013"}</span>
        <span className="sr-only">{label}: no comparison yet</span>
      </span>
    );
  }
  const view = describeDelta(label, delta, goodWhen, format);
  return (
    <span className={`trend trend--${view.tone}`}>
      <Badge tone={view.tone}>
        <span aria-hidden="true">{ARROW[view.direction]}</span>{" "}
        <span className="num">{view.text}</span>
      </Badge>
      {suffix !== undefined ? <span className="trend__suffix">{suffix}</span> : null}
      <span className="sr-only">{view.sentence}</span>
    </span>
  );
}
