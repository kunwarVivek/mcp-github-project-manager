import type { StandupBrief } from "../../../src/domain/briefs";
import { useBrief, useLiveRefreshToken } from "../app/data";
import { useNow } from "../app/useNow";
import type { Resource } from "../app/useResource";
import { Badge, Meter } from "../atoms";
import { toolCallModel } from "../lib/digest";
import {
  backlogRows,
  type PlanRefView,
  planPreviewModel,
  prdStages,
  standupSections,
  standupSummary,
} from "../lib/pm";
import {
  Caveats,
  GroupedList,
  NextCalls,
  PanelHeader,
  RegionState,
  TaskLink,
  VerdictBanner,
} from "../molecules";

/**
 * Since the last standup: the decisions that wait on the PM first, then what stopped, what is
 * newly at risk, what waits for review and what shipped.
 */
export function StandupPanel({ resource }: { resource: Resource<StandupBrief> }) {
  const now = useNow();
  return (
    <section aria-labelledby="standup-title" className="panel">
      <PanelHeader
        id="standup-title"
        title="Standup"
        description="What changed since the last one, and what needs a decision today."
      />
      <RegionState resource={resource} label="standup" skeletonLines={5}>
        {(brief) => {
          const summary = standupSummary(brief, now);
          const sections = standupSections(brief);
          return (
            <>
              <VerdictBanner
                label={
                  brief.decisionsNeeded.length > 0
                    ? "Decide today"
                    : sections.some((s) => s.tone === "bad")
                      ? "Blocked work"
                      : summary.quiet
                        ? "Quiet"
                        : "Moving"
                }
                tone={
                  brief.decisionsNeeded.length > 0 || sections.some((s) => s.tone === "bad")
                    ? "bad"
                    : sections.some((s) => s.tone === "warn")
                      ? "warn"
                      : "good"
                }
                reason={
                  <>
                    Since {summary.since}: {summary.line}
                    {summary.decisions > 0
                      ? `; ${summary.decisions} ${summary.decisions === 1 ? "decision" : "decisions"} needed (above).`
                      : "."}
                  </>
                }
              />
              <Caveats items={brief.caveats} />
              <GroupedList
                groups={sections.map((section) => ({
                  key: section.key,
                  title: section.title,
                  note: section.note,
                  items: section.items,
                }))}
                itemKey={(ref) => String(ref.number)}
                limit={4}
                empty="Nothing changed since the last standup."
                renderItem={(ref) => (
                  <>
                    <TaskLink number={ref.number} title={ref.title} />
                    {ref.owner !== undefined ? (
                      <span className="item-meta"> {ref.owner}</span>
                    ) : null}
                  </>
                )}
              />
              <NextCalls calls={brief.nextActions.map(toolCallModel)} />
            </>
          );
        }}
      </RegionState>
    </section>
  );
}

function PlanRef({ item }: { item: PlanRefView }) {
  return item.number === undefined ? (
    <span className="item-ref">{item.ref}</span>
  ) : (
    <TaskLink number={item.number} />
  );
}

/**
 * The sprint plan the PM reviews before it is applied: what goes in, how it fits capacity, what
 * is left out and why. Read-only; the apply is the MCP call shown at the end, to copy.
 */
