import type { Tone } from "./briefs";

/** Which way a metric should move for the news to be good: throughput up, slip days down. */
export type GoodWhen = "up" | "down";

export interface DeltaView {
  direction: "up" | "down" | "flat";
  tone: Tone;
  /** "+3", "−1.5", "0": the sign is always spelled, so colour is never the only cue. */
  text: string;
  /** Plain words for assistive tech: "Throughput rose by 3, better". */
  sentence: string;
}

const MINUS = "\u2212";
const NUMBER = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });

/**
 * A signed change with direction semantics. `up` is not always good: more open items or a
 * longer cycle time is bad news, so the caller says which direction is good.
 */
export function describeDelta(
  label: string,
  delta: number,
  goodWhen: GoodWhen,
  format: (magnitude: number) => string = (n) => NUMBER.format(n)
): DeltaView {
  const magnitude = Math.abs(delta);
  // A change that rounds to nothing in the display is no change.
  const flat = !Number.isFinite(delta) || format(magnitude) === format(0);
  if (flat) {
    return { direction: "flat", tone: "neutral", text: "0", sentence: `${label} unchanged` };
  }
  const direction = delta > 0 ? "up" : "down";
  const good = direction === goodWhen;
  return {
    direction,
    tone: good ? "good" : "bad",
    text: `${delta > 0 ? "+" : MINUS}${format(magnitude)}`,
    sentence: `${label} ${direction === "up" ? "rose" : "fell"} by ${format(magnitude)}, ${good ? "better" : "worse"}`,
  };
}
