import type { CycleTimeChart } from "../../../src/domain/briefs/charts";
import {
  distributionGeometry,
  distributionNote,
  distributionSummary,
  distributionTable,
} from "../lib/charts";
import { formatMinutes } from "../lib/format";
import { ChartText } from "./ChartText";

const WIDTH = 480;
const HEIGHT = 200;
const FRAME = { width: WIDTH, height: HEIGHT, left: 28, right: 12, top: 16, bottom: 32 };

/**
 * How long closed work took, as a histogram with the median (p50) and 85th percentile (p85)
 * marked: a long right tail is visible where a single median hides it.
 */
export function DistributionChart({ chart, label }: { chart: CycleTimeChart; label: string }) {
  const g = distributionGeometry(chart, FRAME);
  const summary = distributionSummary(chart);
  return (
    <figure className="chart">
      {chart.count === 0 ? null : (
        <svg
          className="chart__svg"
          role="img"
          aria-label={`${label}. ${summary}`}
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          preserveAspectRatio="xMidYMid meet"
        >
          <title>{label}</title>
          <line
            className="chart__grid"
            x1={FRAME.left}
            x2={WIDTH - FRAME.right}
            y1={g.baseline}
            y2={g.baseline}
          />
          {g.bars.map((b) => (
            <rect className="chart__bar chart__bar--done" key={b.from} {...b.rect}>
              <title>{`${formatMinutes(b.from * 60)} to ${formatMinutes(b.to * 60)}: ${b.count}`}</title>
            </rect>
          ))}
          {g.markers.map((m) => (
            <g key={m.key}>
              <line
                className={`chart__marker chart__marker--${m.key}`}
                x1={m.x}
                x2={m.x}
                y1={FRAME.top - 4}
                y2={g.baseline}
              />
              <text
                className="chart__tick"
                x={m.x}
                y={FRAME.top - 6}
                textAnchor={m.key === "p85" ? "start" : "end"}
              >
                {m.key === "p50" ? "p50 " : " p85 "}
                {formatMinutes(m.value * 60)}
              </text>
            </g>
          ))}
          {g.xLabels.map((l, i) => (
            <text
              className="chart__tick"
              key={l.value}
              x={l.x}
              y={g.baseline + 16}
              textAnchor={i === 0 ? "start" : i === g.xLabels.length - 1 ? "end" : "middle"}
            >
              {formatMinutes(l.value * 60)}
            </text>
          ))}
        </svg>
      )}
      {chart.count === 0 ? null : (
        <ul className="chart__legend" aria-hidden="true">
          <li className="chart__key chart__key--p50">Median (p50)</li>
          <li className="chart__key chart__key--p85">85th percentile (p85)</li>
        </ul>
      )}
      <ChartText
        summary={summary}
        note={distributionNote(chart)}
        table={distributionTable(chart)}
        caption={`${label}, items per duration`}
      />
    </figure>
  );
}
