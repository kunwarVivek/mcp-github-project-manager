import type { Agent } from "../../domain/agent-orchestration-types";
import { reworkKey } from "../../domain/insights/rework";
import type {
  ProjectSnapshot,
  SnapshotAgent,
  SnapshotItem,
  SnapshotPlatform,
  SnapshotPrd,
} from "../../domain/insights/snapshot";
import type { AgentStore } from "../../infrastructure/agent/AgentStore";
import type {
  GitHubProjectSnapshotRepository,
  SnapshotReadOptions,
} from "../../infrastructure/github/repositories/GitHubProjectSnapshotRepository";
import { getLogger } from "../../infrastructure/logger";
import { isExternalWorker } from "../agent/AgentStaleness";
import type { UnpaidDebitLedger } from "../agent/UnpaidDebitLedger";
import { isInReview } from "../briefs/helpers";
import type { ReworkScanResult } from "./ReworkScanner";

/** Detectors and briefs of one request share a snapshot for this long. */
export const SNAPSHOT_DEFAULT_TTL_MS = 30_000;

export interface SnapshotTakeOptions extends Omit<SnapshotReadOptions, "now"> {
  /** Bypass the memo and read GitHub again. */
  fresh?: boolean;
}

/** Where the repository's open PRD issues come from (`PrdIssueReader` satisfies it). */
export interface PrdSource {
  listOpenPrds(): Promise<SnapshotPrd[]>;
}

export interface ProjectSnapshotServiceOptions {
  ttlMs?: number;
  /** Source of the open `prd` issues; without one the snapshot carries no `prds`. */
  prds?: PrdSource;
  /** Clock, injectable for tests. */
  now?: () => Date;
  /** Exact rejection counts for in-review items (`ReworkScanner` satisfies it); absent = the snapshot's lower bound stands. */
  rework?: ReworkSource;
}

/** Where exact rejection counts of in-review items come from. */
export interface ReworkSource {
  scan(items: readonly SnapshotItem[]): Promise<ReworkScanResult>;
}

interface MemoEntry {
  expiresAt: number;
  snapshot: Promise<ProjectSnapshot>;
}

/** Root of the parent chain (a subagent draws on its root's budget); cycle-safe. */
function budgetOwner(agent: Agent, byId: ReadonlyMap<string, Agent>): Agent {
  const seen = new Set<string>([agent.id]);
  let current = agent;
  while (current.parentAgentId) {
    const parent = byId.get(current.parentAgentId);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    current = parent;
  }
  return current;
}

function toSnapshotAgent(agent: Agent, byId: ReadonlyMap<string, Agent>): SnapshotAgent {
  const owner = budgetOwner(agent, byId);
  const budget = owner.budget;
  return {
    id: agent.id,
    name: agent.name,
    role: agent.role,
    status: agent.status,
    currentTaskId: agent.currentTaskId,
    lastHeartbeat: agent.lastHeartbeat,
    registeredAt: agent.registeredAt,
    ...(isExternalWorker(agent) ? { external: true } : {}),
    parentId: agent.parentAgentId,
    budget: budget
      ? {
          used: budget.usedTokens,
          total: budget.totalTokens,
          hardStop: budget.hardStop,
          warningFraction: budget.warningFraction,
          lastResetAt: budget.lastResetAt,
          ownerId: owner.id,
        }
      : undefined,
  };
}

/**
 * ONE bounded read of everything the insight detectors and briefs consume:
 * GitHub board/PR/milestone data merged with the agent registry and budgets.
 *
 * `take` memoizes per (project, caps) for a short TTL — in-flight reads are
 * shared too — so several detectors and briefs in one request cost one read.
 * A failed read is never memoized. The returned snapshot is shared: treat it
 * as read-only.
 *
 * A registry that cannot be read does not fail the snapshot: `agents` is empty
 * and `platform.registryError` says why, so detectors can tell "no agents"
 * from "unknown".
 */
export class ProjectSnapshotService {
  private readonly memo = new Map<string, MemoEntry>();
  private readonly ttlMs: number;
  private readonly now: () => Date;
  private readonly prds: PrdSource | undefined;
  private readonly rework: ReworkSource | undefined;
  private readonly logger = getLogger("ProjectSnapshotService");

  constructor(
    private readonly repository: GitHubProjectSnapshotRepository,
    private readonly agentStore: AgentStore,
    private readonly ledger?: UnpaidDebitLedger,
    options: ProjectSnapshotServiceOptions = {}
  ) {
    this.ttlMs = options.ttlMs ?? SNAPSHOT_DEFAULT_TTL_MS;
    this.now = options.now ?? (() => new Date());
    this.prds = options.prds;
    this.rework = options.rework;
  }

