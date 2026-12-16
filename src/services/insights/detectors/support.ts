import type { NextAction } from "../../../domain/contract/actions";
import { insightId } from "../../../domain/insights/identity";
import { bandForScore, scoreInsight } from "../../../domain/insights/scoring";
import type {
  ProjectSnapshot,
  SnapshotItem,
  SnapshotPullRequest,
} from "../../../domain/insights/snapshot";
import type {
  Insight,
  InsightDecision,
  InsightEvidence,
  InsightForecast,
  InsightRole,
  InsightSubject,
  InsightType,
} from "../../../domain/insights/types";
import { familyOf } from "../../../domain/insights/types";
import type { InsightPolicy } from "./policy";

export const MS_PER_MINUTE = 60_000;
export const MS_PER_HOUR = 3_600_000;
export const MS_PER_DAY = 86_400_000;

const HEADLINE_MAX = 100;

export function clamp01(x: number): number {
  return Number.isNaN(x) ? 0 : Math.min(1, Math.max(0, x));
}

/** `value / full` clamped to [0,1]. */
export function ratio(value: number, full: number): number {
  return full <= 0 ? 1 : clamp01(value / full);
}

export function round(value: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export function clip(text: string, max = HEADLINE_MAX): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function msSince(iso: string, now: Date): number {
  return now.getTime() - Date.parse(iso);
}

export function minutesSince(iso: string, now: Date): number {
  return msSince(iso, now) / MS_PER_MINUTE;
}

export function daysSince(iso: string, now: Date): number {
  return msSince(iso, now) / MS_PER_DAY;
}

export function dateOnly(iso: string): string {
  return iso.slice(0, 10);
}

export function toolCall(
  tool: string,
  args: Record<string, unknown>,
  effect: NextAction["effect"],
  reason: string
): NextAction {
  return { tool, args, effect, reason };
}

export function issueRef(number: number): string {
  return `#${number}`;
}

export function issueSubject(item: Pick<SnapshotItem, "number" | "title" | "url">): InsightSubject {
  return { kind: "issue", ref: issueRef(item.number), title: item.title, url: item.url };
}

export function prSubject(
  pr: Pick<SnapshotPullRequest, "number" | "title" | "url">
): InsightSubject {
  return { kind: "pr", ref: issueRef(pr.number), title: pr.title, url: pr.url };
}

export function projectSubject(snapshot: ProjectSnapshot): InsightSubject {
  return { kind: "project", ref: snapshot.meta.projectId, title: snapshot.meta.title };
}

export function repoSubject(snapshot: ProjectSnapshot): InsightSubject {
  return { kind: "repo", ref: `${snapshot.meta.repo.owner}/${snapshot.meta.repo.repo}` };
}

export function openBlockers(item: SnapshotItem): number[] {
  return item.blockedBy.filter((b) => b.state === "open").map((b) => b.number);
}

export function isOpen(item: SnapshotItem): boolean {
  return item.state === "open";
}

export function isInProgress(item: SnapshotItem): boolean {
  return isOpen(item) && /progress|doing|started|active/i.test(item.status ?? "");
}

export function isReady(item: SnapshotItem): boolean {
  return isOpen(item) && /^(todo|to do|ready)$/i.test((item.status ?? "").trim());
}

/** An item the agent layer has submitted for review (board status `review`). */
export function isAwaitingReview(item: SnapshotItem): boolean {
  return (
    isOpen(item) && (item.reviewState === "awaiting_review" || /review/i.test(item.status ?? ""))
  );
}

/** The registered reviewer agent a reviewer-side call should name: an idle one first, else any. */
export function reviewerAgentId(snapshot: ProjectSnapshot): string | undefined {
  const reviewers = snapshot.agents.filter((a) => a.role === "reviewer");
  return (reviewers.find((a) => a.status === "idle") ?? reviewers[0])?.id;
}

/** Agent that holds (or is registered as holding) the issue: the board claim, else the registry. */
export function claimHolder(snapshot: ProjectSnapshot, issueNumber: number): string | undefined {
  return (
    snapshot.items.find((i) => i.number === issueNumber)?.claimedBy ??
    snapshot.agents.find((a) => a.currentTaskId === String(issueNumber))?.id
  );
}

/** Confidence discount when the snapshot read hit a hard cap: rates and counts are lower bounds. */
export function itemsCompleteness(snapshot: ProjectSnapshot): number {
  return snapshot.meta.truncation.items ? 0.7 : 1;
}

export function pointsOrUndefined(item: SnapshotItem): number | undefined {
  return item.points ?? item.estimate;
}

/** Highest first, then the first `n`. Stable for equal keys. */
export function topBy<T>(items: readonly T[], key: (item: T) => number, n: number): T[] {
  return [...items].sort((a, b) => key(b) - key(a)).slice(0, Math.max(0, n));
}

export interface InsightDraft {
  type: InsightType;
  subject: InsightSubject;
  /** Score inputs, each in [0,1]: `100 * impact * urgency * confidence`. */
  impact: number;
  urgency: number;
  confidence: number;
  headline: string;
  evidence: InsightEvidence[];
  forecast?: InsightForecast;
  related?: InsightSubject[];
  roles: InsightRole[];
  /** Agents the insight concerns; lets a worker's digest be scoped to the caller. */
  agentIds?: string[];
  /** The choice the insight asks of its reader (exec/pm-facing detectors). */
  decision?: InsightDecision;
  next: NextAction[];
  /** Calls a role gets instead of `next`, for roles whose tool preset cannot send those. */
  nextByRole?: Partial<Record<InsightRole, NextAction[]>>;
}

/** The one place an Insight is assembled: id, family, score and severity are derived, never typed. */
export function buildInsight(draft: InsightDraft, policy: InsightPolicy, now: Date): Insight {
  if (draft.next.length === 0) {
    throw new Error(`detector bug: ${draft.type} insight has no next action`);
  }
  const score = scoreInsight(draft.impact, draft.urgency, draft.confidence);
  return {
    id: insightId(draft.type, draft.subject),
    family: familyOf(draft.type),
    type: draft.type,
    severity: bandForScore(score, policy.bands),
    score,
    headline: clip(draft.headline),
    evidence: draft.evidence.slice(0, 3),
    ...(draft.forecast ? { forecast: draft.forecast } : {}),
    subject: draft.subject,
    relatedSubjects: draft.related ?? [],
    roles: draft.roles,
    ...(draft.agentIds && draft.agentIds.length > 0 ? { agentIds: draft.agentIds } : {}),
    ...(draft.decision ? { decision: draft.decision } : {}),
    next: draft.next,
    ...(draft.nextByRole ? { nextByRole: draft.nextByRole } : {}),
    firstSeenAt: now.toISOString(),
  };
}

/** Whether a task id from the registry is the canonical issue-number string. */
export function taskIssueNumber(taskId: string | undefined): number | undefined {
  return taskId !== undefined && /^\d+$/.test(taskId) && Number(taskId) > 0
    ? Number(taskId)
    : undefined;
}
