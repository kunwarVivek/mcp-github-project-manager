import type { BadgeTone } from "./Badge";

/** A horizontal gauge, 0 to 100. `label` names what is measured for assistive tech. */
export function Meter({
  percent,
  label,
  tone = "neutral",
}: {
  percent: number;
  label: string;
  tone?: BadgeTone;
}) {
  const value = Math.min(100, Math.max(0, percent));
  return (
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
}
