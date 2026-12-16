import { useBrief, useLiveRefreshToken } from "../app/data";
import { Badge } from "../atoms";
import { groupBlockers } from "../lib/briefs";
import { readinessVerdict } from "../lib/exec";
import { gateModels } from "../lib/pm";
import {
  Caveats,
  GroupedList,
  NextCalls,
  Notice,
  PanelHeader,
  RegionState,
  TaskLink,
  ToolCallBlock,
} from "../molecules";

export function ReleasePanel() {
  const resource = useBrief("release_readiness", useLiveRefreshToken());
  return (
    <section aria-labelledby="release-title" className="panel">
      <PanelHeader
        id="release-title"
        title="Release readiness"
        description="Everything standing between the work and a release."
      />
      <RegionState resource={resource} label="release readiness" skeletonLines={4}>
        {(brief) => {
          const { readiness } = brief;
          const groups = groupBlockers(readiness.blocking);
          const gates = readiness.gates === undefined ? [] : gateModels(readiness.gates);
          const verdict = readinessVerdict(readiness, brief.snapshot.complete);
          return (
            <>
              <p className="release__verdict">
                <Badge tone={verdict.tone}>{verdict.label}</Badge>{" "}
                <span className="num">{verdict.text}</span>
                {readiness.milestone ? (
                  <span className="release__milestone"> Milestone {readiness.milestone}.</span>
                ) : null}
              </p>
              {!brief.snapshot.complete ? (
                <Notice tone="caution">
                  This read is a lower bound: the project snapshot was cut short, so more blockers
                  may exist.
                </Notice>
              ) : null}
              <Caveats items={brief.caveats} />
              {gates.length > 0 ? (
                <>
                  <ul className="gates" aria-label="Release gates">
                    {gates.map((gate) => (
                      <li className="gates__item" key={gate.gate}>
                        <Badge tone={gate.tone}>{gate.status}</Badge> {gate.label}
                      </li>
                    ))}
                  </ul>
                  <GroupedList
                    groups={gates.map((gate) => ({
                      key: gate.gate,
                      title: `${gate.label} gate`,
                      total: gate.blockers.length + gate.more,
                      items: gate.blockers,
                    }))}
                    itemKey={(b) => `${b.ref}:${b.reason}`}
                    limit={5}
                    empty="Every gate passes."
                    renderItem={(b) => (
                      <>
                        {b.number !== undefined ? (
                          <TaskLink number={b.number} />
                        ) : (
                          <span className="item-ref">{b.ref}</span>
                        )}{" "}
                        {b.reason}
                        <span className="item-meta">
                          {b.priority !== undefined ? ` ${b.priority}` : ""}
                          {b.age !== undefined ? `, open ${b.age}` : ""}
                        </span>
                        {b.action !== undefined ? (
                          <NextCalls calls={[b.action]} label="Call that clears it" />
                        ) : null}
                      </>
                    )}
                  />
                </>
              ) : (
                groups.map((group) => (
                  <div key={group.kind} className="blockers">
                    <h3 className="blockers__title">
                      {group.label} <span className="num">({group.items.length})</span>
                    </h3>
                    <ul className="blockers__list">
                      {group.items.map((item) => (
                        <li key={`${item.ref}:${item.reason}`}>
                          <span className="blockers__ref">{item.ref}</span> {item.reason}
                          {item.action ? (
                            <details className="table__details">
                              <summary>Suggested call</summary>
                              <ToolCallBlock call={item.action} />
                            </details>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))
              )}
            </>
          );
        }}
      </RegionState>
    </section>
  );
}
