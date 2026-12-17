import type { Agent, TaskRefusalCode } from "../../domain/agent-orchestration-types";
import { agentStatusAfterTaskEnds, type ClaimLostError } from "../../domain/claim-state-machine";
import type { OpsPolicyProvider } from "../../domain/policy";
import { AgentNotFoundError, type AgentStore } from "../../infrastructure/agent/AgentStore";
import { BoardGateway, type EndedClaimStatus } from "../../infrastructure/agent/BoardGateway";
import type { IssueClaim } from "../../infrastructure/agent/IssueClaimStore";
import type { ItemHeartbeatStore } from "../../infrastructure/agent/ItemHeartbeatStore";
import type { WorkProductStore } from "../../infrastructure/agent/WorkProductStore";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import type { ILogger } from "../../infrastructure/logger";
import type { CalibrationLedger } from "../ai/CalibrationLedger";
import type { AgentBudgetService } from "./AgentBudgetService";
import type { AgentFieldProvisioner } from "./AgentFieldProvisioner";
import type { AgentHeartbeatResolver } from "./AgentHeartbeatResolver";

/** Milliseconds since `iso`; `Infinity` when absent or unparsable (nothing proves it is recent). */
export function ageMs(iso: string | undefined, now: number): number {
  const at = iso ? new Date(iso).getTime() : Number.NaN;
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : now - at;
}

export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The status an agent returns to when its task ends. An exhausted budget survives a release,
 * a verdict or a completion: only a budget change clears it (AG-04/AG-05).
 */
export function statusAfterRelease(agent: Agent): Agent["status"] {
  return agentStatusAfterTaskEnds(agent);
}

/** The agent with its task pointer dropped and the status the end of a task gives it. */
export function withoutTask(fresh: Agent): Agent {
  return {
    ...fresh,
    currentTaskId: undefined,
    currentTaskTitle: undefined,
    status: statusAfterRelease(fresh),
  };
}

/** A refusal every seam reports the same way. */
export interface LifecycleRefusal {
  success: false;
  code: TaskRefusalCode;
  message: string;
}

/** Where a claim lives: its registry record and the board item that carries it. */
export interface ClaimItemResolution {
  record?: IssueClaim;
  item?: { id: string; projectId: string; startedAt?: string; estimate?: number };
}

/** What `endClaim` needs to know about how a claim ends. */
export interface EndClaimParams {
  issueNumber: number;
  /** Agents that may hold the claim (the ending agent; every agent pointing at the task for a verdict). */
  holders: readonly string[];
  /** Agents whose registry record changes in the same commit as the claim drop. */
  agentIds: readonly string[];
  /**
   * `resolveClaimItem(issueNumber, holders)` the caller already started (so its reads overlap the
   * caller's own); looked up here when omitted.
   */
  resolved?: Promise<ClaimItemResolution>;
  /** The board status the item ends in; `released` returns a reviewer's claim to `review`, any other to the pool. */
  boardStatus: EndedClaimStatus | "released";
  /** Pure function of the fresh record; `undefined` refuses the whole end (nothing is written). */
  mutateAgent: (fresh: Agent, held: IssueClaim | undefined) => Agent | undefined;
  /**
   * Win the guard first. Without it the board is cleared BEFORE the registry commit (a failed
   * board write leaves the claim for a retry). With it the registry commit comes first, so a
   * refusal (`ended: false`) touches NOTHING else: a rival verdict or a holder that moved on
   * has not had its board item rewritten. After a win, `afterCommit` runs, then the board is
   * cleared; if either fails `undo` puts the registry back and the error is rethrown.
   */
  guarded?: {
    /** Runs between the winning commit and the board clear (approve closes the issue here). */
    afterCommit?: () => Promise<void>;
    /** Restore the registry after `afterCommit` or the board clear failed. Best effort. */
    undo: (dropped: {
      claim?: IssueClaim;
      item?: { id: string; projectId: string };
    }) => Promise<void>;
  };
}

/**
 * Everything the claim seams share: the registry, the board gateway, the heartbeat store and
 * the one place a claim ends.
 *
 * `ClaimLifecycle`, `ReviewWorkflow` and `StaleReaper` are built over one context, so the
 * claim projection, the audit comment and the end-of-claim sequence exist once.
 */
export class ClaimContext {
  readonly board: BoardGateway;

