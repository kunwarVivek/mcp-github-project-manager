import type { Insight, InsightRole, InsightSubject } from "../../../src/domain/insights";
import type { AckState, SnoozeState } from "../molecules/AckSnoozeControl";
import { humanize } from "./format";
import { isUiRole, VIEWS } from "./roles";
import { agentHref, milestoneHref, taskHref } from "./routes";

type Match = (subject: InsightSubject) => boolean;

/** True when the insight is about the subject: it is the headline subject or one folded under it. */
function concerns(insight: Insight, match: Match): boolean {
  return match(insight.subject) || insight.relatedSubjects.some(match);
}

const endsWithIssue = (ref: string, number: number): boolean =>
  ref === `#${number}` || ref.endsWith(`#${number}`);

/** Insights that name the agent as holder, subject or affected party. */
export function aboutAgent(insights: readonly Insight[], agentId: string): Insight[] {
  return insights.filter(
    (i) =>
      i.agentIds?.includes(agentId) === true ||
      concerns(i, (s) => s.kind === "agent" && s.ref === agentId)
  );
}

/** Insights whose subject (or a folded subject) is this issue. Pull requests share the number space, not the kind. */
export function aboutTask(insights: readonly Insight[], number: number): Insight[] {
  return insights.filter((i) =>
    concerns(i, (s) => s.kind === "issue" && endsWithIssue(s.ref, number))
  );
}

/** Insights about the milestone, matched by number, title or its URL (the ref is whichever the detector had). */
export function aboutMilestone(
  insights: readonly Insight[],
  milestone: { number: number; title: string }
): Insight[] {
  return insights.filter((i) =>
    concerns(
      i,
      (s) =>
        s.kind === "milestone" &&
        (s.ref === String(milestone.number) ||
          s.ref === milestone.title ||
          s.title === milestone.title ||
          s.url?.endsWith(`/milestone/${milestone.number}`) === true)
    )
  );
}

/** The issue number a subject refers to, when it is an issue. */
export function issueNumberOf(subject: InsightSubject): number | undefined {
  if (subject.kind !== "issue") return undefined;
  const match = /#(\d+)$/.exec(subject.ref);
  return match === null ? undefined : Number(match[1]);
}

/** The ack that hides this insight for `role` right now; an expired or other-role ack does not count. */
export function activeAck(insight: Insight, role: InsightRole, now: Date): AckState | undefined {
  const ack = insight.ack;
  if (ack === undefined) return undefined;
  if (ack.role !== undefined && ack.role !== role) return undefined;
  if (ack.expiresAt !== undefined && Date.parse(ack.expiresAt) <= now.getTime()) return undefined;
  return { by: ack.by, at: ack.at, expiresAt: ack.expiresAt };
}

export function activeSnooze(
  insight: Insight,
  role: InsightRole,
  now: Date
): SnoozeState | undefined {
  const snooze = insight.snooze;
  if (snooze === undefined) return undefined;
  if (snooze.role !== undefined && snooze.role !== role) return undefined;
  if (Date.parse(snooze.until) <= now.getTime()) return undefined;
  return { by: snooze.by, until: snooze.until };
}

/** Insight types that look ahead: they fire before the damage, so a reader sees them first. */
export const FORECAST_TYPES: ReadonlySet<string> = new Set([
  "agent_stale_soon",
  "claim_at_risk",
  "review_sla_forecast",
  "release_unlikely",
  "scope_creep",
  "single_point_of_failure",
]);

export interface InsightGroup {
  key: "ahead" | "now";
  title: string;
  note: string;
  items: Insight[];
}

/** Forecasts ahead of what is already wrong; each group keeps the server's ranking. */
export function groupByHorizon(insights: readonly Insight[]): InsightGroup[] {
  return [
    {
      key: "ahead" as const,
      title: "Coming up",
      note: "Forecasts: act before they become incidents.",
      items: insights.filter((i) => FORECAST_TYPES.has(i.type)),
    },
    {
      key: "now" as const,
      title: "Happening now",
      note: "Already measured as wrong.",
      items: insights.filter((i) => !FORECAST_TYPES.has(i.type)),
    },
  ];
}

export interface SubjectLink {
  href: string;
  external: boolean;
}

const MILESTONE_URL = /\/milestone\/(\d+)/;

/** Where a subject can be read: this dashboard's page for it when there is one, else its GitHub URL. */
export function subjectLink(subject: InsightSubject): SubjectLink | undefined {
  const number = issueNumberOf(subject);
  if (number !== undefined) return { href: taskHref(number), external: false };
  if (subject.kind === "agent") return { href: agentHref(subject.ref), external: false };
  if (subject.kind === "milestone") {
    const fromRef = /^\d+$/.test(subject.ref) ? subject.ref : undefined;
    const fromUrl = subject.url === undefined ? undefined : MILESTONE_URL.exec(subject.url)?.[1];
    const n = fromRef ?? fromUrl;
    if (n !== undefined) return { href: milestoneHref(Number(n)), external: false };
  }
  return subject.url === undefined ? undefined : { href: subject.url, external: true };
}

/** "Product manager" for a role that has a view, else the plain word ("Worker"). */
export function roleLabel(role: InsightRole): string {
  return isUiRole(role) ? VIEWS[role].label : humanize(role);
}