export function PlanPreviewPanel() {
  const resource = useBrief("sprint_plan_preview", useLiveRefreshToken());
  return (
    <section aria-labelledby="plan-title" className="panel">
      <PanelHeader
        id="plan-title"
        title="Sprint plan preview"
        description="What the next sprint would commit to. Nothing is applied from here."
      />
      <RegionState resource={resource} label="sprint plan preview" skeletonLines={5}>
        {(brief) => {
          const model = planPreviewModel(brief);
          return (
            <>
              <VerdictBanner
                label={model.verdict.label}
                tone={model.verdict.tone}
                reason={model.verdict.reason}
              >
                {model.sprint !== undefined ? <span>Target sprint: {model.sprint}</span> : null}
              </VerdictBanner>
              <Caveats items={brief.caveats} />
              {model.hasPlan ? (
                <>
                  <Meter
                    percent={model.percent}
                    label={`${model.committedLine}, ${model.percent} percent of capacity`}
                    tone={model.verdict.tone}
                    caption={model.committedLine}
                  />
                  <p className="detail__sub">{model.capacity}.</p>
                  <GroupedList
                    groups={[
                      {
                        key: "carryOver",
                        title: "Carried over",
                        note: `Already committed first: ${model.carryOverSize} ${model.unit}.`,
                        items: model.carryOver,
                      },
                      {
                        key: "proposed",
                        title: "Goes in",
                        note: "Ranked ready work that fits the room left.",
                        items: model.proposed,
                      },
                    ]}
                    itemKey={(item) => item.ref}
                    limit={5}
                    renderItem={(item) => <PlanRef item={item} />}
                  />
                  <GroupedList
                    groups={[
                      {
                        key: "leftOut",
                        title: "Left out",
                        note:
                          model.overBy > 0
                            ? `Ready work is ${model.overBy} ${model.unit} over capacity.`
                            : "Does not fit.",
                        items: model.leftOut,
                      },
                    ]}
                    itemKey={(item) => item.ref}
                    limit={5}
                    renderItem={(item) => (
                      <>
                        <PlanRef item={item} /> <span className="item-meta">{item.reason}</span>
                      </>
                    )}
                  />
                  {model.notReadyLine !== "" ? (
                    <p className="detail__sub">Not ready to plan: {model.notReadyLine}.</p>
                  ) : null}
                </>
              ) : null}
              <NextCalls
                calls={brief.nextActions.map(toolCallModel)}
                label="Apply or adjust with"
              />
            </>
          );
        }}
      </RegionState>
    </section>
  );
}

/** Where the backlog is not ready to plan from: the biggest problem first, with the oldest offenders named. */
export function BacklogHealthPanel() {
  const resource = useBrief("backlog_health", useLiveRefreshToken());
  return (
    <section aria-labelledby="backlog-title" className="panel">
      <PanelHeader
        id="backlog-title"
        title="Backlog health"
        description="What stops items from being planned. Shares are of the whole backlog."
      />
      <RegionState
        resource={resource}
        label="backlog health"
        skeletonLines={4}
        empty={(brief) =>
          brief.total === 0 ? <p className="region__title">The backlog is empty</p> : undefined
        }
      >
        {(brief) => (
          <>
            <Caveats items={brief.caveats} />
            <p className="detail__sub">
              <span className="num">{brief.total}</span> open backlog items.
            </p>
            <GroupedList
              groups={backlogRows(brief).map((row) => ({
                key: row.key,
                title: row.label,
                total: row.count,
                note: <Badge tone={row.tone}>{row.percent}% of the backlog</Badge>,
                items: row.top,
              }))}
              itemKey={(ref) => String(ref.number)}
              limit={3}
              renderItem={(ref) => <TaskLink number={ref.number} title={ref.title} />}
            />
          </>
        )}
      </RegionState>
    </section>
  );
}

/** PRDs by how far they got: the earliest stage first, because a PRD stuck there is waiting on someone. */
export function PrdFunnelPanel() {
  const resource = useBrief("prd_funnel", useLiveRefreshToken());
  return (
    <section aria-labelledby="prd-title" className="panel">
      <PanelHeader
        id="prd-title"
        title="PRD funnel"
        description="From draft to delivered, and where each PRD is stuck."
      />
      <RegionState
        resource={resource}
        label="PRD funnel"
        skeletonLines={4}
        empty={(brief) =>
          brief.prds.length === 0 ? <p className="region__title">No PRDs yet</p> : undefined
        }
      >
        {(brief) => (
          <>
            <Caveats items={brief.caveats} />
            <GroupedList
              groups={prdStages(brief).map((stage) => ({
                key: stage.stage,
                title: stage.label,
                note: stage.note,
                items: stage.prds,
              }))}
              itemKey={(prd) => String(prd.number)}
              limit={3}
              renderItem={(prd) => (
                <>
                  <TaskLink number={prd.number} title={prd.title} />
                  <Meter
                    percent={prd.percent}
                    label={`PRD #${prd.number} tasks closed, ${prd.percent} percent`}
                    tone="good"
                    caption={prd.tasks}
                  />
                </>
              )}
            />
          </>
        )}
      </RegionState>
    </section>
  );
}
