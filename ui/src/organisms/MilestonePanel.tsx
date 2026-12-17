import { useBrief, useLiveRefreshToken } from "../app/data";
import { Meter } from "../atoms";
import { milestoneRows, verdictBadge } from "../lib/briefs";
import { Caveats, PanelHeader, RegionState, ToolCallBlock, VerdictBadge } from "../molecules";

export function MilestonePanel() {
  const resource = useBrief("milestone_health", useLiveRefreshToken());
  return (
    <section aria-labelledby="milestones-title" className="panel">
      <PanelHeader
        id="milestones-title"
        title="Milestone health"
        description="Worst first. Each verdict is a projection from recent throughput."
      />
      <RegionState
        resource={resource}
        label="milestone health"
        empty={(brief) =>
          brief.milestones.length === 0 ? (
            <p className="region__title">No milestones to judge</p>
          ) : undefined
        }
      >
        {(brief) => (
          <>
            <Caveats items={brief.caveats} />
            <div className="table-wrap">
              <table className="table table--stack">
                <caption className="sr-only">Milestones by health, worst first</caption>
                <thead>
                  <tr>
                    <th scope="col">Milestone</th>
                    <th scope="col">Due</th>
                    <th scope="col">Progress</th>
                    <th scope="col">Verdict</th>
                  </tr>
                </thead>
                <tbody>
                  {milestoneRows(brief.milestones).map((row) => (
                    <tr key={row.key}>
                      <th scope="row">
                        <span className="table__title">
                          {row.href !== undefined ? <a href={row.href}>{row.title}</a> : row.title}
                        </span>
                        <span className="table__sub">{row.rationale}</span>
                        {row.actions.length > 0 ? (
                          <details className="table__details">
                            <summary>Next actions ({row.actions.length})</summary>
                            {row.actions.map((call) => (
                              <ToolCallBlock key={call.text} call={call} />
                            ))}
                          </details>
                        ) : null}
                      </th>
                      <td className="table__nowrap" data-label="Due">
                        {row.due}
                      </td>
                      <td data-label="Progress">
                        <Meter
                          percent={row.percent}
                          label={`${row.title} progress`}
                          tone={verdictBadge(row.verdict).tone}
                        />
                        <span className="table__sub num">
                          {row.percent}%, {row.progress}
                        </span>
                      </td>
                      <td data-label="Verdict">
                        <VerdictBadge verdict={row.verdict} />
                        {row.slip ? <span className="table__sub">{row.slip}</span> : null}
                        {row.history.map((note) => (
                          <span key={note} className="table__sub">
                            {note}
                          </span>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </RegionState>
    </section>
  );
}
