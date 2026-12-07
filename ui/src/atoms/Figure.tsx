import type { ReactNode } from "react";

/** One number and what it counts, in tabular numerals. Markup is term then value; CSS shows the value first. */
export function Figure({ value, label, note }: { value: ReactNode; label: string; note?: string }) {
  return (
    <div className="figure">
      <dt className="figure__label">{label}</dt>
      <dd className="figure__value num">{value}</dd>
      {note ? <dd className="figure__note">{note}</dd> : null}
    </div>
  );
}
