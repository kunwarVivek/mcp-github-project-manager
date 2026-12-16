import { buildPrdFunnel, type PrdFunnelBrief, prdStage } from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import type { SnapshotItem } from "../../domain/insights/snapshot";
import { countOf } from "../../domain/text";
import { notReadyReason, snapshotCaveats } from "./helpers";
import { envelope, LIST_CAP } from "./shared";
import type { BriefDeps } from "./types";

/**
 * Where each open PRD stands: no tasks yet (drafted), tasks as issues but untouched
 * (materialized), work started or finished (in progress), all closed (done). Tasks are the
 * PRD's sub-issues, else the issues that say "Part of PRD #N"; their open/closed split comes
 * from the ones on the board.
 */
export async function prdFunnel(deps: BriefDeps, projectId: string): Promise<PrdFunnelBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const caveats = snapshotCaveats(snapshot);
  const nextActions: NextAction[] = [];

  if (snapshot.prds === undefined) {
    caveats.push("PRD issues were not read, so no funnel can be built.");
    return { ...envelope(snapshot, now, caveats, nextActions), prds: [] };
  }
  caveats.push(
    "Only open PRD issues are listed. The `tasks_generated` stage (a stored task list with no issues yet) is not visible from the snapshot: such a PRD shows as `drafted`."
  );

  const children = new Map<number, SnapshotItem[]>();
  for (const item of snapshot.items) {
    if (item.parentNumber === undefined) continue;
    children.set(item.parentNumber, [...(children.get(item.parentNumber) ?? []), item]);
  }

  let partial = 0;
  const prds = snapshot.prds.map((prd) => {
    const board = children.get(prd.number) ?? [];
    const reported = prd.subIssueCount > 0 ? prd.subIssueCount : prd.referencingIssueCount;
    const total = Math.max(reported, board.length);
    const closed = board.filter((i) => i.state === "closed").length;
    if (board.length < total) partial++;
    return {
      number: prd.number,
      title: prd.title,
      stage: prdStage({
        tasksGenerated: false,
        tasks: { total, open: total - closed, closed },
        anyStarted: board.some((i) => {
          const reason = notReadyReason(i);
          return i.state === "open" && reason !== undefined && reason !== "blocked";
        }),
      }),
      tasks: { total, open: total - closed, closed },
    };
  });
  if (partial > 0) {
    caveats.push(
      `${countOf(partial, "PRD")} ${partial === 1 ? "has" : "have"} tasks that are not on the board snapshot; those count as open.`
    );
  }

  const funnel = buildPrdFunnel(prds);
  for (const prd of funnel.prds.filter((p) => p.stage === "drafted").slice(0, LIST_CAP)) {
    nextActions.push({
      tool: "manage_issues",
      args: { action: "get", issueId: String(prd.number) },
      effect: "read",
      reason: `PRD #${prd.number} has no tasks yet; read it, then break it down.`,
    });
  }
  return { ...envelope(snapshot, now, caveats, nextActions), ...funnel };
}
