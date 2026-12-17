import type { Agent, TaskRefusalCode } from "../../domain/agent-orchestration-types";
import {
  agentStatusAfterReclaim,
  ClaimLostError,
  isOrphanClaim,
  reclaimable,
} from "../../domain/claim-state-machine";
import { TaskReclaimedEvent } from "../../domain/events";
import { domainEventBus } from "../../domain/events/DomainEventBus";
import { staleMinutesFor } from "../../domain/policy";
import { countOf } from "../../domain/text";
import { AgentNotFoundError } from "../../infrastructure/agent/AgentStore";
import { mapErrorToMCPError } from "../utils/ErrorMapper";
import { isExternalWorker } from "./AgentStaleness";
import { ageMs, type ClaimContext, reasonOf } from "./ClaimContext";
import { invalidTaskId, parseTaskId } from "./task-id";

/** Which agents a reclaim sweep may touch; absent members do not narrow it. */
export interface ReclaimScope {
  agentIds?: string[];
  /** Case-insensitive substring of the agent's name. */
  namePattern?: string;
}

function inReclaimScope(agent: Agent, scope: ReclaimScope | undefined): boolean {
  if (!scope) return true;
  if (scope.agentIds !== undefined && !scope.agentIds.includes(agent.id)) return false;
  return (
    scope.namePattern === undefined ||
    agent.name.toLowerCase().includes(scope.namePattern.toLowerCase())
  );
}

/** A stale claim: who holds it, for how long it has been silent, and what they last reported. */
export interface StaleTaskDetail {
  agentId: string;
  taskId: string;
  title?: string;
  heartbeatAgeMinutes: number;
  /** The silence limit this agent was judged against (its role's, unless a flat limit was asked for). */
  staleAfterMinutes: number;
  lastProgress?: number;
}

/** Outcome of a reclaim sweep. On a dry run `reclaimed` is 0 and `details` lists what would be reclaimed. */
export interface ReclaimResult {
  reclaimed: number;
  dryRun: boolean;
  details: StaleTaskDetail[];
  /** Claims whose holder no longer held them, freed (or, on a dry run, that would be). */
  orphanClaimsFreed: number;
  /**
   * Submissions awaiting review that can never be reviewed (the issue is closed, or off every
   * board), ended in the registry (or, on a dry run, that would be). A task still in review on a
   * board is never counted.
   */
  deadSubmissionsFreed: number;
  /**
   * Claims that could not be ended this sweep. The claim stays in the registry, so the next
   * sweep retries; nothing is half-released.
   */
  failures: Array<{ agentId: string; taskId: string; reason: string }>;
}

/** The outcome of {@link StaleReaper.releaseOrphanClaim}. */
export interface OrphanClaimRelease {
  success: boolean;
  dryRun: boolean;
  code?: TaskRefusalCode;
  message: string;
  /** What was freed (or, on a dry run, what would be). */
  released: Array<{
    layer: "registry" | "board";
    holder: string;
    projectId?: string;
    itemId?: string;
  }>;
  /** Writes that failed; the claim is only partly freed when this is not empty. */
  failures: Array<{ target: string; reason: string }>;
}

/**
 * Takes claims back from holders that went silent, and frees claims nobody holds any more.
 *
 * Both end a claim through {@link ClaimContext.endClaim}: the board item first (idempotent),
 * then ONE atomic registry commit for the claim and the holder's pointer. The claim stays in
 * `claims.json` until that commit, so a crash between the two steps is recovered by the next
 * sweep: the pointer still names the task and the holder is still silent (reclaim), or the claim
 * names a holder that no longer holds it (orphan sweep).
 */
export class StaleReaper {
  constructor(private readonly ctx: ClaimContext) {}

  private get agentStore() {
    return this.ctx.agentStore;
  }
  private get factory() {
    return this.ctx.factory;
  }