  constructor(
    readonly factory: GitHubRepositoryFactory,
    readonly agentStore: AgentStore,
    readonly budgetService: AgentBudgetService,
    readonly heartbeats: ItemHeartbeatStore,
    readonly fieldProvisioner: AgentFieldProvisioner,
    readonly heartbeatResolver: AgentHeartbeatResolver,
    readonly workProducts: WorkProductStore,
    readonly opsPolicy: OpsPolicyProvider,
    readonly logger: ILogger,
    /** The repository's estimate-vs-actual history, resolved on first use; `complete_task` records into it. */
    readonly calibration: () => CalibrationLedger
  ) {
    this.board = new BoardGateway(factory);
  }

  /** Post an audit comment; a failure is logged and reported through `warnings`, never thrown. */
  async commentBestEffort(issueNumber: number, body: string, warnings?: string[]): Promise<void> {
    const config = this.factory.getConfig();
    try {
      await this.factory.getOctokit().rest.issues.createComment({
        owner: config.owner,
        repo: config.repo,
        issue_number: issueNumber,
        body,
      });
    } catch (error) {
      this.logger.warn(`Could not comment on issue #${issueNumber}`, error);
      warnings?.push(
        `Could not record the audit comment on issue #${issueNumber}: ${reasonOf(error)}`
      );
    }
  }

  /**
   * Project the registry's claim onto the board item and prime the heartbeat target, so the
   * first heartbeat of this task needs no item or field read. `startedAt` is the item's
   * `agent_started_at` as the caller holds it: a work claim of an item without one starts it.
   */
  async projectClaim(
    item: { id: string; project: { id: string } },
    issueNumber: number,
    agentId: string,
    claimedAt: string,
    kind: IssueClaim["kind"],
    startedAt: string | undefined
  ): Promise<void> {
    const projectId = item.project.id;
    const fields = await this.board.projectClaim(
      { id: item.id, projectId },
      { agentId, claimedAt, kind, startedAt }
    );
    this.heartbeats.remember(issueNumber, { projectId, itemId: item.id, fields });
  }

  /**
   * Where `issueNumber`'s claim lives on the boards, as seen by `holders`.
   *
   * @throws {ClaimLostError} when the registry claim or a board item's `agent_claimed_by` names
   *   an agent that is not one of `holders`.
   */
  async resolveClaimItem(
    issueNumber: number,
    holders: readonly string[]
  ): Promise<ClaimItemResolution> {
    const recorded = this.agentStore.getIssueClaim(issueNumber);
    // The claim names its board: that project's field ids, which the write ending the claim needs,
    // are read while the item is (a cache hit within five minutes of the last read). A read that
    // fails here is made again by that write, which reports it.
    recorded
      .then((claim) => (claim?.projectId ? this.board.loadFieldMap(claim.projectId) : undefined))
      .catch(() => undefined);
    const [record, items] = await Promise.all([recorded, this.board.readClaimItems(issueNumber)]);
    const item = this.board.pickClaimItem(issueNumber, holders, record, items);
    return { record, item };
  }

  /**
   * End a claim: the board item first (idempotent), then ONE atomic registry commit that drops
   * the claim and updates the agent records together.
   *
   * The claim stays in `claims.json` until that commit, so a crash between the two steps leaves
   * a claim the holder retries from, or the reaper frees once it is stale or orphaned: the
   * pool never offers an issue with a live claim, and nothing is ever half-released with no
   * record of it. Both steps are idempotent, so a retry completes the end.
   *
   * @returns `ended: false` when the agent guard refused (nothing was written to the registry).
   * @throws {ClaimLostError} when somebody other than `holders` holds the issue.
   */
  async endClaim(params: EndClaimParams): Promise<{ ended: boolean; projectId?: string }> {
    const { issueNumber, holders, agentIds, boardStatus, mutateAgent, guarded } = params;
    const { record, item } = await (params.resolved ?? this.resolveClaimItem(issueNumber, holders));
    const status: EndedClaimStatus =
      boardStatus === "released"
        ? record?.kind === "review"
          ? "review"
          : "unclaimed"
        : boardStatus;

    if (guarded) {
      const won = await this.agentStore.releaseIssueClaimWithAgent(
        issueNumber,
        holders,
        agentIds,
        mutateAgent
      );
      if (!won.ended) return { ended: false, projectId: item?.projectId };
      this.heartbeats.forget(issueNumber);
      try {
        await guarded.afterCommit?.();
        if (item) await this.board.clearClaim(item.projectId, item.id, status);
      } catch (error) {
        await guarded
          .undo({ claim: won.claim, item })
          .catch((undoError) =>
            this.logger.warn(
              `Could not restore the registry after #${issueNumber} failed to end; the claim needs a manual reclaim`,
              undoError
            )
          );
        throw error;
      }
      return { ended: true, projectId: item?.projectId };
    }

    if (item) await this.board.clearClaim(item.projectId, item.id, status);
    this.heartbeats.forget(issueNumber);

    const end = await this.agentStore.releaseIssueClaimWithAgent(
      issueNumber,
      holders,
      agentIds,
      mutateAgent
    );
    return { ended: end.ended, projectId: item?.projectId };
  }

