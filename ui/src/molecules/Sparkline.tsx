import { sparklineGeometry } from "../lib/sparkline";

/**
 * A tiny trend line. It is an image to assistive tech, so `label` must say what it shows;
 * the first and last values are appended so the shape is not the only carrier of the number.
 */
export function Sparkline({
  values,
  label,
  width = 96,
  height = 28,
  format = (n) => String(Math.round(n * 10) / 10),
}: {
  values: readonly number[];
  label: string;
  width?: number;
  height?: number;
  format?: (value: number) => string;
}) {
  const g = sparklineGeometry(values, width, height);
  const finite = values.filter(Number.isFinite);
  const first = finite[0];
  const last = finite[finite.length - 1];
  const summary =
    first === undefined || last === undefined
      ? `${label}: no data`
      : finite.length === 1
        ? `${label}: ${format(last)}`
        : `${label}: from ${format(first)} to ${format(last)} over ${finite.length} points`;
  return (
    <svg
      className="sparkline"
      role="img"
      aria-label={summary}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
    >
      <title>{summary}</title>
      {g.path !== "" && g.count > 1 ? <path className="sparkline__line" d={g.path} /> : null}
      {g.last !== undefined ? (
        <circle className="sparkline__end" cx={g.last.x} cy={g.last.y} r={2.5} />
      ) : null}
    </svg>
  );
}
