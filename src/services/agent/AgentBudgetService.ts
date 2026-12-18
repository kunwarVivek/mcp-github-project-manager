import { z } from "zod";
import { isBudgetSpent } from "../../domain/agent-health";
import type { Agent, AgentBudget, BudgetStatus } from "../../domain/agent-orchestration-types";
import {
  DEFAULT_AGENT_BUDGET_TOKENS,
  MAX_AGENT_HIERARCHY_DEPTH,
} from "../../domain/agent-orchestration-types";
import { agentStatusForBudget, spentTokens } from "../../domain/claim-state-machine";
import { getPrincipalBudgetTokens, getRemoteOrchestratorPrincipals } from "../../env";
import { AgentStore, agentKeyOf } from "../../infrastructure/agent/AgentStore";
import { type ILogger, Logger } from "../../infrastructure/logger";
import { currentPrincipal } from "../../infrastructure/mcp/caller-context";
import { safeCall } from "../utils/safeCall";
import { type UnpaidDebit, UnpaidDebitLedger, type UnpaidDebitStorage } from "./UnpaidDebitLedger";

/** A metered debit that failed twice and is now parked in the ledger. */
export interface BudgetDebitFailure {
  agentId: string;
  tokens: number;
  error: string;
}

/** Result of debiting one tool call's metered tokens. */
export type MeteredDebitOutcome =
  { ok: true; status: BudgetStatus } | { ok: false; failure: BudgetDebitFailure };

/** Result of trying to pay the unpaid debits a checkout depends on. */
export interface DebitSettlement {
  settledTokens: number;
  /** Debits owed by this agent's budget that still cannot be written. */
  outstanding: UnpaidDebit[];
}

/** The agent's budget is exhausted (hard stop): AI-spending work is refused. */
export class BudgetExhaustedError extends Error {
  constructor(
    readonly agentId: string,
    readonly status: BudgetStatus
  ) {
    super(
      `Token budget exhausted for agent ${agentId} (${status.usedTokens}/${status.totalTokens} tokens used on ${status.agentId}'s budget).`
    );
    this.name = "BudgetExhaustedError";
  }
}

/**
 * A remote principal's aggregate spend across every agent it owns (deregistered ones included)
 * has reached `PRINCIPAL_BUDGET_TOKENS`: AI-spending work is refused for all its agents.
 */
export class PrincipalBudgetExhaustedError extends Error {
  constructor(
    readonly principal: string,
    readonly ceiling: number,
    readonly spent: number,
    readonly reserved: number
  ) {
    super(
      `Principal ${principal} has spent ${spent} of its ${ceiling} token ceiling across all its agents` +
        (reserved > 0 ? ` (${reserved} more reserved by calls in flight)` : "") +
        ". Registering another agent does not reset it."
    );
    this.name = "PrincipalBudgetExhaustedError";
  }
}

/**
 * A remote caller named an agent that is not in the registry: there is no budget to charge, and
 * running the call anyway would spend outside every budget and past the principal's ceiling.
 */
