import type { DashboardTask } from "../../../src/domain/dashboard/api";
import { useInsights, useTask } from "../app/data";
import { useNow } from "../app/useNow";
import { Badge } from "../atoms";
import { aboutTask } from "../lib/related";
import { agentHref, taskHref } from "../lib/routes";
import { REVIEW_HISTORY_NOTE, taskModel } from "../lib/taskDetail";
import {
  Caveats,
  KeyValueList,
  PanelHeader,
  RegionState,
  Timeline,
  VerdictBanner,
} from "../molecules";
import { InsightGroups } from "../organisms";

function TaskLinks({ numbers }: { numbers: readonly number[] }) {
  return (
    <ul className="detail__list">
      {numbers.map((n) => (
        <li key={n}>
          <a href={taskHref(n)}>#{n}</a>
        </li>
      ))}
    </ul>
  );
}

function VerdictPanel({ detail }: { detail: DashboardTask }) {
  const now = useNow();
  const model = taskModel(detail, now);
  const { task } = detail;
  return (
    <section className="panel" aria-labelledby="task-verdict">
      <PanelHeader
        id="task-verdict"
        title={task.title}
        aside={
          <a href={task.url} target="_blank" rel="noreferrer noopener">
            Open on GitHub
          </a>
        }
      />
      <VerdictBanner
        label={model.verdict.label}
        tone={model.verdict.tone}
        reason={model.verdict.reason}
      >
        <KeyValueList
          items={[
            {
              label: "Status",
              value: <Badge>{model.statusLabel}</Badge>,
              hint: `${model.statusAge} Last updated ${model.updated}.`,
            },
            {
              label: "Held by",
              value:
                model.owner.kind === "agent" ? (
                  <>
                    <a href={agentHref(model.owner.agentId)}>{model.owner.name}</a> (
                    {model.owner.status})
                  </>
                ) : (
                  model.owner.text
                ),
            },
            {
              label: "Assignees",
              value:
                model.assignees.length === 0
                  ? "None"
                  : model.assignees.map((a) => `@${a}`).join(", "),
            },
            {
              label: "Labels",
              value: task.labels.length === 0 ? undefined : task.labels.join(", "),
            },
          ]}
        />
      </VerdictBanner>
      <Caveats items={detail.caveats} />
    </section>
  );
}

function ChainPanel({ detail }: { detail: DashboardTask }) {
  const { blockedBy, blocking } = taskModel(detail, new Date());
  return (
    <section className="panel" aria-labelledby="task-chain">
      <PanelHeader
        id="task-chain"
        title="Dependencies"
        description="What this waits on, and what waits on it."
      />
      <div className="detail__stack">
        <div>
          <h3 className="sub-title">Waiting on</h3>
          {blockedBy.length === 0 ? (
            <p className="grouped__empty">Nothing blocks it.</p>
          ) : (
            <TaskLinks numbers={blockedBy} />
          )}
        </div>
        <div>
          <h3 className="sub-title">Holding up</h3>
          {blocking.length === 0 ? (
            <p className="grouped__empty">Nothing waits on it.</p>
          ) : (
            <TaskLinks numbers={blocking} />
          )}
        </div>
      </div>
    </section>
  );
}

function ChecksPanel({ detail }: { detail: DashboardTask }) {
  const model = taskModel(detail, useNow());
  const { latest } = model;
  return (
    <section className="panel" aria-labelledby="task-checks">
      <PanelHeader
        id="task-checks"
        title="Pull request and checks"
        description="From the latest submission."
      />
      {latest === undefined ? (
        <p className="grouped__empty">Nothing has been submitted for this task.</p>
      ) : (
        <KeyValueList
          items={[
            {
              label: "Pull request",
              value:
                latest.prNumber === undefined ? (
                  latest.noPrReason === undefined ? (
                    <Badge tone="warn">No PR linked</Badge>
                  ) : (
                    `No PR: ${latest.noPrReason}`
                  )
                ) : latest.prUrl !== undefined ? (
                  <a href={latest.prUrl} target="_blank" rel="noreferrer noopener">
                    #{latest.prNumber}
                  </a>
                ) : (
                  `#${latest.prNumber}`
                ),
            },
            { label: "Branch", value: latest.branch },
            {
              label: "Checks",
              value: <Badge tone={latest.checks.tone}>{latest.checks.label}</Badge>,
              hint: latest.checks.detail,
            },
            { label: "Submitted", value: latest.submitted },
          ]}
        />
      )}
    </section>
  );
}

function HistoryPanel({ detail }: { detail: DashboardTask }) {
  const now = useNow();
  const model = taskModel(detail, now);
  return (
    <section className="panel" aria-labelledby="task-history">
      <PanelHeader
        id="task-history"
        title="Review history"
        description="Submissions and rejections on this task, newest first."
      />
      <Timeline now={now} entries={model.history} empty="No submissions yet." />
      <p className="detail__sub">{REVIEW_HISTORY_NOTE}</p>
    </section>
  );
}

function TaskInsights({ number }: { number: number }) {
  const insights = useInsights();
  return (
    <section className="panel" aria-labelledby="task-insights">
      <PanelHeader
        id="task-insights"
        title="Related insights"
        description="Forecasts first, then what is already wrong."
      />
      <RegionState
        resource={insights}
        label="insights"
        empty={(doc) =>
          aboutTask(doc.items, number).length === 0 ? (
            <p className="region__title">Nothing is raised about this task.</p>
          ) : undefined
        }
      >
        {(doc) => (
          <InsightGroups insights={aboutTask(doc.items, number)} onChanged={insights.reload} />
        )}
      </RegionState>
    </section>
  );
}

/** Where is this task stuck, who holds it, and what stands between it and done. */
export function TaskDetailPage({ number }: { number: number }) {
  const resource = useTask(number);
  return (
    <RegionState resource={resource} label={`task #${number}`} skeletonLines={6}>
      {(detail) => (
        <div className="page__grid">
          <div className="page__wide">
            <VerdictPanel detail={detail} />
          </div>
          <ChainPanel detail={detail} />
          <ChecksPanel detail={detail} />
          <div className="page__wide">
            <TaskInsights number={number} />
          </div>
          <div className="page__wide">
            <HistoryPanel detail={detail} />
          </div>
        </div>
      )}
    </RegionState>
  );
}
