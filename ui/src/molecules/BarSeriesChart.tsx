import type { VelocityChart } from "../../../src/domain/briefs/charts";
import { velocityGeometry, velocityNote, velocitySummary, velocityTable } from "../lib/charts";
import { ChartText } from "./ChartText";

const WIDTH = 480;
const HEIGHT = 220;

/**
 * Committed work (outline) against completed work (filled) for each recent sprint, with the
 * average completed as a dashed line. The running sprint is hatched so it is not read as a miss.
 */
export function BarSeriesChart({ chart, label }: { chart: VelocityChart; label: string }) {
  const g = velocityGeometry(chart);
  const summary = velocitySummary(chart);
  return (
    <figure className="chart">
      {chart.sprints.length === 0 ? null : (
        <svg
          className="chart__svg"
          role="img"
          aria-label={`${label}. ${summary}`}
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          preserveAspectRatio="xMidYMid meet"
        >
          <title>{label}</title>
          {g.ticks.map((t) => (
            <g key={t.value}>
              <line className="chart__grid" x1={36} x2={WIDTH - 12} y1={t.y} y2={t.y} />
              <text className="chart__tick" x={32} y={t.y + 4} textAnchor="end">
                {t.value}
              </text>
            </g>
          ))}
          {g.bars.map((b) => (
            <g key={b.label}>
              <rect className="chart__bar chart__bar--committed" {...b.committed} />
              <rect
                className={`chart__bar chart__bar--done${b.inProgress ? " chart__bar--running" : ""}`}
                {...b.completed}
              />
              <text
                className="chart__tick"
                x={b.committed.x + b.committed.width / 2}
                y={g.baseline + 16}
                textAnchor="middle"
              >
                {b.label}
                {b.inProgress ? " (running)" : ""}
              </text>
            </g>
          ))}
          {g.averageY === undefined ? null : (
            <line
              className="chart__average"
              x1={36}
              x2={WIDTH - 12}
              y1={g.averageY}
              y2={g.averageY}
            />
          )}
        </svg>
      )}
      {chart.sprints.length === 0 ? null : (
        <ul className="chart__legend" aria-hidden="true">
          <li className="chart__key chart__key--committed">Committed</li>
          <li className="chart__key chart__key--done">Completed</li>
          {chart.averageCompleted === undefined ? null : (
            <li className="chart__key chart__key--average">Average completed</li>
          )}
        </ul>
      )}
      <ChartText
        summary={summary}
        note={velocityNote(chart)}
        table={velocityTable(chart)}
        caption={`${label}, per sprint`}
      />
    </figure>
  );
}
