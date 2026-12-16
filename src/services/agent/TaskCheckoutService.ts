import type { AgentHeartbeat, TaskCheckoutResult } from "../../domain/agent-orchestration-types";
import { defaultOpsPolicyDocument, type OpsPolicyProvider } from "../../domain/policy";
import type { AgentStore } from "../../infrastructure/agent/AgentStore";
import { ItemHeartbeatStore } from "../../infrastructure/agent/ItemHeartbeatStore";
import { ProjectFieldSetup } from "../../infrastructure/agent/ProjectFieldSetup";
import { WorkProductStore } from "../../infrastructure/agent/WorkProductStore";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import { calibrationLedgerFor } from "../../infrastructure/history/calibrationLedgers";
import { Logger } from "../../infrastructure/logger";
import { AIServiceFactory } from "../ai/AIServiceFactory";
import type { CalibrationLedger } from "../ai/CalibrationLedger";
import { AgentBudgetService } from "./AgentBudgetService";
import type { AgentContextService } from "./AgentContextService";
import { AgentFieldProvisioner } from "./AgentFieldProvisioner";
import { AgentHeartbeatResolver } from "./AgentHeartbeatResolver";
import { ClaimContext } from "./ClaimContext";
import { ClaimLifecycle } from "./ClaimLifecycle";
import { type CheckoutOptions, ClaimPool } from "./ClaimPool";
import { ReviewWorkflow, readReworkFeedback } from "./ReviewWorkflow";
import {
  type OrphanClaimRelease,
  type ReclaimResult,
  type ReclaimScope,
  StaleReaper,
} from "./StaleReaper";

/**
 * The task lifecycle as one object: checkout, heartbeat, release, complete, the review handoff
 * and the reaper.
 *
 * A thin facade, kept so callers (the tool executors, the Copilot bridge, assignment) keep one
 * entry point. The work is done by the seams it is built from, all over one {@link ClaimContext}:
 * - {@link ClaimPool}: what a project offers and which task a strategy picks (read-only);
 * - {@link ClaimLifecycle}: checkout, heartbeat, release, complete;
 * - {@link ReviewWorkflow}: submit, withdraw, approve, reject;
 * - {@link StaleReaper}: reclaim silent holders, free orphan claims.
 * Every board claim field is read and written through `BoardGateway`, and every end of a claim
 * is one atomic registry commit (see `ClaimContext.endClaim`).
 */
export class TaskCheckoutService {
  private readonly factory: GitHubRepositoryFactory;
  private readonly lifecycle: ClaimLifecycle;
  private readonly review: ReviewWorkflow;
  private readonly reaper: StaleReaper;

  /**
   * @param factory - GitHub repository factory for API access.
   * @param agentStore - Agent registry for claim/release operations.
   * @param contextService - Service for building enriched task context.
   * @param aiFactory - AI service factory for AI-assisted checkout strategies.
   *     When omitted, defaults to the global singleton via `AIServiceFactory.getInstance()`.
   * @param budgetService - Budget gate for checkout. When omitted, one is built
   *     over the same agent store.
   * @param heartbeats - Hot heartbeat state on project items. When omitted, one
   *     is built over `factory`.
   * @param fieldProvisioner - Additively creates missing `agent_*` project
   *     fields on first use. When omitted, one is built over `factory`.
   * @param opsPolicy - The team policy: work-loop gates (review, linked PR) and
   *     the per-role stale limits. When omitted, the defaults apply.
   * @param calibration - Where `complete_task` records estimate-vs-actual effort. When
   *     omitted, the repository's process-wide ledger on the registry branch.
   */
  constructor(
    factory: GitHubRepositoryFactory,
    agentStore: AgentStore,
    contextService: AgentContextService,
    aiFactory?: AIServiceFactory,
    budgetService?: AgentBudgetService,
    heartbeats?: ItemHeartbeatStore,
    fieldProvisioner?: AgentFieldProvisioner,
    opsPolicy?: OpsPolicyProvider,
    calibration?: CalibrationLedger
  ) {
    this.factory = factory;
    const itemHeartbeats = heartbeats ?? new ItemHeartbeatStore(factory);
    const ctx = new ClaimContext(
      factory,
      agentStore,
      budgetService ?? new AgentBudgetService(agentStore),
      itemHeartbeats,
      fieldProvisioner ?? new AgentFieldProvisioner(new ProjectFieldSetup(factory)),
      new AgentHeartbeatResolver(itemHeartbeats),
      new WorkProductStore(factory),
      opsPolicy ?? { get: async () => defaultOpsPolicyDocument(new Date()) },
      Logger.getInstance(),
      () => calibration ?? calibrationLedgerFor(factory, () => agentStore.listAgents())
    );
    const pool = new ClaimPool(factory, aiFactory ?? AIServiceFactory.getInstance());
    this.lifecycle = new ClaimLifecycle(ctx, pool, contextService, (issueNumber) =>
      readReworkFeedback(factory, issueNumber)
    );
    this.review = new ReviewWorkflow(ctx);
    this.reaper = new StaleReaper(ctx);
  }

