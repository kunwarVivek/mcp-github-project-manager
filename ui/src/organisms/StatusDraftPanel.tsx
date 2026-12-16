import type { HealthVerdict } from "../../../src/domain/briefs";
import { useBrief, useLiveRefreshToken } from "../app/data";
import { useNow } from "../app/useNow";
import { Badge, type BadgeTone, Code, CopyButton } from "../atoms";
import { humanize } from "../lib/format";
import { type StatusDeltaModel, statusDeltaModel } from "../lib/pm";
import {
  Caveats,
  GroupedList,
  PanelHeader,
  RegionState,
  TaskLink,
  VerdictBadge,
} from "../molecules";

const STATUS_TONE: Record<string, BadgeTone> = {
  ON_TRACK: "good",
  COMPLETE: "good",
  AT_RISK: "warn",
  OFF_TRACK: "bad",
  INACTIVE: "neutral",
};

/** What changed since the last posted update; the draft body below already carries it. */
function StatusDelta({ delta }: { delta: StatusDeltaModel }) {
  return (
    <section aria-labelledby="status-delta-title" className="sprint__block">
      <h3 className="blockers__title" id="status-delta-title">
        Since the last update, {delta.since}
      </h3>
      <p>
        {delta.statusChange !== undefined ? `${delta.statusChange}. ` : null}
        {delta.summary}.
      </p>
      <GroupedList
        groups={delta.sections.map((section) => ({
          key: section.key,
          title: section.title,
          total: section.items.length + section.more,
          items: section.items,
        }))}
        itemKey={(item) => item.key}
        limit={4}
        empty="No change in status, risks or milestone dates."
        renderItem={(item) =>
          item.number === undefined ? (
            item.text
          ) : (
            <TaskLink number={item.number} title={item.text} />
          )
        }
      />
    </section>
  );
}

export function StatusDraftPanel() {
  const now = useNow();
  const resource = useBrief("status_draft", useLiveRefreshToken());
  return (
    <section aria-labelledby="status-title" className="panel">
      <PanelHeader
        id="status-title"
        title="Status update draft"
        description="What the project status update would say. Nothing is posted from here."
      />
      <RegionState resource={resource} label="status draft" skeletonLines={6}>
        {(brief) => (
          <>
            <p className="draft__status">
              Suggested status{" "}
              <Badge tone={STATUS_TONE[brief.draft.suggestedStatus] ?? "neutral"}>
                {humanize(brief.draft.suggestedStatus)}
              </Badge>
              {brief.draft.targetDate ? (
                <span className="table__sub">Target date {brief.draft.targetDate}</span>
              ) : null}
            </p>
            <Caveats items={brief.caveats} />
            {brief.delta !== undefined ? (
              <StatusDelta delta={statusDeltaModel(brief.delta, now)} />
            ) : null}
            <h3 className="blockers__title">Why this status</h3>
            <ul className="evidence">
              {brief.draft.rationale.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            <h3 className="blockers__title">Draft body</h3>
            <Code text={brief.draft.body} label="Status update draft body" grow />
            <CopyButton text={brief.draft.body} label="Copy draft" what="status update draft" />
            {brief.components.length > 0 ? (
              <>
                <h3 className="blockers__title">Components behind it</h3>
                <ul className="components">
                  {brief.components.map((component) => (
                    <li key={component.subject}>
                      <VerdictBadge verdict={component.verdict as HealthVerdict} />{" "}
                      <strong>{component.subject}</strong>{" "}
                      <span className="table__sub">{component.rationale}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </>
        )}
      </RegionState>
    </section>
  );
}
