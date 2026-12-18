import type { Agent } from "../../domain/agent-orchestration-types";
import { isOrphanClaim, type Refusal } from "../../domain/claim-state-machine";
import {
  type ClaimAcquisition,
  type ClaimsDocument,
  type IssueClaim,
  IssueClaimStore,
} from "./IssueClaimStore";

/**
 * The pure halves of the atomic claim + agent commits.
 *
 * `AgentStore` runs them inside `commitRegistryFiles` (one Git commit over `claims.json` and
 * `registry.json`); test doubles run them over in-memory state, so the real store and its fake
 * cannot disagree about what a claim transition means.
 *
 * Each function mutates `claims` / `agents` in place and is a pure function of its arguments:
 * the commit retries it on the fresh state after every lost compare-and-swap.
 */

/** A claim acquisition that the agent's fresh record refused (nothing was written). */
export interface ClaimRefused {
  acquired: false;
  refused: Refusal;
}

/** The outcome of an atomic acquisition. */
export type AtomicAcquisition = ClaimAcquisition | ClaimRefused;

/** Returned by an agent mutator to refuse the transition: the commit then changes nothing. */
export interface Refuse {
  refuse: Refusal;
}

function isRefuse(value: Agent | Refuse): value is Refuse {
  return "refuse" in value;
}

/**
 * Take an issue for an agent AND record it as the agent's task.
 *
 * `mutateAgent` sees the agent as stored now and may refuse (a task already held, a budget
 * that ran out since the gate): then neither file changes. A claim held by an agent that no
 * longer holds it (deregistered, or pointing at another task) is taken over: claim and pointer
 * are one commit, so such a claim is an orphan by construction.
 *
 * `maybeLanded` (a replay after GitHub answered an earlier attempt of this commit with an error)
 * recognises that attempt's own landing: a claim record that is exactly `claim` (same holder, same
 * `claimedAt`, which every acquisition stamps afresh) means the commit applied, and the pointer
 * with it. `mutateAgent` is then not asked again: its guard ("still in review", "no task yet")
 * would read the agent's new state as a rival's and refuse the acquisition it just made.
 *
 * @throws via `onMissingAgent` when `claim.agentId` is not registered.
 */
export function applyAtomicAcquire(
  claims: ClaimsDocument,
  agents: Agent[],
  claim: IssueClaim,
  mutateAgent: (fresh: Agent) => Agent | Refuse,
  onMissingAgent: () => never,
  maybeLanded = false
): AtomicAcquisition {
  const idx = agents.findIndex((a) => a.id === claim.agentId);
  const current = agents[idx];
  if (!current) return onMissingAgent();

  if (maybeLanded) {
    const held = claims.claims[String(claim.issueNumber)];
    if (held?.agentId === claim.agentId && held.claimedAt === claim.claimedAt) {
      return { acquired: true, claim };
    }
  }

  const mutated = mutateAgent(structuredClone(current));
  if (isRefuse(mutated)) return { acquired: false, refused: mutated.refuse };

  const holder = claims.claims[String(claim.issueNumber)]?.agentId;
  const holderRecord = holder === undefined ? undefined : agents.find((a) => a.id === holder);
  const orphaned = holder !== undefined && isOrphanClaim(claim, holderRecord);
  const outcome = IssueClaimStore.applyAcquire(claims, claim, orphaned);
  if (outcome.acquired) agents[idx] = mutated;
  return outcome;
}

/** The outcome of ending a claim. */
export interface ClaimEnd {
  /** `false`: the agent mutator refused, nothing was written. */
  ended: boolean;
  /** The claim that was dropped, if one was held by `holders`. */
  claim?: IssueClaim;
  /**
   * What the end changed on each agent record, by id: only the keys whose value differs between the
   * record read and the record written (`undefined`: the key was dropped). A replay that has no
   * commit evidence compares just these (see {@link applyAtomicEnd}).
   */
  changes?: ReadonlyArray<{ id: string; values: Readonly<Record<string, unknown>> }>;
}

