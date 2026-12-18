import type { Detector } from "./policy";
import {
  buildInsight,
  clamp01,
  issueRef,
  issueSubject,
  projectSubject,
  ratio,
  repoSubject,
  taskIssueNumber,
  toolCall,
  topBy,
} from "./support";

/** The GraphQL budget is nearly spent: every read and write slows or fails until reset. */
export const detectRateLimitPressure: Detector = (snapshot, policy, now) => {
  const { rateLimitRemaining: remaining, rateLimitLimit: limit, rateLimitResetAt } = snapshot.meta;
  if (remaining === undefined || limit === undefined) return [];
  const floor = limit * policy.thresholds.rateLimitLowFraction;
  if (remaining > floor) return [];
  return [
    buildInsight(
      {
        type: "rate_limit_pressure",
        subject: repoSubject(snapshot),
        impact: 0.7,
        urgency: 1 - 0.5 * clamp01(remaining / floor),
        confidence: 0.95,
        headline: `GitHub GraphQL budget low: ${remaining} of ${limit} points left`,
        evidence: [
          { metric: "graphql_remaining", value: remaining, threshold: Math.floor(floor) },
          ...(rateLimitResetAt ? [{ metric: "resets_at", value: rateLimitResetAt }] : []),
        ],
        roles: ["em", "orchestrator"],
        next: [
          toolCall(
            "system",
            { action: "health_check" },
            "read",
            "Check API health and rate-limit state before issuing more calls"
          ),
        ],
      },
      policy,
      now
    ),
  ];
};

/** Registry and board disagree about who holds a claim (or the registry cannot be read). */
export const detectRegistryDrift: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  if (snapshot.platform.registryError) {
    return [
      buildInsight(
        {
          type: "registry_drift",
          subject: repoSubject(snapshot),
          impact: 0.8,
          urgency: 0.8,
          confidence: 0.9,
          headline: "Agent registry unreadable: agent insights are incomplete",
          evidence: [
            { metric: "registry_error", value: snapshot.platform.registryError.slice(0, 200) },
          ],
          roles: ["orchestrator", "em"],
          next: [
            toolCall(
              "agent_manage",
              { action: "list" },
              "read",
              "Retry reading the registry and see the error"
            ),
          ],
        },
        policy,
        now
      ),
    ];
  }

  const { registryClaims, boardClaims } = snapshot.platform.claimDrift;
  const board = new Map(boardClaims.map((c) => [c.number, c.claimedBy]));
  const holders = new Map<string, string[]>();
  for (const claim of registryClaims) {
    holders.set(claim.taskId, [...(holders.get(claim.taskId) ?? []), claim.agentId]);
  }

  interface Drift {
    ref: string;
    number?: number;
    registryHolder: string;
    boardHolder: string;
    registryAgentId?: string;
    taskId: string;
    reason: string;
  }
  const drifts: Drift[] = [];

  for (const [taskId, agentIds] of holders) {
    const number = taskIssueNumber(taskId);
    if (number === undefined) {
      drifts.push({
        ref: taskId,
        registryHolder: agentIds.join(","),
        boardHolder: "n/a",
        registryAgentId: agentIds[0],
        taskId,
        reason: `holds non-canonical task id "${taskId}"`,
      });
      continue;
    }
    const boardHolder = board.get(number);
    if (boardHolder === undefined || !agentIds.includes(boardHolder)) {
      drifts.push({
        ref: issueRef(number),
        number,
        registryHolder: agentIds.join(","),
        boardHolder: boardHolder ?? "none",
        registryAgentId: agentIds[0],
        taskId,
        reason:
          boardHolder === undefined
            ? `registry says ${agentIds.join(",")} holds it; board shows no claim`
            : `registry says ${agentIds.join(",")}; board says ${boardHolder}`,
      });
    }
  }
  for (const [number, claimedBy] of board) {
    if (!holders.has(String(number))) {
      drifts.push({
        ref: issueRef(number),
        number,
        registryHolder: "none",
        boardHolder: claimedBy,
        taskId: String(number),
        reason: `board says ${claimedBy} holds it; registry has no holder`,
      });
    }
  }

  const itemByNumber = new Map(snapshot.items.map((i) => [i.number, i]));
  return topBy(drifts, () => 0, t.maxInsightsPerType).map((d) => {
    const item = d.number === undefined ? undefined : itemByNumber.get(d.number);
    const next = [
      toolCall(
        "agent_manage",
        {
          action: "cleanup_registry",
          staleAfterMinutes: policy.stale.defaultMinutes,
          dryRun: true,
        },
        "destructive",
        "Preview registry cleanup (dry run)"
      ),
    ];
    if (d.registryAgentId !== undefined) {
      next.push(
        toolCall(
          "agent_work",
          {
            action: "release_task",
            agentId: d.registryAgentId,
            taskId: d.taskId,
            reason: "Registry/board claim drift",
          },
          "write",
          "Release the registry claim so the board becomes the single truth"
        )
      );
    } else if (d.number !== undefined && d.registryHolder === "none") {
      // The board holds an issue no registered agent holds: an orphan claim
      // that only release_claim can free (it refuses a claim a live agent holds).
      next.push(
        toolCall(
          "agent_manage",
          { action: "release_claim", taskId: d.taskId, dryRun: true },
          "destructive",
          "Preview freeing the orphan board claim (dry run)"
        ),
        toolCall(
          "agent_manage",
          { action: "release_claim", taskId: d.taskId },
          "destructive",
          "Free the orphan board claim so the issue returns to the pool"
        )
      );
    }
    return buildInsight(
      {
        type: "registry_drift",
        subject: item
          ? issueSubject(item)
          : { kind: d.number === undefined ? "agent" : "issue", ref: d.ref },
        impact: 0.6,
        urgency: 0.6,
        confidence: 0.9,
        headline: `Claim drift on ${d.ref}: ${d.reason}`,
        evidence: [
          { metric: "registry_holder", value: d.registryHolder },
          { metric: "board_holder", value: d.boardHolder },
        ],
        roles: ["orchestrator", "em"],
        next,
      },
      policy,
      now
    );
  });
};

