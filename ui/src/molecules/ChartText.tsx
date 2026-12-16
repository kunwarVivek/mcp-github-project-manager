import type { ChartTable } from "../lib/charts";

/**
 * The words behind a chart: a sentence a screen reader gets in place of the picture, an honest
 * note when the chart cannot say much yet, and the same numbers as a table.
 */
export function ChartText({
  summary,
  note,
  table,
  caption,
}: {
  summary: string;
  note?: string;
  table: ChartTable;
  caption: string;
}) {
  return (
    <>
      <p className="chart__summary">{summary}</p>
      {note !== undefined ? <p className="chart__note">{note}</p> : null}
      {table.rows.length > 0 ? (
        <details className="table__details chart__table">
          <summary>Show the numbers</summary>
          <div className="table-wrap">
            <table className="table">
              <caption className="sr-only">{caption}</caption>
              <thead>
                <tr>
                  {table.columns.map((c) => (
                    <th key={c} scope="col">
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((row) => (
                  <tr key={row.join("|")}>
                    {row.map((cell, i) => (
                      <td key={`${table.columns[i] ?? i}:${cell}`}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
    </>
  );
}
