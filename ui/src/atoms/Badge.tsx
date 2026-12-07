import type { ReactNode } from "react";

export type BadgeTone =
  | "good"
  | "warn"
  | "bad"
  | "neutral"
  | "critical"
  | "high"
  | "medium"
  | "low";

/** A short status word. Meaning is carried by the text; colour only reinforces it. */
export function Badge({ tone = "neutral", children }: { tone?: BadgeTone; children: ReactNode }) {
  return <span className={`badge badge--${tone}`}>{children}</span>;
}
