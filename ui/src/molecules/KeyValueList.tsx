import type { ReactNode } from "react";

export interface KeyValue {
  label: string;
  value: ReactNode;
  /** Quiet explanation under the value. */
  hint?: ReactNode;
}

/** Facts as a definition list. Rows with no value are left out rather than printed as "undefined". */
export function KeyValueList({ items }: { items: readonly KeyValue[] }) {
  const rows = items.filter(
    (item) => item.value !== undefined && item.value !== null && item.value !== ""
  );
  if (rows.length === 0) return null;
  return (
    <dl className="kv">
      {rows.map((row) => (
        <div className="kv__row" key={row.label}>
          <dt className="kv__label">{row.label}</dt>
          <dd className="kv__value">
            {row.value}
            {row.hint !== undefined ? <span className="kv__hint">{row.hint}</span> : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}
