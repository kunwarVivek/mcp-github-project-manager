export interface SparklineGeometry {
  /** SVG path `d`; empty when there is nothing to draw. */
  path: string;
  /** The last point, for the end marker. */
  last?: { x: number; y: number };
  min: number;
  max: number;
  count: number;
}

const round = (n: number) => Math.round(n * 100) / 100;

/**
 * Maps values onto a `width` x `height` box (y grows downward, so larger values sit higher).
 * Non-finite values are dropped; a flat series draws a centred line; one value draws a dot.
 */
export function sparklineGeometry(
  input: readonly number[],
  width: number,
  height: number,
  pad = 2
): SparklineGeometry {
  const values = input.filter(Number.isFinite);
  if (values.length === 0) return { path: "", min: 0, max: 0, count: 0 };
  const min = Math.min(...values);
  const max = Math.max(...values);
  const innerW = width - pad * 2;
  const innerH = height - pad * 2;
  const point = (value: number, index: number) => ({
    x: round(values.length === 1 ? width / 2 : pad + (index / (values.length - 1)) * innerW),
    y: round(max === min ? height / 2 : pad + (1 - (value - min) / (max - min)) * innerH),
  });
  const points = values.map(point);
  const path = points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x} ${p.y}`).join(" ");
  return { path, last: points[points.length - 1], min, max, count: values.length };
}
