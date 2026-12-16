import { useDashboard } from "../app/context";
import { useAuditSummary, usePolicy, useProjects, useSetup } from "../app/data";
import { Badge } from "../atoms";
import { auditModel, authModel, policyModel, projectRows, setupModel } from "../lib/opsView";
import {
  CountList,
  GroupedList,
  KeyValueList,
  PanelHeader,
  RegionState,
  VerdictBanner,
} from "../molecules";
import { PageFrame } from "./PageFrame";

function SetupPanel() {
  const setup = useSetup();
  return (
    <section className="panel" aria-labelledby="setup-title">
      <PanelHeader
        id="setup-title"
        title="Setup readiness"
        description="What the platform can do today, broken first, each with its fix."
      />
      <RegionState resource={setup} label="setup readiness" skeletonLines={5}>
        {(doc) => {
          const model = setupModel(doc);
          return (
            <div className="detail__stack">
              <VerdictBanner
                label={model.verdict.label}
                tone={model.verdict.tone}
                reason={model.verdict.reason}
              />
              <GroupedList
                groups={(["unavailable", "degraded", "ready"] as const).map((status) => {
                  const rows = model.rows.filter((r) => r.statusLabel.toLowerCase() === status);
                  return { key: status, title: rows[0]?.statusLabel ?? status, items: rows };
                })}
                itemKey={(r) => r.capability}
                limit={8}
                renderItem={(r) => (
                  <>
                    <Badge tone={r.tone}>{r.label}</Badge>
                    {r.fix !== undefined ? <span className="page__fix"> Fix: {r.fix}</span> : null}
                    {r.findingIds.length > 0 ? (
                      <span className="item-meta"> Findings: {r.findingIds.join(", ")}</span>
                    ) : null}
                  </>
                )}
                empty="The server reported no capabilities."
              />
            </div>
          );
        }}
      </RegionState>
    </section>
  );
}

function PolicyPanel() {
  const policy = usePolicy();
  return (
    <section className="panel" aria-labelledby="policy-title">
      <PanelHeader
        id="policy-title"
        title="Policy"
        description="What may be changed, and the rules of the work loop."
      />
      <RegionState resource={policy} label="policy" skeletonLines={5}>
        {(doc) => {
          const model = policyModel(doc);
          return (
            <div className="detail__stack">
              <VerdictBanner
                label={model.mode.label}
                tone={model.mode.tone}
                reason={model.mode.reason}
              />
              <KeyValueList
                items={[
                  {
                    label: "Denied actions",
                    value: model.deny.length === 0 ? "None" : model.deny.join(", "),
                    hint: `Source: ${model.denySource}`,
                  },
                  {
                    label: "Repositories a call may target",
                    value:
                      model.repos.allowList.length === 0
                        ? model.repos.configured
                        : model.repos.allowList.join(", "),
                    hint: `${model.repos.summary}. Set by the operator in the environment.`,
                  },
                  { label: "Review SLA", value: model.reviewSla },
                  { label: "Audit log", value: model.audit },
                  { label: "Stale agents", value: model.stale },
                  { label: "Reclaim", value: model.reclaim },
                  { label: "Acknowledgements", value: model.ackTtl },
                  { label: "Team policy updated", value: model.updated },
                ]}
              />
              <h3 className="sub-title">Insight thresholds</h3>
              <p className="item-meta">{model.thresholds.summary}.</p>
              <GroupedList
                groups={[
                  {
                    key: "changed",
                    title: "Changed by the team",
                    note: "These differ from the built-in defaults.",
                    items: model.thresholds.changed,
                  },
                  {
                    key: "defaults",
                    title: "At the default",
                    items: model.thresholds.defaults,
                  },
                ]}
                itemKey={(row) => row.key}
                limit={6}
                renderItem={(row) => (
                  <span>
                    {row.label}: <strong className="num">{row.value}</strong>{" "}
                    {row.overridden ? <Badge tone="warn">Changed</Badge> : null}
                  </span>
                )}
              />
              <h3 className="sub-title">Work loop</h3>
              <ul className="flags">
                {model.workLoop.map((flag) => (
                  <li className="flags__item" key={flag.label}>
                    <span>
                      <Badge tone={flag.on ? "good" : "neutral"}>{flag.on ? "On" : "Off"}</Badge>{" "}
                      {flag.label}
                    </span>
                    <span className="item-meta">{flag.hint}</span>
                  </li>
                ))}
              </ul>
            </div>
          );
        }}
      </RegionState>
    </section>
  );
}