export class AgentNotRegisteredError extends Error {
  constructor(readonly agentId: string) {
    super(`Agent ${agentId} is not registered, so its AI spend cannot be charged to a budget.`);
    this.name = "AgentNotRegisteredError";
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Worst-case tokens one spending call is assumed to use while it is in flight. */
export const SPEND_RESERVATION_TOKENS = 20_000;

/** A spend admitted by {@link AgentBudgetService.reserveSpend}. */
export interface SpendReservation {
  /** Give the reservation back; idempotent. Call after the call's debit has been written. */
  release: () => void;
}

/** Tokens held by spending calls in flight, by budget owner. Per process, like the calls themselves. */
const inFlightSpend = new Map<string, number>();

/** Tokens held by spending calls in flight, by remote principal (all agents of one principal share it). */
const inFlightPrincipalSpend = new Map<string, number>();

function giveBack(map: Map<string, number>, key: string, hold: number): void {
  const left = (map.get(key) ?? 0) - hold;
  if (left > 0) map.set(key, left);
  else map.delete(key);
}

/** Most unpaid debits kept loose on the registry branch; older ones are folded into one standing debit per owner. */
const MAX_DURABLE_DEBITS = 1000;

/**
 * Keep the durable file bounded without reopening a budget: debits beyond the cap are summed
 * into one standing `consolidated:<owner>` debit each, never dropped.
 */
function capDurableDebits(debits: UnpaidDebit[]): UnpaidDebit[] {
  const loose = debits.filter((d) => !d.id.startsWith("consolidated:"));
  if (loose.length <= MAX_DURABLE_DEBITS) return debits;
  const folded = loose.slice(0, loose.length - MAX_DURABLE_DEBITS);
  const kept = debits.filter((d) => !folded.includes(d));
  for (const entry of folded) {
    const id = `consolidated:${entry.budgetOwnerId ?? entry.agentId}`;
    const standing = kept.find((d) => d.id === id);
    if (standing) standing.tokens += entry.tokens;
    else kept.push({ ...entry, id });
  }
  return kept;
}

const UnpaidDebitFileSchema = z.array(
  z.object({
    id: z.string().min(1),
    agentId: z.string().min(1),
    budgetOwnerId: z.string().optional(),
    tokens: z.number(),
    error: z.string(),
    recordedAt: z.string(),
    attempts: z.number(),
  })
);

/** Unpaid debits as a file on the registry branch (`unpaid-debits.json`); none for a non-GitHub store. */
function durableDebitsOf(agentStore: AgentStore): UnpaidDebitStorage | undefined {
  if (!(agentStore instanceof AgentStore)) return undefined;
  const file = agentStore.branchFile<UnpaidDebit[]>({
    path: "unpaid-debits.json",
    empty: () => [],
    parse: (value) => UnpaidDebitFileSchema.parse(value),
    message: "Update unpaid budget debits",
  });
  return { load: () => file.read(), update: (mutator) => file.update(mutator) };
}

/**
 * Per-agent token budget tracking and enforcement.
 *
 * Budget data lives on the Agent record in AgentStore. This service
 * provides a focused API for querying, updating, and enforcing budgets
 * without touching other agent fields: every write goes through
 * `AgentStore.updateAgent`, so counters are applied as deltas to the record as
 * it is stored at the moment of the write and a concurrent heartbeat, claim or
 * budget change to the same agent is never reverted.
 */
export class AgentBudgetService {
  private readonly agentStore: AgentStore;
  private readonly ledger: UnpaidDebitLedger;
  private readonly durable: UnpaidDebitStorage | undefined;
  private readonly logger: ILogger = Logger.getInstance();

  /**
   * @param durable Where unpaid debits survive a restart and are shared by replicas.
   *   Defaults to a file on the registry branch when `agentStore` is the GitHub-backed store.
   */
  constructor(
    agentStore: AgentStore,
    ledger: UnpaidDebitLedger = UnpaidDebitLedger.shared(),
    durable: UnpaidDebitStorage | undefined = durableDebitsOf(agentStore),
    /** Aggregate token ceiling of one remote principal. */
    private readonly principalCeiling: () => number = getPrincipalBudgetTokens,
    private readonly orchestrators: () => readonly string[] = getRemoteOrchestratorPrincipals
  ) {
    this.agentStore = agentStore;
    this.ledger = ledger;
    this.durable = durable;
  }

  /**
   * Return current budget status for an agent. Subagents return parent's budget.
   * `known` is the agent's record when the caller has just read it: the status
   * is computed from it instead of paying another registry read.
   */
  async getBudgetStatus(agentId: string, known?: Agent): Promise<BudgetStatus> {
    return safeCall(async () => {
      const agent = known ?? (await this.agentStore.getAgent(agentId));
      if (!agent) {
        throw new Error(`Agent not found: ${agentId}`);
      }

      // Subagents delegate to parent's budget
      const budgetOwner = await this.resolveBudgetOwner(agent);

      // Lazy reset on every read; the status reflects the post-reset record.
      const current = isResetDue(normalizeBudget({ ...(budgetOwner.budget ?? defaultBudget()) }))
        ? await this.agentStore.updateAgent(budgetOwner.id, (fresh) =>
            applyBudgetReset(fresh, new Date())
          )
        : budgetOwner;

      return statusOf(current);
    });
  }

  /**
   * Set or update an agent's budget. A subagent has no budget of its own, so
   * the write lands on its budget owner (the root) — the record every check
   * and debit reads — and the returned status is the one that now applies.
   */
  async setBudget(
    agentId: string,
    totalTokens: number,
    warningFraction?: number,
    resetPeriod?: "daily" | "weekly" | "monthly" | "never",
    hardStop?: boolean
  ): Promise<BudgetStatus> {
    return safeCall(async () => {
      const agent = await this.agentStore.getAgent(agentId);
      if (!agent) {
        throw new Error(`Agent not found: ${agentId}`);
      }

      const budgetOwner = await this.resolveBudgetOwner(agent);

      await this.agentStore.updateAgent(budgetOwner.id, (fresh) => {
        const existing = normalizeBudget({ ...(fresh.budget ?? defaultBudget()) });
        const updated: AgentBudget = {
          ...existing,
          totalTokens,
          warningFraction: warningFraction ?? existing.warningFraction,
          resetPeriod: resetPeriod ?? existing.resetPeriod,
          hardStop: hardStop ?? existing.hardStop,
          usedTokens: existing.meteredTokens + existing.reportedTokens,
        };
        return { ...fresh, budget: updated, status: statusForBudget(fresh, updated) };
      });

      return this.getBudgetStatus(agentId);
    });
  }

  /**
   * Record metered token usage (measured at provider boundary).
   * Subagents debit from parent's budget. Returns updated status.
   */
  async recordMeteredUsage(agentId: string, tokensUsed: number): Promise<BudgetStatus> {
    return this.debit(agentId, "meteredTokens", tokensUsed);
  }

  /**
   * Record reported token usage (asserted by agent via record_usage tool).
   * Subagents debit from parent's budget. Returns updated status.
   */
  async recordReportedUsage(agentId: string, tokensUsed: number): Promise<BudgetStatus> {
    return this.debit(agentId, "reportedTokens", tokensUsed);
  }

  /**
   * Debit one tool call's metered tokens, never letting the debit vanish.
   *
   * A failed write is retried once. If it fails again the debit is parked in
   * the {@link UnpaidDebitLedger}, to be settled before the agent's next
   * checkout, and the failure is returned for the caller to surface. The tool
   * call itself already ran, so this never throws.
   */
  async debitMeteredWithRetry(agentId: string, tokens: number): Promise<MeteredDebitOutcome> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return { ok: true, status: await this.recordMeteredUsage(agentId, tokens) };
      } catch (error) {
        lastError = error;
      }
    }

