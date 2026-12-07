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
        "read",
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
  return [
    buildInsight(
      {
        type: "unpaid_debit_pending",
        subject: projectSubject(snapshot),
        impact: 0.5 + 0.5 * ratio(count, 10),
        urgency: 0.5,
        confidence: 0.9,
        headline: `${count} token debit${count === 1 ? "" : "s"} not yet written to agent budgets`,
        evidence: [{ metric: "unpaid_debits", value: count, threshold: 0 }],
        roles: ["orchestrator", "em"],
        next: [
          toolCall(
            "agent_manage",
            { action: "list" },
            "read",
            "Identify agents whose next checkout_task will settle their pending debits"
          ),
        ],
      },
      policy,
      now
    ),
  ];
};
