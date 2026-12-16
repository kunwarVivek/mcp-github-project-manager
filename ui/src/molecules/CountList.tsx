import { Meter } from "../atoms";
import type { CountRow } from "../lib/opsView";

/** Counts by name, largest first, each with a bar scaled to the largest; the number is always printed. */
export function CountList({
  rows,
  label,
  empty = "None in this window.",
}: {
  rows: readonly CountRow[];
  /** Names the list for assistive tech ("Writes by actor"). */
  label: string;
  empty?: string;
}) {
  if (rows.length === 0) return <p className="grouped__empty">{empty}</p>;
  return (
    <ul className="counts" aria-label={label}>
      {rows.map((row) => (
        <li className="counts__row" key={row.key}>
          <span className="counts__key">{row.key}</span>
          <span className="counts__bar">
            <Meter percent={row.share} label={`${row.key}: ${row.count}`} />
          </span>
          <span className="counts__n num">{row.count}</span>
        </li>
      ))}
    </ul>
  );
}
