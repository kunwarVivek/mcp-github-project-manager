import type { BurndownChart as BurndownData } from "../../../src/domain/briefs/charts";
import { burndownGeometry, burndownNote, burndownSummary, burndownTable } from "../lib/charts";
import { ChartText } from "./ChartText";

const WIDTH = 480;
const HEIGHT = 220;

/**
 * Remaining work per day against the ideal line. A diamond on the line marks a day scope was
 * added. The ideal line burns down the scope the sprint started with, so added scope shows as
 * the remaining line rising above it rather than moving the target.
 */
export function BurndownChart({ chart, label }: { chart: BurndownData; label: string }) {
  const g = burndownGeometry(chart);
  const summary = burndownSummary(chart);
  return (
    <figure className="chart">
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
        {g.xLabels.map((l, i) => (
          <text
            className="chart__tick"
            key={l.text}
            x={l.x}
            y={g.baseline + 16}
            textAnchor={i === 0 ? "start" : i === g.xLabels.length - 1 ? "end" : "middle"}
          >
            {l.text.slice(5)}
          </text>
        ))}
        {g.idealPath === "" ? null : <path className="chart__ideal" d={g.idealPath} />}
        {g.remainingPath === "" ? null : <path className="chart__remaining" d={g.remainingPath} />}
        {g.scopeMarks.map((m) => (
          <g key={m.date}>
            <rect
              className="chart__scope"
              x={m.x - 4}
              y={m.y - 4}
              width={8}
              height={8}
              transform={`rotate(45 ${m.x} ${m.y})`}
            />
            <text className="chart__tick" x={m.x} y={m.y - 10} textAnchor="middle">
              +{m.added}
            </text>
          </g>
        ))}
        {g.latest === undefined ? null : (
          <circle className="chart__end" cx={g.latest.x} cy={g.latest.y} r={3.5} />
        )}
      </svg>
      <ul className="chart__legend" aria-hidden="true">
        <li className="chart__key chart__key--remaining">Remaining</li>
        <li className="chart__key chart__key--ideal">Ideal</li>
        {g.scopeMarks.length === 0 ? null : (
          <li className="chart__key chart__key--scope">Scope added</li>
        )}
      </ul>
      <ChartText
        summary={summary}
        note={burndownNote(chart)}
        table={burndownTable(chart)}
        caption={`${label}, per day`}
      />
    </figure>
  );
}
