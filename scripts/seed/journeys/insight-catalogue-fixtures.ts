import { INSIGHT_TYPES, type InsightType } from "../../../src/domain/insights/types";
import type { Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { gh, githubToken, openPullRequest } from "../runtime/github";
import { pollUntil } from "../runtime/util";
import {
  type AgentHandle,
  act,
  bodyWithCriteria,
  createIssue,
  dataOf,
  ensureLabel,
  handOverForReview,
  listAll,
  rec,
  registerAgent,
  send,
  str,
} from "./support";

const JOURNEY = "insight-catalogue";

/** How an insight type is proven by the seed. */
export type Coverage =
  | { by: "catalogue" }
  | { by: "preventive" }
  /** Cannot be produced on a healthy scratch repo; the reason is concrete. */
  | { by: "skip"; reason: string };

/**
 * One entry per insight type the product defines (`INSIGHT_TYPES`). The type is exhaustive: adding
 * a detector without a row here is a compile error, and `coverageProblems` fails the journey when
 * a `catalogue` entry has no executed row.
 */
export const COVERAGE: Record<InsightType, Coverage> = {
  milestone_at_risk: { by: "catalogue" },
  sprint_off_track: { by: "catalogue" },
  throughput_drop: { by: "catalogue" },
  cycle_time_outlier: { by: "catalogue" },
  wip_overload: { by: "catalogue" },
  blocked_chain: { by: "catalogue" },
  stalled_item: { by: "catalogue" },
  unowned_ready_work: { by: "catalogue" },
  prd_unplanned: { by: "catalogue" },
  dependency_cycle: { by: "catalogue" },
  agent_stale: { by: "catalogue" },
  claim_without_progress: { by: "catalogue" },
  budget_burn_risk: { by: "catalogue" },
  budget_exhausted: { by: "catalogue" },
  agent_blocked: { by: "catalogue" },
  review_pending: { by: "catalogue" },
  review_queue_aging: { by: "preventive" },
  review_submitter_silent: {
    by: "skip",
    reason:
      "needs a submitter whose registry beat is older than its role's stale limit while its task waits in review. The journey only lowers the engineer stale limit (to seconds) for the agent_stale row, which runs last, and by then the one submitted task (the author's) is settled by pr_merged_unsettled: a row needs its own submitter left in review, which no fixture here provides, so the unit detector tests prove it",
  },
  pr_merged_unsettled: { by: "catalogue" },
  pr_ci_red: { by: "catalogue" },
  pr_stale: { by: "catalogue" },
  work_product_failing: { by: "catalogue" },
  rejection_loop: { by: "catalogue" },
  rate_limit_pressure: { by: "catalogue" },
  registry_drift: { by: "catalogue" },
  unpaid_debit_pending: {
    by: "skip",
    reason:
      "token debits are parked in the server's in-process UnpaidDebitLedger only when the registry write of a debit fails; no API call makes that write fail on a healthy scratch repo",
  },
  agent_stale_soon: { by: "preventive" },
  claim_at_risk: { by: "preventive" },
  review_sla_forecast: { by: "preventive" },
  release_unlikely: { by: "preventive" },
  scope_creep: { by: "preventive" },
  single_point_of_failure: { by: "preventive" },
  backlog_unprioritized: { by: "preventive" },
  backlog_unestimated: { by: "preventive" },
  backlog_stale: { by: "catalogue" },
  backlog_orphaned: { by: "preventive" },
};

/** What is wrong with the coverage table, given the types whose catalogue rows ran. Empty: all is covered. */
export function coverageProblems(ranTypes: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  for (const type of INSIGHT_TYPES) {
    if (!(type in COVERAGE)) problems.push(`${type}: no coverage entry`);
  }
  for (const [type, cover] of Object.entries(COVERAGE)) {
    if (!(INSIGHT_TYPES as readonly string[]).includes(type)) {
      problems.push(`${type}: coverage entry for a type the product no longer defines`);
    } else if (cover.by === "catalogue" && !ranTypes.has(type)) {
      problems.push(`${type}: the catalogue has no executed row for it`);
    }
  }
  return problems;
}

/** The skipped types with their reasons, for `j.skip`. */
export function skippedTypes(): Array<{ type: string; reason: string }> {
  return Object.entries(COVERAGE).flatMap(([type, cover]) =>
    cover.by === "skip" ? [{ type, reason: cover.reason }] : []
  );
}

// ---------------------------------------------------------------------------
// Commit statuses (the CI of a scratch repo)
// ---------------------------------------------------------------------------

/**
 * Sets the `seed/ci` commit status on a PR's head: a REST status is what a CI provider posts, and
 * it rolls up into the PR's CI state the insights read. The same context overwrites itself, so a
 * later `success` clears an earlier `failure`.
 */
export async function setCiStatus(
  ctx: SeedContext,
  prNumber: number,
  state: "failure" | "success"
): Promise<void> {
  const token = await githubToken();
  const repoPath = `/repos/${ctx.owner}/${ctx.repo}`;
  const pull = rec(await gh(token, "GET", `${repoPath}/pulls/${prNumber}`), `PR #${prNumber}`);
  const sha = str(rec(pull.head, "PR head").sha, `PR #${prNumber} head sha`);
  await gh(token, "POST", `${repoPath}/statuses/${sha}`, {
    state,
    context: "seed/ci",
    description: state === "failure" ? "Seed: failing CI" : "Seed: passing CI",
  });
}

// ---------------------------------------------------------------------------
// Fixtures of the wave-2 and wave-3 rows
// ---------------------------------------------------------------------------

export interface FixtureIssue {
  number: number;
  nodeId: string;
  title: string;
}

/** What the journey cleans up in `finally`. */
export interface Track {
  issueNumbers: number[];
  held: { agentId: string; taskId: string }[];
  agentIds: string[];
}

export interface Extras {
  /** Issues created and closed within seconds: the baseline of cycle time and throughput. */
  samples: FixtureIssue[];
  /** Two issues that block each other, or why GitHub refused the second edge. */
  cycle: { a: FixtureIssue; b: FixtureIssue } | { refused: string };
  /** An agent holding an issue without a PR, and the issue. */
  claimed: { issue: FixtureIssue; agent: AgentHandle };
  /** The registry holds this claim, the board does not. */
  drift: { issue: FixtureIssue; agent: AgentHandle };
  /** Rejected twice by the reviewer, open again. */
  rework: { issue: FixtureIssue; author: AgentHandle };
  /** An open PR that closes nothing, with failing CI once the row sets it. */
  ciPr: { prNumber: number };
}

/**
 * Builds the fixtures of the catalogue rows added in the second pass, in the catalogue's dedicated
 * project (`projectId`, already holding the Priority and agent fields). Everything is recorded in
 * `track` (and the manifest, for PRs and branches) so the journey's `finally` removes it.
 */
export async function provisionExtras(
  ctx: SeedContext,
  p: {
    projectId: string;
    reviewer: AgentHandle;
    readyNumber: number;
    track: Track;
  }
): Promise<Extras> {
  const { projectId, reviewer, track } = p;
  const lbl = (key: string) => `journey:${JOURNEY}-${key}-${ctx.runId}`;
  const claimLabel = lbl("claim");
  const driftLabel = lbl("drift");
  const reworkLabel = lbl("rework");
  for (const label of [claimLabel, driftLabel, reworkLabel]) {
    await ensureLabel(ctx, label, `Seed journey ${JOURNEY} fixture, run ${ctx.runId}`);
  }

  const mk = async (step: string, title: string, labels: string[]): Promise<FixtureIssue> => {
    const issue = await createIssue(
      ctx,
      JOURNEY,
      step,
      title,
      bodyWithCriteria("Insight catalogue fixture."),
      labels
    );
    track.issueNumbers.push(issue.number);
    return issue;
  };

  // Samples: created and closed back to back, so their cycle time is seconds. They go on the board
  // afterwards (a closed item keeps its board row).
  const samples: FixtureIssue[] = [];
  for (let i = 1; i <= 6; i++) {
    const issue = await mk(`sample-${i}`, `Catalogue closed sample ${i}`, []);
    await act(ctx, "manage_issues", {
      action: "update",
      issueId: String(issue.number),
      status: "closed",
    });
    samples.push(issue);
  }

  const cycA = await mk("cycle-a", "Catalogue cycle A", []);
  const cycB = await mk("cycle-b", "Catalogue cycle B", []);
  const claimIssue = await mk("claim", "Catalogue claimed, no PR", [claimLabel]);
  const driftIssue = await mk("drift", "Catalogue claim drift", [driftLabel]);
  const reworkIssue = await mk("rework", "Catalogue rejected twice", [reworkLabel]);

  // Board membership.
  const onBoard = [...samples, cycA, cycB, claimIssue, driftIssue, reworkIssue];
  const itemIds = new Map<number, string>();
  for (const issue of onBoard) {
    const added = dataOf(
      await act(ctx, "manage_project", {
        action: "add_item",
        projectId,
        contentId: issue.nodeId,
        contentType: "issue",
      }),
      `add_item #${issue.number}`
    );
    const itemId = str(added.id, `item id of #${issue.number}`);
    itemIds.set(issue.number, itemId);
    ctx.manifest.record({
      domain: `journey:${JOURNEY}`,
      kind: "project-item",
      id: itemId,
      number: issue.number,
      nodeId: itemId,
    });
  }
  const wanted = new Set(onBoard.map((i) => i.nodeId));
  await pollUntil(
    "catalogue board lists the second-pass fixtures",
    async () => {
      const { items } = await listAll(ctx, "manage_project", {
        action: "list_items",
        projectId,
        limit: 100,
      });
      return new Set(
        items.flatMap((item) => (typeof item.contentId === "string" ? [item.contentId] : []))
      );
    },
    (seen) => [...wanted].every((n) => seen.has(n)),
    { initialDelayMs: 3_000 }
  );

  // A cycle: A blocked by B, then B blocked by A. GitHub may refuse the closing edge.
  const first = await send(ctx, "manage_issues", {
    action: "add_blocker",
    issueId: String(cycA.number),
    blockingIssueId: String(cycB.number),
  });
  let cycle: Extras["cycle"];
  if (first.isError) {
    cycle = { refused: `${first.code}: ${first.message.slice(0, 200)}` };
  } else {
    const second = await send(ctx, "manage_issues", {
      action: "add_blocker",
      issueId: String(cycB.number),
      blockingIssueId: String(cycA.number),
    });
    cycle = second.isError
      ? { refused: `${second.code}: ${second.message.slice(0, 200)}` }
      : { a: cycA, b: cycB };
  }

  // Agents.
  const claimer = await registerAgent(ctx, JOURNEY, "claimer", "engineer");
  const drifter = await registerAgent(ctx, JOURNEY, "drifter", "engineer");
  const reworker = await registerAgent(ctx, JOURNEY, "reworker", "engineer");
  track.agentIds.push(claimer.agentId, drifter.agentId, reworker.agentId);

  const checkout = async (agent: AgentHandle, issue: FixtureIssue, extra: Json = {}) => {
    const claim = dataOf(
      await act(ctx, "agent_work", {
        action: "checkout_task",
        agentId: agent.agentId,
        projectId,
        ...extra,
      }),
      `checkout #${issue.number}`
    );
    if (claim.issueNumber !== issue.number) {
      throw new Error(
        `${agent.name} claimed #${String(claim.issueNumber)}, expected #${issue.number}`
      );
    }
    if (!track.held.some((h) => h.agentId === agent.agentId && h.taskId === String(issue.number))) {
      track.held.push({ agentId: agent.agentId, taskId: String(issue.number) });
    }
  };

  // Claimed, no PR, no progress.
  await checkout(claimer, claimIssue, { labels: [claimLabel], strategy: "oldest_first" });

  // Drift: the registry keeps the claim, the board loses it.
  await checkout(drifter, driftIssue, { labels: [driftLabel], strategy: "oldest_first" });
  const { items: fields } = await listAll(ctx, "manage_project", {
    action: "list_fields",
    projectId,
    view: "detail",
  });
  const claimedByField = fields.find((f) => f.name === "agent_claimed_by");
  if (!claimedByField || typeof claimedByField.id !== "string") {
    throw new Error(
      `the catalogue project has no agent_claimed_by field; fields: ${fields.map((f) => String(f.name)).join(", ")}`
    );
  }
  await act(ctx, "manage_project", {
    action: "clear_field_value",
    projectId,
    itemId: itemIds.get(driftIssue.number),
    fieldId: claimedByField.id,
  });

  // Rework twice: submit with a PR, the reviewer rejects, the author takes it back, again.
  const reworkClaim = { labels: [reworkLabel], strategy: "oldest_first" };
  await checkout(reworker, reworkIssue, reworkClaim);
  const pr = await openPullRequest(ctx, JOURNEY, reworkIssue.number, "rework");
  for (const round of [1, 2]) {
    await handOverForReview(ctx, reworker, reworkIssue.number, {
      prNumber: pr.prNumber,
      branch: pr.branch,
    });
    await act(ctx, "agent_work", {
      action: "reject_task",
      reviewerId: reviewer.agentId,
      taskId: String(reworkIssue.number),
      feedback: `Seed rejection ${round}: the limits test does not cover the over-limit case`,
    });
    if (round === 1) await checkout(reworker, reworkIssue, { issueNumber: reworkIssue.number });
  }

  // An open PR that references no issue: CI is its own concern.
  const ci = await openPullRequest(ctx, JOURNEY, p.readyNumber, "ci", { closes: false });

  return {
    samples,
    cycle,
    claimed: { issue: claimIssue, agent: claimer },
    drift: { issue: driftIssue, agent: drifter },
    rework: { issue: reworkIssue, author: reworker },
    ciPr: { prNumber: ci.prNumber },
  };
}