  /**
   * Reclaim tasks from agents whose heartbeat has gone stale, and free orphan claims.
   *
   * Staleness of a working agent comes from its claimed item (`agent_heartbeat_at`); the registry
   * value is only a floor (it is set at checkout and on cold changes, never newer than the item).
   * A registry value that is itself still fresh proves liveness, so only agents whose registry
   * value is stale are looked up on the board: one batched GraphQL request per 25 candidate
   * issues, nothing at all when no candidate exists. If that read fails the sweep fails:
   * reclaiming on the registry value alone could un-claim live work.
   *
   * Each agent is judged against the stale limit of its role in the team policy;
   * `timeoutMinutes` is an explicit flat limit that overrides the policy for every agent.
   * `scope` narrows the sweep to the named agents and/or names containing `namePattern`;
   * unscoped, every agent is judged.
   *
   * A task submitted for review (`needs_review`) is never reclaimed: the submitter has no
   * heartbeat to send, and un-claiming it would unqueue the review. An exhausted budget survives
   * a reclaim. With `dryRun` nothing is written; `details` lists what a real sweep would reclaim.
   */
  async reclaimStaleTasks(
    timeoutMinutes?: number,
    options?: { dryRun?: boolean; scope?: ReclaimScope }
  ): Promise<ReclaimResult> {
    const dryRun = options?.dryRun === true;
    try {
      // Never bootstrap the registry from a background sweep: if no registry exists, there is
      // nothing to reclaim (and we must not create one in a repo that never opted in).
      if (!(await this.agentStore.registryExists())) {
        return {
          reclaimed: 0,
          dryRun,
          details: [],
          failures: [],
          orphanClaimsFreed: 0,
          deadSubmissionsFreed: 0,
        };
      }

      const agents = await this.agentStore.listAgents();
      const now = Date.now();
      const stalePolicy = (await this.ctx.opsPolicy.get()).stale;
      const limitMinutes = (a: Agent): number =>
        timeoutMinutes ?? staleMinutesFor(stalePolicy, a.role);
      const details: StaleTaskDetail[] = [];
      const failures: ReclaimResult["failures"] = [];
      let reclaimedCount = 0;

      // Skip agents that never heartbeated. This intentionally includes subagents
      // (parentAgentId) that inherit the parent's task claim without ever heartbeating
      // themselves: their parent's heartbeat governs the shared claim.
      const candidates = agents.filter(
        (a) =>
          reclaimable(a) &&
          !isExternalWorker(a) &&
          inReclaimScope(a, options?.scope) &&
          a.lastHeartbeat &&
          ageMs(a.lastHeartbeat, now) >= limitMinutes(a) * 60_000
      );

      const resolved =
        candidates.length > 0
          ? await this.ctx.heartbeatResolver.resolve(agents, candidates)
          : new Map<string, { lastHeartbeat?: string; progress?: number }>();

      for (const agent of candidates) {
        const latest = resolved.get(agent.id)?.lastHeartbeat ?? agent.lastHeartbeat;
        const limit = limitMinutes(agent);
        if (ageMs(latest, now) < limit * 60_000) continue;

        const taskId = agent.currentTaskId as string;
        const detail: StaleTaskDetail = {
          agentId: agent.id,
          taskId,
          title: agent.currentTaskTitle,
          heartbeatAgeMinutes: Math.floor(ageMs(latest, now) / 60_000),
          staleAfterMinutes: limit,
          lastProgress: resolved.get(agent.id)?.progress,
        };
        if (dryRun) {
          details.push(detail);
          continue;
        }

        const outcome = await this.reclaimOne(agent, taskId, limit, agents, failures);
        if (outcome === "skipped") continue;

        details.push(detail);
        reclaimedCount++;
      }

      const orphanClaimsFreed = await this.sweepOrphanClaims(dryRun, failures);
      const deadSubmissionsFreed = await this.sweepDeadSubmissions(
        agents,
        options?.scope,
        dryRun,
        failures
      );
      return {
        reclaimed: reclaimedCount,
        dryRun,
        details,
        failures,
        orphanClaimsFreed,
        deadSubmissionsFreed,
      };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /**
   * Reclaim one silent holder: re-judge it on its fresh record, end the claim (board, then one
   * atomic registry commit guarded against the agent having moved on), audit it. `skipped` when
   * the agent is no longer a candidate.
   */
  private async reclaimOne(
    agent: Agent,
    taskId: string,
    limit: number,
    registry: Agent[],
    failures: ReclaimResult["failures"]
  ): Promise<"reclaimed" | "skipped"> {
    const stillStale = (fresh: Agent): boolean =>
      fresh.currentTaskId === taskId &&
      reclaimable(fresh) &&
      fresh.lastHeartbeat === agent.lastHeartbeat;
    const released = (fresh: Agent): Agent => ({
      ...fresh,
      currentTaskId: undefined,
      currentTaskTitle: undefined,
      status: agentStatusAfterReclaim(fresh),
    });

    // The agent is re-read first, and its board item re-read with it: one that moved on, or
    // beat on its item (the hot path writes no registry record) since it was judged stale
    // keeps its claim.
    const current = await this.agentStore.getAgent(agent.id);
    if (!current || !stillStale(current)) return "skipped";
    const beat = (
      await this.ctx.heartbeatResolver.resolve(
        registry.map((a) => (a.id === current.id ? current : a)),
        [current]
      )
    ).get(current.id)?.lastHeartbeat;
    if (ageMs(beat ?? current.lastHeartbeat, Date.now()) < limit * 60_000) return "skipped";

    const issueNumber = parseTaskId(taskId);
    if (issueNumber === undefined) {
      // No claim can exist for an unparsable id: only the pointer is released.
      try {
        await this.agentStore.updateAgent(agent.id, (fresh) =>
          stillStale(fresh) ? released(fresh) : fresh
        );
      } catch (error) {
        if (error instanceof AgentNotFoundError) return "skipped";
        throw error;
      }
      return "reclaimed";
    }

    try {
      const end = await this.ctx.endClaim({
        issueNumber,
        holders: [agent.id],
        agentIds: [agent.id],
        boardStatus: "released",
        mutateAgent: (fresh) => (stillStale(fresh) ? released(fresh) : undefined),
        // The guard is won in the registry before the board item is touched: a refused reclaim
        // (the agent moved on) leaves the board exactly as the live holder keeps it. If the board
        // clear then fails the claim and the pointer are put back, so the next sweep retries.
        guarded: {
          undo: async ({ claim }) => {
            const restore = (fresh: Agent): Agent => ({
              ...fresh,
              currentTaskId: taskId,
              currentTaskTitle: current.currentTaskTitle,
              status: current.status,
              lastHeartbeat: current.lastHeartbeat,
            });
            if (claim) {
              await this.agentStore.acquireIssueClaimWithAgent(claim, (fresh) =>
                fresh.currentTaskId === undefined
                  ? restore(fresh)
                  : {
                      refuse: {
                        code: "TASK_ALREADY_HELD",
                        message: `${fresh.id} moved on to ${fresh.currentTaskId}`,
                      },
                    }
              );
            } else {
              await this.agentStore.updateAgent(agent.id, (fresh) =>
                fresh.currentTaskId === undefined ? restore(fresh) : fresh
              );
            }
          },
        },
      });
      if (!end.ended) return "skipped";
    } catch (error) {
      if (error instanceof ClaimLostError) {
        // Somebody else holds the issue now: the stale agent's pointer is released and the
        // holder's claim stays untouched.
        await this.agentStore
          .updateAgent(agent.id, (fresh) => (stillStale(fresh) ? released(fresh) : fresh))
          .catch((e) => {
            if (!(e instanceof AgentNotFoundError)) throw e;
          });
      } else {
        // The claim stays in the registry (and the agent keeps pointing at it): the next sweep
        // retries, nothing is half-released.
        this.ctx.logger.warn(
          `Could not reclaim task #${issueNumber} from ${agent.id}; the next sweep retries`,
          error
        );
        failures.push({
          agentId: agent.id,
          taskId,
          reason: `claim not ended, retried by the next sweep: ${reasonOf(error)}`,
        });
        return "skipped";
      }
    }

    // Audit trail: humans and other agents see why the task was released.
    await this.ctx.commentBestEffort(
      issueNumber,
      [
        "## Agent Task Auto-Reclaimed",
        "",
        `**Agent:** ${agent.name} (\`${agent.id}\`)`,
        `**Task:** #${taskId}`,
        `**Reason:** No heartbeat for more than ${limit} min`,
        `**Reclaimed at:** ${new Date().toISOString()}`,
        "",
        "The task has been returned to the unclaimed pool and can be picked up by another agent.",
      ].join("\n")
    );

    domainEventBus.publish(
      TaskReclaimedEvent.create({
        issueNumber,
        previousAgentId: agent.id,
        reason: `No heartbeat for more than ${limit} min`,
      })
    );
    return "reclaimed";
  }

  /**
   * End the submissions that can never be reviewed. A `needs_review` agent is never reclaimed
   * for silence (the review is queued, not abandoned), but a submission whose issue is off every
   * board, or closed with no board item still in `review`, has no review to wait for and no
   * command could end it. A closed issue whose item still shows `review` is kept: a merged PR
   * closes its issue before `approve_task` settles it. Only the agent's own record is changed:
   * a submitter holds no issue claim, and a reviewer's claim stays with its holder.
   * Returns how many were ended (or, on a dry run, would be).
   */
  private async sweepDeadSubmissions(
    agents: readonly Agent[],
    scope: ReclaimScope | undefined,
    dryRun: boolean,
    failures: ReclaimResult["failures"]
  ): Promise<number> {
    const submitters = agents.filter(
      (a) =>
        a.status === "needs_review" &&
        a.currentTaskId !== undefined &&
        parseTaskId(a.currentTaskId) !== undefined &&
        !isExternalWorker(a) &&
        inReclaimScope(a, scope)
    );
    let freed = 0;
    for (const agent of submitters) {
      const taskId = agent.currentTaskId as string;
      const issueNumber = parseTaskId(taskId) as number;
      try {
        const state = await this.ctx.submissionState(issueNumber);
        if (state.onBoard && !(state.closed && !state.inReview)) continue;
        if (dryRun || (await this.ctx.endDeadSubmission(agent.id, taskId))) {
          freed++;
          if (dryRun) continue;
          await this.ctx.commentBestEffort(
            issueNumber,
            [
              "## Agent Submission Ended",
              "",
              `**Agent:** ${agent.name} (\`${agent.id}\`)`,
              `**Reason:** ${state.onBoard ? "the issue is closed and no board item is in review" : "the issue is on no project board"}; the submission can no longer be reviewed.`,
              `**Ended at:** ${new Date().toISOString()}`,
            ].join("\n")
          );
        }
      } catch (error) {
        failures.push({
          agentId: agent.id,
          taskId,
          reason: `dead submission not ended: ${reasonOf(error)}`,
        });
      }
    }
    return freed;
  }

  /**
   * Free every registry claim whose holder no longer holds it: the holder is deregistered or its
   * task pointer names another task. Claim and pointer are ONE commit, so such a claim is an
   * orphan by construction; left in place it hides the issue from the pool for everyone.
   * Returns how many were freed (or, on a dry run, would be).
   */
  private async sweepOrphanClaims(
    dryRun: boolean,
    failures: ReclaimResult["failures"]
  ): Promise<number> {
    const [claims, agents] = await Promise.all([
      this.agentStore.listIssueClaims(),
      this.agentStore.listAgents(),
    ]);
    const byId = new Map(agents.map((a) => [a.id, a]));
    const orphans = claims.filter((claim) => isOrphanClaim(claim, byId.get(claim.agentId)));
    if (dryRun) return orphans.length;

    let freed = 0;
    for (const claim of orphans) {
      // The board is cleared before the guarded commit: re-read the holder so one that took the
      // task since the listing keeps its claim.
      const holder = await this.agentStore.getAgent(claim.agentId);
      if (holder?.currentTaskId === String(claim.issueNumber)) continue;
      try {
        await this.ctx.endClaim({
          issueNumber: claim.issueNumber,
          holders: [claim.agentId],
          agentIds: [claim.agentId],
          boardStatus: "released",
          // Re-judged on the fresh record: a holder that took the task since keeps its claim.
          mutateAgent: (fresh) =>
            fresh.currentTaskId === String(claim.issueNumber) ? undefined : fresh,
        });
        freed++;
      } catch (error) {
        if (error instanceof ClaimLostError) continue;
        failures.push({
          agentId: claim.agentId,
          taskId: String(claim.issueNumber),
          reason: `orphan claim not freed: ${reasonOf(error)}`,
        });
      }
    }
    return freed;
  }

  /**
   * Free an orphan claim on `taskId`: a registry claim and/or board
   * `agent_claimed_by` whose holder no longer holds the task (the holder was
   * deregistered, or a checkout died between its board write and its agent
   * update). Nobody could release such a claim, so the issue stays out of the
   * pool.
   *
   * Never frees a claim a registered agent still holds (`CLAIM_HELD`): that one
   * is released by its holder (`release_task`) or reclaimed when stale. With
   * `dryRun` nothing is written and `released` lists what would be freed.
   */
  async releaseOrphanClaim(
    taskId: string,
    options: { projectId?: string; dryRun?: boolean } = {}
  ): Promise<OrphanClaimRelease> {
    const dryRun = options.dryRun === true;
    const refuse = (code: TaskRefusalCode, message: string): OrphanClaimRelease => ({
      success: false,
      dryRun,
      code,
      message,
      released: [],
      failures: [],
    });
    try {
      const issueNumber = parseTaskId(taskId);
      if (issueNumber === undefined)
        return { ...invalidTaskId(taskId), dryRun, released: [], failures: [] };

      const record = await this.agentStore.getIssueClaim(issueNumber);
      const boardClaims = (await this.ctx.board.readClaimItems(issueNumber)).filter(
        (item) =>
          item.claimant !== undefined &&
          (options.projectId === undefined || item.projectId === options.projectId)
      );
      const holders = new Set<string>();
      if (record) holders.add(record.agentId);
      for (const item of boardClaims) if (item.claimant) holders.add(item.claimant);
      if (holders.size === 0) {
        return {
          success: true,
          dryRun,
          message: `Nothing holds task ${taskId}: no registry claim and no board claim`,
          released: [],
          failures: [],
        };
      }

      for (const holder of holders) {
        const agent = await this.agentStore.getAgent(holder);
        if (agent?.currentTaskId === taskId) {
          return refuse(
            "CLAIM_HELD",
            `${holder} still holds task ${taskId}: it is not an orphan. ${holder} releases it with release_task; ` +
              `if ${holder} is silent, reclaim_stale frees it once it is stale.`
          );
        }
      }

      const released: OrphanClaimRelease["released"] = [
        ...(record ? [{ layer: "registry" as const, holder: record.agentId }] : []),
        ...boardClaims.map((item) => ({
          layer: "board" as const,
          holder: item.claimant as string,
          projectId: item.projectId,
          itemId: item.id,
        })),
      ];
      if (dryRun) {
        return {
          success: true,
          dryRun,
          message: `Would free ${countOf(released.length, "orphan claim")} on task ${taskId}`,
          released,
          failures: [],
        };
      }

      const failures: OrphanClaimRelease["failures"] = [];
      const status = record?.kind === "review" ? "review" : "unclaimed";
      for (const item of boardClaims) {
        try {
          await this.ctx.board.clearClaim(item.projectId, item.id, status);
        } catch (error) {
          failures.push({ target: `board item ${item.id}`, reason: reasonOf(error) });
        }
      }
      this.ctx.heartbeats.forget(issueNumber);
      if (record) {
        try {
          await this.agentStore.releaseIssueClaim(issueNumber, [record.agentId]);
        } catch (error) {
          failures.push({ target: "registry claim", reason: reasonOf(error) });
        }
      }
      return {
        success: failures.length === 0,
        dryRun,
        ...(failures.length > 0 ? { code: "RELEASE_FAILED" as const } : {}),
        message:
          failures.length === 0
            ? `Freed ${countOf(released.length, "orphan claim")} on task ${taskId}`
            : `Freed part of the orphan claim on task ${taskId}; retry release_claim for the rest`,
        released,
        failures,
      };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }
}
