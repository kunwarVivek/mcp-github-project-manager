import type { BadgeTone } from "./Badge";

/** A horizontal gauge, 0 to 100. `label` names what is measured for assistive tech. */
export function Meter({
  percent,
  label,
  tone = "neutral",
  caption,
}: {
  percent: number;
  label: string;
  tone?: BadgeTone;
  /** Visible text in the chart ("Done 52%"), so the bar never relies on colour or a sentence elsewhere. */
  caption?: string;
}) {
  const value = Math.min(100, Math.max(0, percent));
  const bar = (
    // biome-ignore lint/a11y/useSemanticElements: <meter> cannot be styled consistently across browsers
    <div
      className={`meter meter--${tone}`}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value)}
    >
      <div className="meter__fill" style={{ transform: `scaleX(${value / 100})` }} />
    </div>
  );
  if (caption === undefined) return bar;
  return (
    <div className="meter-row">
      <span className="meter-row__caption num">{caption}</span>
      {bar}
    </div>
  );
}
