import {
  type BriefDecision,
  buildStandup,
  type IssueRef,
  type StandupBrief,
} from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import { type DailyDigest, dayOf, orderedSeries } from "../../domain/history";
import {
  type ProjectSnapshot,
  reviewWaitingSince,
  type SnapshotItem,
} from "../../domain/insights/snapshot";
import { countOf } from "../../domain/text";
import { hasOpenBlocker, isInReview, MS_PER_DAY, snapshotCaveats } from "./helpers";
import { envelope, hoursSince, LIST_CAP, refOfItem, refOfPr } from "./shared";
import type { BriefDeps } from "./types";

const HISTORY_DAYS = 14;
/** Entries listed per section; the rest are counted in the caveats. */
const SECTION_CAP = 25;
const BLOCKED_STATUS = /blocked/i;

/**
 * What changed since the previous recorded day: work shipped, work newly blocked, risks that
 * appeared or cleared (insight ids of today's digest against the previous one), what waits for
 * review and for how long, and the decisions a PM must make. Without a previous day the window
 * is the last 24 hours and risks are not compared.
 */
export async function standup(deps: BriefDeps, projectId: string): Promise<StandupBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const caveats = snapshotCaveats(snapshot);
  const series = await readSeries(deps, projectId, caveats);
  const today = dayOf(now);
  const previous = [...series].reverse().find((d) => d.day < today);
  const current = series.find((d) => d.day === today);

  let since: string;
  if (previous !== undefined) {
    since = previous.generatedAt;
  } else {
    since = new Date(now.getTime() - MS_PER_DAY).toISOString();
    if (deps.history !== undefined && series.length === 0) {
      caveats.push("No earlier day is recorded, so the window is the last 24 hours.");
    } else if (deps.history !== undefined) {
      caveats.push("Only today is recorded, so the window is the last 24 hours.");
    } else {
      caveats.push("History is not available, so the window is the last 24 hours.");
    }
  }
  const sinceMs = Date.parse(since);

  const capped = (name: string, refs: IssueRef[]): IssueRef[] => {
    if (refs.length > SECTION_CAP) {
      caveats.push(`${name}: ${SECTION_CAP} of ${refs.length} are listed.`);
    }
    return refs.slice(0, SECTION_CAP);
  };

  const shipped = snapshot.items
    .filter(
      (i) => i.state === "closed" && i.closedAt !== undefined && Date.parse(i.closedAt) >= sinceMs
    )
    .sort((a, b) => Date.parse(b.closedAt as string) - Date.parse(a.closedAt as string))
    .map(refOfItem);

  const blockedNow = snapshot.items.filter((i) => i.state === "open" && isBlocked(i));
  const newlyBlocked = blockedNow
    .filter((i) => Date.parse(i.statusEnteredAt ?? i.updatedAt) >= sinceMs)
    .map(refOfItem);
  if (blockedNow.some((i) => i.statusEnteredAt === undefined)) {
    caveats.push(
      "Items without a `Status Entered At` stamp count as newly blocked when they were updated in the window; an old blocker that got a comment is listed too."
    );
  }

  const inReview = snapshot.items
    .filter((i) => i.state === "open" && isInReview(i))
    .sort((a, b) => Date.parse(reviewWaitingSince(a)) - Date.parse(reviewWaitingSince(b)))
    .map((i) => ({
      ...refOfItem(i),
      title: `${i.title} (in review ${hoursSince(reviewWaitingSince(i), now)}h)`,
    }));

  const risks = riskChanges(deps, snapshot, previous, current, caveats);

  const decisionsNeeded = await readDecisions(deps, projectId, caveats);
  const nextActions: NextAction[] = [];
  if (decisionsNeeded.length > 0 || risks.newRisks.length > 0) {
    nextActions.push({
      tool: "insights",
      args: { action: "list", role: "pm", projectId },
      effect: "read",
      reason: `${countOf(decisionsNeeded.length, "decision")} and ${countOf(risks.newRisks.length, "new risk")} to review.`,
    });
  }
  if (newlyBlocked[0] !== undefined) {
    nextActions.push({
      tool: "manage_issues",
      args: { action: "get", issueId: String(newlyBlocked[0].number) },
      effect: "read",
      reason: `${countOf(newlyBlocked.length, "item")} became blocked; start with the first.`,
    });
  }

  const body = buildStandup({
    since,
    shipped: capped("Shipped", shipped),
    newlyBlocked: capped("Newly blocked", newlyBlocked),
    newRisks: capped("New risks", risks.newRisks),
    resolvedRisks: capped("Resolved risks", risks.resolvedRisks),
    inReview: capped("In review", inReview),
    decisionsNeeded,
  });
  return { ...envelope(snapshot, now, caveats, nextActions.slice(0, LIST_CAP)), ...body };
}

