import type { DashboardReviewQueue } from "../../../src/domain/dashboard/api";
import type { Resource } from "../app/useResource";
import { Badge, Figure } from "../atoms";
import { toolCallModel } from "../lib/digest";
import { formatMinutes, pluralize } from "../lib/format";
import { BAND_VIEW, type ReviewRowModel, reviewRows, reviewVerdict } from "../lib/reviewer";
import {
  AgentLink,
  Caveats,
  GroupedList,
  NextCalls,
  Notice,
  PanelHeader,
  RegionState,
  TaskLink,
  VerdictBanner,
} from "../molecules";

function RowFacts({ row }: { row: ReviewRowModel }) {
  return (
    <>
      <span className="table__sub">
        Waiting {row.waiting} since submission. {row.slaText}.
      </span>
      <span className="table__sub">
        {row.submittedBy !== undefined ? (
          <>
            Submitted by <AgentLink id={row.submittedBy} />.{" "}
          </>
        ) : null}
        {row.reworkCount > 0 ? (
          <Badge tone="warn">Sent back {pluralize(row.reworkCount, "time")}</Badge>
        ) : (
          "Not sent back."
        )}
      </span>
      {row.pr === undefined ? (
        <span className="table__sub">No open pull request carries this task.</span>
      ) : (
        <span className="table__sub">
          <a href={row.pr.url} target="_blank" rel="noreferrer noopener">
            PR #{row.pr.number}
          </a>{" "}
          {row.pr.mergeable ? (
            <Badge tone="good">Mergeable</Badge>
          ) : (
            <Badge tone="bad">Blocked</Badge>
          )}
          {row.pr.blockers.length > 0 ? (
            <ul className="evidence" aria-label={`Merge blockers for PR #${row.pr.number}`}>
              {row.pr.blockers.map((b) => (
                <li key={`${b.code}:${b.reason}`}>{b.reason}</li>
              ))}
            </ul>
          ) : null}
        </span>
      )}
    </>
  );
}

/**
 * The reviewer's first answer: which review to take next. Ordered by closeness to the review
 * SLA and grouped over / nearing / within, each with its wait since submission, rework and the
 * pull request's merge blockers.
 */
export function ReviewBoard({ queue: resource }: { queue: Resource<DashboardReviewQueue> }) {
  return (
    <section aria-labelledby="review-board-title" className="panel">
      <PanelHeader
        id="review-board-title"
        title="What should I review first?"
        description="Ordered by how close each wait is to the review SLA."
      />
      <RegionState
        resource={resource}
        label="review queue"
        skeletonLines={4}
        empty={(brief) =>
          brief.total === 0 ? (
            <>
              <p className="region__title">The review queue is empty</p>
              <p className="region__text">
                Nothing is waiting for review. Submitted work shows up here as it arrives.
              </p>
            </>
          ) : undefined
        }
      >
        {(brief) => {
          const rows = reviewRows(brief.items);
          const verdict = reviewVerdict(rows, brief);
          return (
            <>
              <VerdictBanner label={verdict.label} tone={verdict.tone} reason={verdict.headline}>
                {verdict.first !== undefined ? (
                  <p className="review__first">
                    Review first:{" "}
                    <TaskLink number={verdict.first.number} title={verdict.first.title} />
                  </p>
                ) : null}
              </VerdictBanner>
              <Caveats items={brief.caveats} />
              <NextCalls
                calls={brief.nextActions.map(toolCallModel)}
                label="Calls to take a review"
                open
              />
              <dl className="figures">
                <Figure value={brief.total} label="Waiting for review" />
                <Figure value={brief.overSla} label="Over the SLA" />
                <Figure value={formatMinutes(brief.slaMinutes)} label="Review SLA" />
              </dl>
              {brief.total > rows.length ? (
                <Notice>
                  Showing the {rows.length} longest waits of {brief.total}.
                </Notice>
              ) : null}
              <GroupedList
                groups={(["over", "nearing", "within"] as const).map((band) => ({
                  key: band,
                  title: BAND_VIEW[band].title,
                  note: BAND_VIEW[band].note,
                  items: rows.filter((r) => r.band === band),
                  total: band === "over" ? brief.overSla : undefined,
                }))}
                itemKey={(row) => String(row.taskId)}
                limit={5}
                renderItem={(row) => (
                  <>
                    <TaskLink number={row.number} title={row.title} />
                    <RowFacts row={row} />
                  </>
                )}
              />
            </>
          );
        }}
      </RegionState>
    </section>
  );
}