/** Token debits that failed to persist: budgets understate spend until the next checkout settles them. */
export const detectUnpaidDebitPending: Detector = (snapshot, policy, now) => {
  const count = snapshot.platform.unpaidDebitCount;
  if (count === undefined || count <= 0) return [];
  // The agent whose next checkout settles the debits is the one that spent the tokens;
  // the budget they are owed to is its owner's (a subagent debits its root).
  const [debtor] = [...(snapshot.platform.unpaidDebits ?? [])].sort(
    (a, b) => b.tokens - a.tokens || a.agentId.localeCompare(b.agentId)
  );
  const owner = debtor === undefined ? undefined : (debtor.budgetOwnerId ?? debtor.agentId);
  const next =
    debtor === undefined || owner === undefined
      ? [
          toolCall(
            "agent_manage",
            { action: "list" },
            "read",
            "Identify agents whose next checkout_task will settle their pending debits"
          ),
        ]
      : [
          toolCall(
            "agent_manage",
            { action: "get_budget", agentId: owner },
            "read",
            `See the budget of ${owner}, which ${debtor.agentId}'s ${debtor.tokens} unwritten tokens are owed to`
          ),
          toolCall(
            "agent_work",
            {
              action: "checkout_task",
              agentId: debtor.agentId,
              projectId: snapshot.meta.projectId,
            },
            "write",
            `${debtor.agentId}'s next checkout settles its pending debits (it also claims that agent's next task)`
          ),
        ];
  return [
    buildInsight(
      {
        type: "unpaid_debit_pending",
        subject: projectSubject(snapshot),
        impact: 0.5 + 0.5 * ratio(count, 10),
        urgency: 0.5,
        confidence: 0.9,
        headline:
          owner === undefined
            ? `${count} token debit${count === 1 ? "" : "s"} not yet written to agent budgets`
            : `${count} token debit${count === 1 ? "" : "s"} unwritten; ${owner}'s budget understates spend`,
        evidence: [
          { metric: "unpaid_debits", value: count, threshold: 0 },
          ...(owner === undefined ? [] : [{ metric: "budget_owner", value: owner }]),
        ],
        roles: ["orchestrator", "em"],
        next,
      },
      policy,
      now
    ),
  ];
};