async function readSeries(
  deps: BriefDeps,
  projectId: string,
  caveats: string[]
): Promise<DailyDigest[]> {
  if (deps.history === undefined) return [];
  try {
    return orderedSeries(await deps.history.series(projectId, HISTORY_DAYS));
  } catch (error) {
    caveats.push(
      `History could not be read: ${error instanceof Error ? error.message : String(error)}`
    );
    return [];
  }
}

async function readDecisions(
  deps: BriefDeps,
  projectId: string,
  caveats: string[]
): Promise<BriefDecision[]> {
  if (deps.insights === undefined) {
    caveats.push("Insights are not available, so pending decisions are not listed.");
    return [];
  }
  try {
    const digest = await deps.insights.list({ projectId, role: "pm", limit: 20 });
    return digest.items.flatMap((i) => (i.decision === undefined ? [] : [i.decision]));
  } catch (error) {
    caveats.push(
      `Pending decisions could not be read: ${error instanceof Error ? error.message : String(error)}`
    );
    return [];
  }
}

function isBlocked(item: SnapshotItem): boolean {
  return (
    hasOpenBlocker(item) || item.agentStatus === "blocked" || BLOCKED_STATUS.test(item.status ?? "")
  );
}

/**
 * Insight ids in today's digest but not the previous one are new; the reverse, resolved. An id
 * is `type:kind:ref`: only issue and pull request subjects can be shown as a task, the rest are
 * counted in the caveats.
 */
function riskChanges(
  deps: BriefDeps,
  snapshot: ProjectSnapshot,
  previous: DailyDigest | undefined,
  current: DailyDigest | undefined,
  caveats: string[]
): { newRisks: IssueRef[]; resolvedRisks: IssueRef[] } {
  if (previous === undefined) return { newRisks: [], resolvedRisks: [] };
  if (current === undefined) {
    caveats.push(
      deps.history === undefined
        ? "Risk changes need history."
        : "Today has no recorded digest yet, so risk changes since the previous day are not reported."
    );
    return { newRisks: [], resolvedRisks: [] };
  }
  const before = new Set(previous.insights.map((i) => i.id));
  const after = new Set(current.insights.map((i) => i.id));
  const items = new Map(snapshot.items.map((i) => [i.number, i]));
  const prs = new Map(snapshot.pullRequests.map((p) => [p.number, p]));
  let unlisted = 0;
  const resolve = (ids: string[]): IssueRef[] => {
    const refs: IssueRef[] = [];
    for (const id of ids) {
      const [type, kind, ...rest] = id.split(":");
      const number = Number(rest.join(":").split("#").pop());
      let found: IssueRef | undefined;
      if (Number.isInteger(number)) {
        const item = kind === "issue" ? items.get(number) : undefined;
        const pr = kind === "pr" ? prs.get(number) : undefined;
        if (item !== undefined) found = refOfItem(item);
        else if (pr !== undefined) found = refOfPr(pr);
      }
      if (found === undefined) unlisted++;
      else refs.push({ ...found, title: `[${type}] ${found.title}` });
    }
    return refs;
  };
  const newRisks = resolve([...after].filter((id) => !before.has(id)));
  const resolvedRisks = resolve([...before].filter((id) => !after.has(id)));
  if (unlisted > 0) {
    caveats.push(
      `${countOf(unlisted, "risk")} concern an agent, milestone, sprint or the project (or an issue outside the snapshot) and ${unlisted === 1 ? "is" : "are"} not listed as tasks.`
    );
  }
  return { newRisks, resolvedRisks };
}
