import type { ReviewQueueItem } from "../../../src/domain/briefs/types";
import type { Tone } from "./briefs";
import { formatMinutes, pluralize } from "./format";

/** Share of the SLA after which a wait counts as nearing it. */
export const NEARING_FRACTION = 0.75;

export type SlaBand = "over" | "nearing" | "within";

export function slaBand(
  item: Pick<ReviewQueueItem, "waitMinutes" | "slaMinutes" | "overSla">
): SlaBand {
  if (item.overSla) return "over";
  return item.waitMinutes >= item.slaMinutes * NEARING_FRACTION ? "nearing" : "within";
}

export interface ReviewRowModel {
  taskId: number;
  number: number;
  title: string;
  band: SlaBand;
  /** Wait as a share of the SLA; above 1 is over it. */
  slaShare: number;
  waiting: string;
  /** "Over the SLA by 3 h" / "5 h left on the SLA". */
  slaText: string;
  submittedBy?: string;
  reworkCount: number;
  pr?: {
    number: number;
    url: string;
    mergeable: boolean;
    blockers: Array<{ code: string; reason: string }>;
  };
}

/** The queue ordered by closeness to the SLA (longest wait first); each row carries its own rework and merge blockers. */
export function reviewRows(items: readonly ReviewQueueItem[]): ReviewRowModel[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort(
      (a, b) =>
        b.item.waitMinutes / b.item.slaMinutes - a.item.waitMinutes / a.item.slaMinutes ||
        a.index - b.index
    )
    .map(({ item }) => {
      const left = item.slaMinutes - item.waitMinutes;
      return {
        taskId: item.task.number,
        number: item.task.number,
        title: item.task.title,
        band: slaBand(item),
        slaShare: item.waitMinutes / item.slaMinutes,
        waiting: formatMinutes(item.waitMinutes),
        slaText:
          left < 0
            ? `Over the SLA by ${formatMinutes(-left)}`
            : `${formatMinutes(left)} left on the SLA`,
        submittedBy: item.submitter,
        reworkCount: item.reworkCount,
        pr: item.pr,
      };
    });
}

export const BAND_VIEW: Record<SlaBand, { title: string; note: string }> = {
  over: { title: "Over the SLA", note: "Waiting longer than the review SLA allows." },
  nearing: { title: "Nearing the SLA", note: "Will breach soon if nobody picks them up." },
  within: { title: "Within the SLA", note: "Waiting, but not yet at risk." },
};

export interface ReviewVerdict {
  tone: Tone;
  label: string;
  headline: string;
  first?: ReviewRowModel;
}

/**
 * The verdict for the whole queue. `total` and `overSla` count every waiting task; `rows` are
 * only the loaded ones, so the headline never claims more than it was told.
 */
export function reviewVerdict(
  rows: readonly ReviewRowModel[],
  queue: { total: number; overSla: number; slaMinutes: number }
): ReviewVerdict {
  const first = rows[0];
  if (queue.total === 0 || first === undefined) {
    return { tone: "good", label: "Queue empty", headline: "Nothing is waiting for review." };
  }
  const sla = formatMinutes(queue.slaMinutes);
  const nearing = rows.filter((r) => r.band === "nearing").length;
  if (queue.overSla > 0) {
    return {
      tone: "bad",
      label: "Over SLA",
      headline: `${pluralize(queue.overSla, "review")} over the ${sla} SLA. Start with #${first.number}.`,
      first,
    };
  }
  if (nearing > 0) {
    return {
      tone: "warn",
      label: "Nearing SLA",
      headline: `${pluralize(nearing, "review")} will breach the ${sla} SLA soon. Start with #${first.number}.`,
      first,
    };
  }
  return {
    tone: "good",
    label: "Within SLA",
    headline: `${pluralize(queue.total, "review")} waiting, all within the ${sla} SLA.`,
    first,
  };
}
