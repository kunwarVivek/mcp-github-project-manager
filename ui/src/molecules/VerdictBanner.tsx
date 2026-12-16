import type { ReactNode } from "react";
import { Badge } from "../atoms";
import type { Tone } from "../lib/briefs";

/**
 * The answer first: one verdict word (never colour alone), the sentence that says why, and the
 * few facts that frame it. Every detail page opens with one.
 */
export function VerdictBanner({
  label,
  tone,
  reason,
  children,
  titleId,
}: {
  label: string;
  tone: Tone;
  reason: ReactNode;
  /** Facts or links that frame the verdict. */
  children?: ReactNode;
  titleId?: string;
}) {
  return (
    <div className={`verdict verdict--${tone}`}>
      <p className="verdict__row">
        <Badge tone={tone}>{label}</Badge>
        <span className="verdict__reason" id={titleId}>
          {reason}
        </span>
      </p>
      {children !== undefined ? <div className="verdict__facts">{children}</div> : null}
    </div>
  );
}