/**
 * Drop an issue claim (only when one of `holders` holds it) AND update the records of
 * `agentIds` (the ending agent, or every agent a verdict releases). An agent that is no
 * longer registered is skipped. `mutateAgent` returning `undefined` for any agent refuses
 * the whole transition (a guard on the fresh record failed): nothing is written.
 *
 * `earlier` (a replay after GitHub answered an earlier attempt of this commit with an error) is
 * that attempt's `ClaimEnd`. When `mutateAgent` refuses, the replay answers `earlier` if its
 * landing is shown and no claim on the issue is held by one of `holders` any more. The guard would
 * otherwise read the end's own result as a rival's verdict and refuse an end that is already done.
 * The landing is shown by commit evidence (`landed`, see `commitRegistryFiles`): `true` answers
 * `earlier`, `false` refuses, since a rival's verdict can write exactly the records the end would
 * have. Without evidence (`undefined`) the state decides, on the keys the end changed only, so a
 * heartbeat or a debit that touched another key of a party does not hide the landing.
 */
export function applyAtomicEnd(
  claims: ClaimsDocument,
  agents: Agent[],
  issueNumber: number,
  holders: readonly string[],
  agentIds: readonly string[],
  mutateAgent: (fresh: Agent, held: IssueClaim | undefined) => Agent | undefined,
  earlier?: ClaimEnd,
  landed?: boolean
): ClaimEnd {
  const held = claims.claims[String(issueNumber)];
  const updates: Array<{ idx: number; next: Agent }> = [];
  const before = new Map<string, Agent>();
  for (const agentId of agentIds) {
    const idx = agents.findIndex((a) => a.id === agentId);
    const current = agents[idx];
    if (!current) continue;
    const next = mutateAgent(structuredClone(current), held);
    before.set(agentId, structuredClone(current));
    if (next === undefined)
      return landedEnd(claims, agents, issueNumber, holders, agentIds, earlier, landed);
    updates.push({ idx, next });
  }
  const claim = IssueClaimStore.applyRelease(claims, issueNumber, holders);
  for (const { idx, next } of updates) agents[idx] = next;
  return {
    ended: true,
    ...(claim ? { claim } : {}),
    changes: updates.map((u) => ({
      id: u.next.id,
      values: changedKeys(before.get(u.next.id), u.next),
    })),
  };
}

/** The keys whose value differs between `was` and `now`, with `now`'s value (`undefined` for a dropped key). */
function changedKeys(was: Agent | undefined, now: Agent): Record<string, unknown> {
  const before = (was ?? {}) as unknown as Record<string, unknown>;
  const after = now as unknown as Record<string, unknown>;
  const values: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
      values[key] = structuredClone(after[key]);
    }
  }
  return values;
}

/** `earlier` when its landing is shown (see {@link applyAtomicEnd}), else a refusal. */
function landedEnd(
  claims: ClaimsDocument,
  agents: readonly Agent[],
  issueNumber: number,
  holders: readonly string[],
  agentIds: readonly string[],
  earlier: ClaimEnd | undefined,
  landed: boolean | undefined
): ClaimEnd {
  const changes = earlier?.ended ? earlier.changes : undefined;
  if (!earlier || !changes || landed === false) return { ended: false };
  const held = claims.claims[String(issueNumber)];
  if (held && holders.includes(held.agentId)) return { ended: false };
  if (landed === true) return earlier;
  for (const agentId of agentIds) {
    const fresh = agents.find((a) => a.id === agentId) as unknown as
      | Record<string, unknown>
      | undefined;
    if (!fresh) continue;
    const mine = changes.find((c) => c.id === agentId);
    if (!mine) return { ended: false };
    for (const [key, value] of Object.entries(mine.values)) {
      if (JSON.stringify(fresh[key]) !== JSON.stringify(value)) return { ended: false };
    }
  }
  return earlier;
}
