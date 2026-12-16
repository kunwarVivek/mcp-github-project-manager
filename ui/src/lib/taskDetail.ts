import type { DashboardTask } from "../../../src/domain/dashboard/api";
import { type ActivityEntry, submissionEntries } from "./agentDetail";
import type { Tone } from "./briefs";
import { formatRelative, humanize, pluralize } from "./format";

const FINISHED: ReadonlySet<string> = new Set(["closed", "completed", "archived"]);

export interface CheckModel {
  label: string;
  tone: Tone;
  detail: string;
}

/** The submission's test results as one verdict; no results is "not reported", never "passing". */
export function checkState(
  results: DashboardTask["workProducts"][number]["testResults"]
): CheckModel {
  if (results === undefined) {
    return {
      label: "No test results reported",
      tone: "neutral",
      detail: "The submission carried none.",
    };
  }
  const parts = [`${results.passed} passed`, `${results.failed} failed`];
  if (results.skipped > 0) parts.push(`${results.skipped} skipped`);
  if (results.coverage !== undefined) parts.push(`${Math.round(results.coverage)}% coverage`);
  return {
    label:
      results.failed > 0 ? "Tests failing" : results.total === 0 ? "No tests ran" : "Tests passing",
    tone: results.failed > 0 ? "bad" : results.total === 0 ? "warn" : "good",
    detail: parts.join(", "),
  };
}

export interface TaskModel {
  statusLabel: string;
  updated: string;
  /** "In progress since 2 d ago", or why the age is unknown. */
  statusAge: string;
  /** The claim holder, or why nobody holds it. */
  owner:
    | { kind: "agent"; agentId: string; name: string; status: string }
    | { kind: "none"; text: string };
  assignees: string[];
  blockedBy: number[];
  blocking: number[];
  /** The one-line answer a reader needs first. */
  verdict: { label: string; tone: Tone; reason: string };
  latest?: {
    submitted: string;
    prNumber?: number;
    prUrl?: string;
    branch?: string;
    noPrReason?: string;
    checks: CheckModel;
  };
  history: ActivityEntry[];
}

/** Rejections with the reviewer's feedback; an approval leaves no record, so it never appears here. */
function reviewEntries(reviews: DashboardTask["reviews"]): ActivityEntry[] {
  return reviews.map((r, index) => ({
    id: `review:${index}:${r.at}`,
    at: r.at,
    title: r.reviewer === undefined ? "Rejected by a reviewer" : `Rejected by ${r.reviewer}`,
    detail: r.feedback,
    tone: "bad" as const,
  }));
}

export const REVIEW_HISTORY_NOTE =
  "Only rejections are recorded, with the reviewer's feedback. An approval leaves no record beyond the issue closing.";

export function taskModel(detail: DashboardTask, now: Date): TaskModel {
  const { task, claim, workProducts } = detail;
  const latest = workProducts[0];
  const blocked = task.blockedBy.length > 0;
  const verdict = blocked
    ? {
        label: "Blocked",
        tone: "bad" as const,
        reason: `Waiting on ${pluralize(task.blockedBy.length, "issue")}: ${task.blockedBy.map((n) => `#${n}`).join(", ")}.`,
      }
    : claim === null
      ? {
          label: "Unclaimed",
          tone: "warn" as const,
          reason: FINISHED.has(String(task.status))
            ? "Nobody holds it; it is finished."
            : "Nobody holds it; an agent can check it out.",
        }
      : {
          label: `Held by ${claim.name}`,
          tone: "good" as const,
          reason: `${humanize(claim.status)}.`,
        };
  return {
    statusLabel: humanize(task.status),
    updated: formatRelative(task.updatedAt, now),
    statusAge:
      detail.statusEnteredAt === undefined
        ? "Time in this status is unknown: the board never stamped it."
        : `${humanize(task.status)} since ${formatRelative(detail.statusEnteredAt, now)}.`,
    owner:
      claim === null
        ? { kind: "none", text: "No agent holds this task." }
        : {
            kind: "agent",
            agentId: claim.agentId,
            name: claim.name,
            status: humanize(claim.status),
          },
    assignees: task.assignees,
    blockedBy: task.blockedBy,
    blocking: task.blocking,
    verdict,
    latest:
      latest === undefined
        ? undefined
        : {
            submitted: formatRelative(latest.submittedAt, now),
            prNumber: latest.prNumber,
            prUrl: latest.prUrl,
            branch: latest.branch,
            noPrReason: latest.noPrReason,
            checks: checkState(latest.testResults),
          },
    history: [...submissionEntries(workProducts), ...reviewEntries(detail.reviews)].sort(
      (a, b) => Date.parse(b.at) - Date.parse(a.at)
    ),
  };
}