function AuditPanel() {
  const audit = useAuditSummary();
  return (
    <section className="panel" aria-labelledby="audit-title">
      <PanelHeader
        id="audit-title"
        title="Who changed what"
        description="Audited writes: refusals and errors first."
      />
      <RegionState resource={audit} label="audit summary" skeletonLines={5}>
        {(doc) => {
          const model = auditModel(doc);
          return (
            <div className="detail__stack">
              <VerdictBanner
                label={
                  model.total === 0
                    ? "Quiet"
                    : model.headline.tone === "good"
                      ? "Clean"
                      : "Needs a look"
                }
                tone={model.headline.tone}
                reason={model.headline.label}
              >
                <span>{model.window}</span>
              </VerdictBanner>
              <div>
                <h3 className="sub-title">Top refusals</h3>
                <CountList
                  rows={model.refusals}
                  label="Top refusals"
                  empty="Nothing was refused."
                />
              </div>
              <div>
                <h3 className="sub-title">Top errors</h3>
                <CountList rows={model.errors} label="Top errors" empty="No write failed." />
              </div>
              <div>
                <h3 className="sub-title">By actor</h3>
                <CountList rows={model.byActor} label="Writes by actor" />
              </div>
              <div>
                <h3 className="sub-title">By tool</h3>
                <CountList rows={model.byTool} label="Writes by tool" />
              </div>
            </div>
          );
        }}
      </RegionState>
    </section>
  );
}

function AccessPanel() {
  const { meta } = useDashboard();
  const auth = authModel(meta);
  const enabled = Object.entries(meta.features)
    .filter(([, on]) => on)
    .map(([name]) => name);
  return (
    <section className="panel" aria-labelledby="access-title">
      <PanelHeader
        id="access-title"
        title="Access and server"
        description="How you are identified and what this server runs."
      />
      <div className="detail__stack">
        <KeyValueList
          items={[
            { label: "Authentication", value: auth.mode, hint: auth.note },
            {
              label: "You are",
              value: auth.actor,
              hint: "Recorded on every acknowledge and snooze.",
            },
            { label: "Repository", value: `${meta.owner}/${meta.repo}` },
            { label: "Default project", value: meta.projectId ?? "Not set" },
            { label: "Version", value: meta.version },
            { label: "Features on", value: enabled.length === 0 ? "None" : enabled.join(", ") },
          ]}
        />
      </div>
    </section>
  );
}

function ProjectsPanel() {
  const projects = useProjects();
  const { meta } = useDashboard();
  return (
    <section className="panel" aria-labelledby="projects-title">
      <PanelHeader
        id="projects-title"
        title="Projects"
        description="GitHub Projects in this repository; the dashboard reads the marked one."
      />
      <RegionState
        resource={projects}
        label="projects"
        empty={(doc) =>
          doc.items.length === 0 ? (
            <p className="region__title">No project found in this repository.</p>
          ) : undefined
        }
      >
        {(doc) => (
          <GroupedList
            groups={[{ key: "all", title: "Projects", items: projectRows(doc, meta.projectId) }]}
            itemKey={(p) => p.id}
            limit={8}
            renderItem={(p) => (
              <span className="project-row">
                <a href={p.url} target="_blank" rel="noreferrer noopener">
                  #{p.number} {p.title}
                </a>
                {p.isDefault ? <Badge tone="good">Dashboard reads this</Badge> : null}
                <Badge>{p.state}</Badge>
                <span className="item-meta">Updated {p.updated}</span>
              </span>
            )}
          />
        )}
      </RegionState>
    </section>
  );
}

/** Platform view: can the platform do its job, under what rules, and who has been changing what. */
export function OpsPage() {
  return (
    <PageFrame title="Platform" summary="Setup readiness, policy and who changed what.">
      <div className="page__grid">
        <div className="page__wide">
          <SetupPanel />
        </div>
        <PolicyPanel />
        <AccessPanel />
        <div className="page__wide">
          <AuditPanel />
        </div>
        <div className="page__wide">
          <ProjectsPanel />
        </div>
      </div>
    </PageFrame>
  );
}