  /** Find the highest-priority unclaimed issue, atomically claim it, and return enriched context for the agent. */
  checkoutTask(agentId: string, options: CheckoutOptions): Promise<TaskCheckoutResult> {
    return this.lifecycle.checkoutTask(agentId, options);
  }

  /** Release a task claim; the issue returns to the pool and `reason` is recorded on it. */
  releaseTask(agentId: string, taskId: string, reason?: string) {
    return this.lifecycle.releaseTask(agentId, taskId, reason);
  }

  /** Complete a task the holder finished (refused when the policy requires a review). */
  completeTask(
    agentId: string,
    taskId: string,
    summary: string,
    options?: Parameters<ClaimLifecycle["completeTask"]>[3]
  ) {
    return this.lifecycle.completeTask(agentId, taskId, summary, options);
  }

  /** Record a heartbeat: hot state goes to the claimed board item, the registry only on a cold change. */
  processHeartbeat(heartbeat: AgentHeartbeat) {
    return this.lifecycle.processHeartbeat(heartbeat);
  }

  /** Reclaim tasks from agents whose heartbeat went stale, and free orphan claims. */
  reclaimStaleTasks(
    timeoutMinutes?: number,
    options?: { dryRun?: boolean; scope?: ReclaimScope }
  ): Promise<ReclaimResult> {
    return this.reaper.reclaimStaleTasks(timeoutMinutes, options);
  }

  /** Free an orphan claim on `taskId` (operator action). */
  releaseOrphanClaim(
    taskId: string,
    options: { projectId?: string; dryRun?: boolean } = {}
  ): Promise<OrphanClaimRelease> {
    return this.reaper.releaseOrphanClaim(taskId, options);
  }

  /** Hand a held task over for review. */
  submitForReview(agentId: string, taskId: string, summary?: string) {
    return this.review.submitForReview(agentId, taskId, summary);
  }

  /** Take a submission back while no verdict has landed. */
  withdrawSubmission(taskId: string, agentId: string) {
    return this.review.withdrawSubmission(taskId, agentId);
  }

  /** A different agent approves a submitted task: it closes. */
  approveTask(reviewerId: string, taskId: string, summary?: string) {
    return this.review.approveTask(reviewerId, taskId, summary);
  }

  /** A different agent rejects a submitted task: it returns to its author with feedback. */
  rejectTask(reviewerId: string, taskId: string, feedback: string) {
    return this.review.rejectTask(reviewerId, taskId, feedback);
  }

  /** The newest rejection feedback recorded on the task's own issue, if any. */
  getReworkFeedback(
    issueNumber: number
  ): Promise<{ body: string; rejectedAt: string } | undefined> {
    return readReworkFeedback(this.factory, issueNumber);
  }
}