  /**
   * Where a submission stands on GitHub: whether its issue is still on a project board, whether
   * an item shows it in `review`, and whether the issue is closed (a deleted issue counts as
   * closed). Review needs the board item, so an issue off every board can never be reviewed.
   */
  async submissionState(
    issueNumber: number
  ): Promise<{ onBoard: boolean; inReview: boolean; closed: boolean }> {
    const items = await this.board.readClaimItems(issueNumber);
    const config = this.factory.getConfig();
    let closed = false;
    try {
      const { data } = await this.factory.getOctokit().rest.issues.get({
        owner: config.owner,
        repo: config.repo,
        issue_number: issueNumber,
      });
      closed = data.state === "closed";
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status !== 404 && status !== 410) throw error;
      closed = true;
    }
    return {
      onBoard: items.length > 0,
      inReview: items.some((item) => item.status === "review"),
      closed,
    };
  }

  /**
   * End the submission of `agentId` on `taskId` in the registry only: the agent's task pointer
   * and review entry go, and so does an issue claim the agent itself holds. For a submission
   * that can never be reviewed (issue closed or off every board): the board has nothing live to
   * clear, and a reviewer's claim on the issue is left to its holder. Guarded on the fresh
   * record, so a verdict or withdrawal that landed meanwhile wins.
   *
   * @returns whether the submission was ended.
   */
  async endDeadSubmission(agentId: string, taskId: string): Promise<boolean> {
    const issueNumber = Number.parseInt(taskId, 10);
    let end: { ended: boolean };
    try {
      end = await this.agentStore.releaseIssueClaimWithAgent(
        issueNumber,
        [agentId],
        [agentId],
        (fresh) =>
          fresh.currentTaskId === taskId && fresh.status === "needs_review"
            ? { ...withoutTask(fresh), reviewSubmittedAt: undefined }
            : undefined
      );
    } catch (error) {
      if (error instanceof AgentNotFoundError) return false;
      throw error;
    }
    if (end.ended) this.heartbeats.forget(issueNumber);
    return end.ended;
  }

  /**
   * An agent whose claim on `taskId` is gone (somebody else holds the issue) still has the task
   * in its own record. Drop that pointer so it is not stuck with a task it can neither work on
   * nor release; the holder is untouched.
   *
   * A submitter awaiting review (`needs_review`) keeps its pointer: it has no claim by design
   * (a reviewer may hold the issue), and the pointer is the registry's only record of the
   * submission. Dropping it would leave the task in review with nobody to give a verdict on.
   *
   * @returns whether the pointer was dropped.
   */
  async dropLostTaskPointer(agentId: string, taskId: string): Promise<boolean> {
    let dropped = false;
    await this.agentStore
      .updateAgent(agentId, (fresh) => {
        dropped = fresh.currentTaskId === taskId && fresh.status !== "needs_review";
        return dropped ? withoutTask(fresh) : fresh;
      })
      .catch((error) => {
        if (!(error instanceof AgentNotFoundError)) throw error;
      });
    return dropped;
  }

  /** Ids of the agents that may hold `taskId`'s claim during a review verdict: every agent pointing at it, plus `extra`. */
  async taskHolderIds(taskId: string, ...extra: string[]): Promise<string[]> {
    const agents = await this.agentStore.listAgents();
    return [
      ...new Set([...extra, ...agents.filter((a) => a.currentTaskId === taskId).map((a) => a.id)]),
    ];
  }

  /** The refusal for a claim lost to `error.holder`; the agent's own pointer is dropped first. */
  async claimLostRefusal(
    error: ClaimLostError,
    agentId: string,
    taskId: string,
    tail: string
  ): Promise<LifecycleRefusal> {
    const dropped = await this.dropLostTaskPointer(agentId, taskId);
    return {
      success: false,
      code: "CLAIM_LOST",
      message:
        `Task ${taskId} is held by ${error.holder}, not by ${agentId}: ${tail} ` +
        (dropped
          ? `and ${agentId} no longer holds the task.`
          : `${agentId}'s submission of the task is still awaiting review.`),
    };
  }
}
