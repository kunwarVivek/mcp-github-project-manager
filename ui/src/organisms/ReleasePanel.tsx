import { useBrief, useLiveRefreshToken } from "../app/data";
import { Badge } from "../atoms";
import { groupBlockers } from "../lib/briefs";
import { Notice, PanelHeader, RegionState, ToolCallBlock } from "../molecules";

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
          return (
            <>
              <p className="release__verdict">
                {readiness.ready ? (
                  <Badge tone="good">Ready to release</Badge>
                ) : (
                  <Badge tone="bad">Not ready</Badge>
                )}{" "}
                <span className="num">
                  {readiness.ready
                    ? "Nothing is blocking."
                    : `${readiness.blocking.length} ${readiness.blocking.length === 1 ? "blocker" : "blockers"}.`}
                </span>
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
              {brief.caveats.map((caveat) => (
                <Notice key={caveat} tone="caution">
                  {caveat}
                </Notice>
              ))}
              {groups.map((group) => (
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
              ))}
            </>
          );
        }}
      </RegionState>
    </section>
  );
}