    const error = errorText(lastError);
    const debit = this.ledger.record({
      agentId,
      budgetOwnerId: await this.tryResolveOwnerId(agentId),
      tokens,
      error,
    });
    await this.persist(debit);
    return { ok: false, failure: { agentId, tokens, error } };
  }

  /**
   * Try to write the parked debits that `agentId`'s budget owes.
   *
   * A debit belongs to `agentId` when it was spent by that agent or by one of
   * its subagents (which debit their root). A debit whose owner cannot be
   * determined because the registry is unreadable is treated as belonging to
   * the caller: the budget cannot be trusted until it is paid. A debit whose
   * agent is no longer registered is owed to nobody and is dropped.
   */
  async settleUnpaidDebits(agentId: string): Promise<DebitSettlement> {
    const outstanding: UnpaidDebit[] = [];
    let settledTokens = 0;

    await this.syncDurable();
    for (const debit of this.ledger.pending()) {
      let ownerId = debit.budgetOwnerId;
      if (debit.agentId !== agentId && ownerId === undefined) {
        try {
          const spender = await this.agentStore.getAgent(debit.agentId);
          if (!spender) {
            await this.forget(debit.id);
            continue;
          }
          ownerId = (await this.resolveBudgetOwner(spender)).id;
        } catch (error) {
          this.ledger.noteFailure(debit.id, errorText(error));
          outstanding.push(debit);
          continue;
        }
      }
      if (debit.agentId !== agentId && ownerId !== agentId) continue;

      try {
        await this.recordMeteredUsage(debit.agentId, debit.tokens);
        await this.forget(debit.id);
        settledTokens += debit.tokens;
      } catch (error) {
        this.ledger.noteFailure(debit.id, errorText(error));
        outstanding.push(debit);
      }
    }

    return { settledTokens, outstanding };
  }

  /**
   * The parked debits `agentId`'s budget owes, without paying or dropping any (a dry run's view).
   * Same ownership rule as {@link settleUnpaidDebits}; a debit whose owner the registry cannot
   * say is counted as owed. Reads the durable copy into the in-process cache but writes nothing.
   */
  async owedDebits(agentId: string): Promise<UnpaidDebit[]> {
    if (this.durable) {
      try {
        for (const debit of await this.durable.load()) {
          if (this.ledger.adopt(debit)) this.ledger.markDurable(debit.id);
        }
      } catch (error) {
        this.logger.warn("Could not read unpaid debits from the registry branch", error);
      }
    }
    const owed: UnpaidDebit[] = [];
    for (const debit of this.ledger.pending()) {
      if (debit.agentId === agentId) {
        owed.push(debit);
        continue;
      }
      let ownerId = debit.budgetOwnerId;
      if (ownerId === undefined) {
        try {
          const spender = await this.agentStore.getAgent(debit.agentId);
          if (!spender) continue;
          ownerId = (await this.resolveBudgetOwner(spender)).id;
        } catch {
          owed.push(debit);
          continue;
        }
      }
      if (ownerId === agentId) owed.push(debit);
    }
    return owed;
  }

  /** Drop a paid (or never-owed) debit from the cache and, best-effort, from the durable copy. */
  private async forget(id: string): Promise<void> {
    this.ledger.remove(id);
    if (!this.durable) return;
    try {
      await this.durable.update((current) => current.filter((debit) => debit.id !== id));
    } catch (error) {
      // Paid already; a surviving durable copy would be paid again after a restart, which
      // over-counts. That is the safe direction for a budget, so it is logged, not thrown.
      this.logger.warn(`Could not remove paid unpaid-debit ${id} from the registry branch`, error);
    }
  }

  /** Best-effort write of a freshly parked debit to the durable copy. */
  private async persist(debit: UnpaidDebit): Promise<void> {
    if (!this.durable) return;
    try {
      await this.durable.update((current) =>
        current.some((entry) => entry.id === debit.id)
          ? current
          : capDurableDebits([...current, debit])
      );
      this.ledger.markDurable(debit.id);
    } catch (error) {
      this.logger.warn(
        `Could not persist unpaid debit ${debit.id} (${debit.tokens} tokens, agent ${debit.agentId}) to the registry branch; it is held in memory only`,
        error
      );
    }
  }

  /**
   * Reconcile the in-process cache with the durable copy: adopt debits another
   * process or an earlier run parked, drop ones another process already paid, and
   * push up any this process could not write earlier. A durable store that cannot
   * be reached leaves the cache as it is.
   */
  private async syncDurable(): Promise<void> {
    if (!this.durable) return;
    try {
      const stored = await this.durable.load();
      const storedIds = new Set(stored.map((debit) => debit.id));
      for (const debit of stored) {
        if (this.ledger.adopt(debit)) this.ledger.markDurable(debit.id);
      }
      const unsaved: UnpaidDebit[] = [];
      for (const debit of this.ledger.pending()) {
        if (storedIds.has(debit.id)) continue;
        if (this.ledger.isDurable(debit.id)) this.ledger.remove(debit.id);
        else unsaved.push(debit);
      }
      for (const debit of unsaved) await this.persist(debit);
    } catch (error) {
      this.logger.warn("Could not read unpaid debits from the registry branch", error);
    }
  }

  /**
   * Admit one spending call under the agent's hard stop, reserving its worst-case spend until
   * `release` runs (after the call's debit has landed).
   *
   * A bare "is the budget spent?" check lets N concurrent calls all pass a budget only one fits in.
   * Here each admitted call holds up to {@link SPEND_RESERVATION_TOKENS} of the budget owner's
   * remaining tokens, in this process, and a call is refused once the remainder is spoken for.
   * An agent that is not registered has no budget to protect, unless the caller is a remote
   * principal under the ceiling: that call is refused (`AgentNotRegisteredError`), not admitted
   * uncharged. A registry that cannot be read throws: the caller must treat that as a refusal.
   *
   * Debits the registry refused (parked in the ledger, not yet paid) are spent tokens too: they
   * count against the hard stop and the principal ceiling until they are settled.
   *
   * A remote caller that is not an orchestrator is also held to `PRINCIPAL_BUDGET_TOKENS`: the
   * spend of every agent its principal owns (live ones from the registry read this call already
   * pays, deregistered ones from the remembered-budgets file) in the current budget period, plus
   * what calls of its other agents have in flight, plus this call's hold, may not exceed it.
   * In-flight holds are per process; replicas each admit their own in-flight calls, so across
   * processes the ceiling can be overshot by the calls in flight at once, never by settled spend.
   *
   * @throws {AgentNotRegisteredError} when a remote principal under the ceiling names an unknown agent.
   * @throws {BudgetExhaustedError} when the budget is spent or fully reserved by calls in flight.
   * @throws {PrincipalBudgetExhaustedError} when the principal's ceiling is spent or fully reserved.
   */
  async reserveSpend(agentId: string): Promise<SpendReservation> {
    // A parked debit another replica already paid must not count against this call.
    if (this.ledger.pending().length > 0) await this.syncDurable();
    const principal = this.ceilingPrincipal();
    const registry = principal === undefined ? undefined : await this.agentStore.listAgents();
    const owned = new Set(
      (registry ?? []).filter((a) => a.ownerPrincipal === principal).map((a) => a.id)
    );
    const agent = registry
      ? registry.find((a) => a.id === agentId)
      : await this.agentStore.getAgent(agentId);
    if (!agent) {
      if (principal !== undefined) throw new AgentNotRegisteredError(agentId);
      return { release: () => undefined };
    }
    const principalSpent =
      principal === undefined || registry === undefined
        ? 0
        : (await this.principalSpend(principal, registry)) +
          this.parkedDebitTokens(
            (d) =>
              owned.has(d.agentId) || (d.budgetOwnerId !== undefined && owned.has(d.budgetOwnerId))
          );

    const owner = await this.resolveBudgetOwner(agent);
    const status = await this.getBudgetStatus(agentId, agent);
    const hardStop = (owner.budget ?? defaultBudget()).hardStop !== false;
    // Tokens spent by calls whose debit the registry refused: out of the budget, not yet in its counters.
    const unpaid = this.parkedDebitTokens(
      (d) =>
        d.agentId === agentId || d.agentId === status.agentId || d.budgetOwnerId === status.agentId
    );
    const inFlight = inFlightSpend.get(status.agentId) ?? 0;
    const held = inFlight + unpaid;
    if (status.isExhausted || (hardStop && status.remainingTokens - held <= 0)) {
      throw new BudgetExhaustedError(agentId, status);
    }
    // No await between the checks and the holds below: a second call sees this one's holds.
    let principalHold = 0;
    if (principal !== undefined) {
      const ceiling = this.principalCeiling();
      const reserved = inFlightPrincipalSpend.get(principal) ?? 0;
      const room = ceiling - principalSpent - reserved;
      if (room <= 0) {
        throw new PrincipalBudgetExhaustedError(principal, ceiling, principalSpent, reserved);
      }
      principalHold = Math.min(SPEND_RESERVATION_TOKENS, room);
    }
    const hold = hardStop ? Math.min(SPEND_RESERVATION_TOKENS, status.remainingTokens - held) : 0;
    inFlightSpend.set(status.agentId, inFlight + hold);
    if (principal !== undefined) {
      inFlightPrincipalSpend.set(
        principal,
        (inFlightPrincipalSpend.get(principal) ?? 0) + principalHold
      );
    }
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        giveBack(inFlightSpend, status.agentId, hold);
        if (principal !== undefined) giveBack(inFlightPrincipalSpend, principal, principalHold);
      },
    };
  }

  /** Tokens of the parked unpaid debits that `owes` selects. In memory: no registry read. */
  private parkedDebitTokens(owes: (debit: UnpaidDebit) => boolean): number {
    let tokens = 0;
    for (const debit of this.ledger.pending()) if (owes(debit)) tokens += debit.tokens;
    return tokens;
  }

  /** The remote principal whose ceiling applies to this call; none for stdio and orchestrators. */
  private ceilingPrincipal(): string | undefined {
    const principal = currentPrincipal();
    return principal === undefined || this.orchestrators().includes(principal)
      ? undefined
      : principal;
  }

  /**
   * Tokens `principal` has spent in the current budget period across every agent it owns:
   * live root agents (a subagent spends its root's budget), plus deregistered identities whose
   * budget is remembered and which have no live record (a re-registered one is its record again).
   * A budget whose reset period is over counts nothing.
   */
  private async principalSpend(principal: string, registry: Agent[]): Promise<number> {
    const now = new Date();
    let spent = 0;
    const live = new Set<string>();
    for (const a of registry) {
      live.add(agentKeyOf(a));
      if (a.ownerPrincipal === principal && a.parentAgentId === undefined && a.budget) {
        spent += periodSpend(a.budget, now);
      }
    }
    const remembered = await this.agentStore.listRememberedBudgets();
    for (const [key, budget] of Object.entries(remembered)) {
      if (budget.ownerPrincipal === principal && !live.has(key)) spent += periodSpend(budget, now);
    }
    return spent;
  }

  /** Reset the budget if the reset period has elapsed. Returns true if a reset occurred. */
  async resetBudgetIfDue(agentId: string): Promise<boolean> {
    return safeCall(async () => {
      const agent = await this.agentStore.getAgent(agentId);
      if (!agent) {
        throw new Error(`Agent not found: ${agentId}`);
      }

      if (!isResetDue(normalizeBudget({ ...(agent.budget ?? defaultBudget()) }))) {
        return false;
      }

      let reset = false;
      await this.agentStore.updateAgent(agentId, (fresh) => {
        const next = applyBudgetReset(fresh, new Date());
        reset = next !== fresh;
        return next;
      });
      return reset;
    });
  }

  /** Add `tokens` to one counter of the budget owner's record and return the resulting status. */
  private async debit(
    agentId: string,
    counter: "meteredTokens" | "reportedTokens",
    tokens: number
  ): Promise<BudgetStatus> {
    return safeCall(async () => {
      const agent = await this.agentStore.getAgent(agentId);
      if (!agent) {
        throw new Error(`Agent not found: ${agentId}`);
      }

      // Subagents debit from parent's budget
      const budgetOwner = await this.resolveBudgetOwner(agent);

      const updated = await this.agentStore.updateAgent(budgetOwner.id, (fresh) => {
        // A period that elapsed since the snapshot is reset first, so the
        // debit lands in the new period instead of being wiped by a later reset.
        const current = applyBudgetReset(fresh, new Date());
        const budget = normalizeBudget({ ...(current.budget ?? defaultBudget()) });
        budget[counter] += tokens;
        budget.usedTokens = budget.meteredTokens + budget.reportedTokens;

        return { ...current, budget, status: statusForBudget(current, budget) };
      });
      return statusOf(updated);
    });
  }

  /** Best-effort owner id for the ledger; `undefined` when the registry cannot say. */
  private async tryResolveOwnerId(agentId: string): Promise<string | undefined> {
    try {
      const agent = await this.agentStore.getAgent(agentId);
      return agent ? (await this.resolveBudgetOwner(agent)).id : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Walk to the root of the agent hierarchy — the agent that actually owns the
   * budget.
   *
   * This previously resolved a single hop, so in root -> child -> grandchild the
   * grandchild debited the *child* rather than the root, and budget isolation
   * silently broke for any hierarchy deeper than one level.
   *
   * Guarded against cycles (A.parent=B, B.parent=A) with a visited set, and
   * against runaway chains with MAX_AGENT_HIERARCHY_DEPTH, so a malformed
   * registry can never hang a caller.
   */
  private async resolveBudgetOwner(agent: Agent): Promise<Agent> {
    const seen = new Set<string>([agent.id]);
    let current = agent;

    for (let hops = 0; hops < MAX_AGENT_HIERARCHY_DEPTH; hops++) {
      const parentId = current.parentAgentId;
      if (!parentId || seen.has(parentId)) break;
      const parent = await this.agentStore.getAgent(parentId);
      if (!parent) break;
      seen.add(parent.id);
      current = parent;
    }

    return current;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function defaultBudget(): AgentBudget {
  return {
    totalTokens: DEFAULT_AGENT_BUDGET_TOKENS,
    meteredTokens: 0,
    reportedTokens: 0,
    usedTokens: 0,
    warningFraction: 0.8,
    hardStop: true,
    resetPeriod: "never",
  };
}

/** The budget status of `owner`'s record. */
function statusOf(owner: Agent): BudgetStatus {
  const budget = normalizeBudget({ ...(owner.budget ?? defaultBudget()) });
  const remainingTokens = Math.max(0, budget.totalTokens - budget.usedTokens);
  const usagePercent = budget.totalTokens > 0 ? (budget.usedTokens / budget.totalTokens) * 100 : 0;

  return {
    agentId: owner.id,
    agentName: owner.name,
    totalTokens: budget.totalTokens,
    meteredTokens: budget.meteredTokens,
    reportedTokens: budget.reportedTokens,
    usedTokens: budget.usedTokens,
    remainingTokens,
    usagePercent: Math.round(usagePercent * 100) / 100,
    isWarning: usagePercent / 100 >= budget.warningFraction,
    isExhausted: isBudgetSpent(budget),
    resetPeriod: budget.resetPeriod,
    lastResetAt: budget.lastResetAt,
  };
}

/** Tokens a budget has spent in its current period: none once the reset period is over. */
function periodSpend(budget: AgentBudget, now: Date): number {
  const normal = normalizeBudget({ ...budget });
  return isResetDue(normal, now) ? 0 : spentTokens(normal);
}

/** Is the budget's reset period over? `never`/unset periods never are. */
function isResetDue(budget: AgentBudget, now: Date = new Date()): boolean {
  if (!budget.resetPeriod || budget.resetPeriod === "never") return false;
  const lastReset = budget.lastResetAt ? new Date(budget.lastResetAt) : new Date(0);
  return now.getTime() - lastReset.getTime() >= resetPeriodToMs(budget.resetPeriod);
}

/**
 * The agent with its budget reset, when the reset period is over; the same
 * object when it is not. Pure: derives everything from `agent`.
 */
function applyBudgetReset(agent: Agent, now: Date): Agent {
  const budget = normalizeBudget({ ...(agent.budget ?? defaultBudget()) });
  if (!isResetDue(budget, now)) return agent;

  return {
    ...agent,
    budget: {
      ...budget,
      meteredTokens: 0,
      reportedTokens: 0,
      usedTokens: 0,
      lastResetAt: now.toISOString(),
    },
    status: statusForBudget(agent, {
      ...budget,
      meteredTokens: 0,
      reportedTokens: 0,
      usedTokens: 0,
    }),
  };
}

/**
 * The registry status that follows from `budget` (the claim state machine's rule): a task in
 * review keeps `needs_review` (exhaustion is read from the counters, never by overwriting the
 * review state), otherwise `budget_exhausted` exactly while a hard stop is reached.
 */
function statusForBudget(agent: Agent, budget: AgentBudget): Agent["status"] {
  return agentStatusForBudget(agent, budget);
}

/**
 * Coalesce fields that may be missing from legacy persisted data.
 * AgentStore does raw JSON.parse — Zod defaults never run on reads.
 * Mutates and returns `raw`; callers pass a copy.
 */
function normalizeBudget(raw: AgentBudget): AgentBudget {
  const hadSplitFields = raw.meteredTokens != null || raw.reportedTokens != null;
  raw.meteredTokens ??= 0;
  raw.reportedTokens ??= 0;
  raw.warningFraction ??= 0.8;
  // Legacy data has all spend in usedTokens with no metered/reported split.
  // Attribute existing spend to meteredTokens so the sum stays correct.
  if (
    !hadSplitFields &&
    raw.usedTokens > 0 &&
    raw.meteredTokens === 0 &&
    raw.reportedTokens === 0
  ) {
    raw.meteredTokens = raw.usedTokens;
  }
  raw.usedTokens = raw.meteredTokens + raw.reportedTokens;
  return raw;
}

function resetPeriodToMs(period: "daily" | "weekly" | "monthly"): number {
  const MS_PER_DAY = 86_400_000;
  switch (period) {
    case "daily":
      return MS_PER_DAY;
    case "weekly":
      return MS_PER_DAY * 7;
    case "monthly":
      return MS_PER_DAY * 30;
  }
}