  take(projectId: string, options: SnapshotTakeOptions = {}): Promise<ProjectSnapshot> {
    const { fresh, ...caps } = options;
    const key = `${projectId}|${caps.maxItems ?? ""}|${caps.maxPullRequests ?? ""}|${caps.maxMilestones ?? ""}`;
    const nowMs = this.now().getTime();

    const hit = this.memo.get(key);
    if (!fresh && hit && hit.expiresAt > nowMs) return hit.snapshot;

    const snapshot = this.build(projectId, caps);
    this.memo.set(key, { expiresAt: nowMs + this.ttlMs, snapshot });
    snapshot.catch(() => {
      if (this.memo.get(key)?.snapshot === snapshot) this.memo.delete(key);
    });
    return snapshot;
  }

  /** Drop memoized snapshots (all, or one project's). */
  invalidate(projectId?: string): void {
    for (const key of [...this.memo.keys()]) {
      if (projectId === undefined || key.startsWith(`${projectId}|`)) this.memo.delete(key);
    }
  }

  private async build(
    projectId: string,
    caps: Omit<SnapshotReadOptions, "now">
  ): Promise<ProjectSnapshot> {
    const [data, registry, prds] = await Promise.all([
      this.repository.read(projectId, { ...caps, now: this.now() }),
      this.agentStore.listAgents().then(
        (agents) => ({ agents }),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          this.logger.warn(`Agent registry unreadable for snapshot: ${message}`);
          return { error: message };
        }
      ),
      this.prds?.listOpenPrds().catch((error: unknown) => {
        this.logger.warn(
          `PRD issues unreadable for snapshot: ${error instanceof Error ? error.message : String(error)}`
        );
        return undefined;
      }),
    ]);

    const agents = "agents" in registry ? registry.agents : [];
    const byId = new Map(agents.map((a) => [a.id, a]));
    const { items, truncation } = await this.withExactRework(data.items, data.truncation);

    return {
      meta: {
        projectId: data.projectId,
        title: data.title,
        repo: data.repo,
        takenAt: data.takenAt,
        graphqlCost: data.graphqlCost,
        rateLimitRemaining: data.rateLimitRemaining,
        rateLimitLimit: data.rateLimitLimit,
        rateLimitResetAt: data.rateLimitResetAt,
        pages: data.pages,
        truncation,
        totals: data.totals,
      },
      items,
      milestones: data.milestones,
      iterations: data.iterations,
      pullRequests: data.pullRequests,
      agents: agents.map((a) => toSnapshotAgent(a, byId)),
      platform: {
        unpaidDebitCount: this.ledger?.size,
        unpaidDebits: this.unpaidDebits(),
        claimDrift: {
          registryClaims: agents.flatMap((a) =>
            a.currentTaskId ? [{ agentId: a.id, taskId: a.currentTaskId }] : []
          ),
          boardClaims: data.items.flatMap((i) =>
            i.claimedBy ? [{ number: i.number, claimedBy: i.claimedBy }] : []
          ),
        },
        registryError: "error" in registry ? registry.error : undefined,
      },
      ...(prds === undefined ? {} : { prds }),
    };
  }

  /**
   * Replace the snapshot's lower-bound rejection count of in-review items whose thread outgrew
   * the snapshot's comment window with the scan's exact one. A scan the budget (or an error)
   * cut leaves those items as they were and says so in `truncation`.
   */
  private async withExactRework(
    items: SnapshotItem[],
    truncation: ProjectSnapshot["meta"]["truncation"]
  ): Promise<{ items: SnapshotItem[]; truncation: ProjectSnapshot["meta"]["truncation"] }> {
    if (this.rework === undefined) return { items, truncation };
    const overflowed = items.filter(
      (i) => i.state === "open" && isInReview(i) && i.rejectionsPartial === true
    );
    if (overflowed.length === 0) return { items, truncation };

    let result: ReworkScanResult;
    try {
      result = await this.rework.scan(overflowed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Rework scan failed: ${message}`);
      result = { counts: new Map(), skipped: overflowed.length };
    }
    const exact = items.map((item) => {
      const count = result.counts.get(reworkKey(item));
      if (count === undefined) return item;
      const { rejectionsPartial: _partial, ...counted } = item;
      return { ...counted, rejectionCount: count };
    });
    if (result.skipped === 0) return { items: exact, truncation };
    return {
      items: exact,
      truncation: {
        ...truncation,
        rework: true,
        notes: [
          ...truncation.notes,
          `Rework scan hit its budget: ${result.skipped} in-review item(s) show a lower-bound rejection count (10 most recent comments).`,
        ],
      },
    };
  }

  /** The ledger's parked debits, one row per spending agent. */
  private unpaidDebits(): SnapshotPlatform["unpaidDebits"] {
    if (!this.ledger) return undefined;
    const byAgent = new Map<string, NonNullable<SnapshotPlatform["unpaidDebits"]>[number]>();
    for (const debit of this.ledger.pending()) {
      const row = byAgent.get(debit.agentId);
      if (row) row.tokens += debit.tokens;
      else {
        byAgent.set(debit.agentId, {
          agentId: debit.agentId,
          tokens: debit.tokens,
          ...(debit.budgetOwnerId === undefined ? {} : { budgetOwnerId: debit.budgetOwnerId }),
        });
      }
    }
    return [...byAgent.values()];
  }
}
