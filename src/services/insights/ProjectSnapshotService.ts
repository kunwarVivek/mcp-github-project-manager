import type { Agent } from "../../domain/agent-orchestration-types";
import type { ProjectSnapshot, SnapshotAgent } from "../../domain/insights/snapshot";
import type { AgentStore } from "../../infrastructure/agent/AgentStore";
import type {
  GitHubProjectSnapshotRepository,
  SnapshotReadOptions,
} from "../../infrastructure/github/repositories/GitHubProjectSnapshotRepository";
import { getLogger } from "../../infrastructure/logger";
import type { UnpaidDebitLedger } from "../agent/UnpaidDebitLedger";

/** Detectors and briefs of one request share a snapshot for this long. */
export const SNAPSHOT_DEFAULT_TTL_MS = 30_000;

export interface SnapshotTakeOptions extends Omit<SnapshotReadOptions, "now"> {
  /** Bypass the memo and read GitHub again. */
  fresh?: boolean;
}

export interface ProjectSnapshotServiceOptions {
  ttlMs?: number;
  /** Clock, injectable for tests. */
  now?: () => Date;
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
    parentId: agent.parentAgentId,
    budget: budget
      ? {
          used: budget.usedTokens,
          total: budget.totalTokens,
          warningFraction: budget.warningFraction,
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
  private readonly logger = getLogger("ProjectSnapshotService");

  constructor(
    private readonly repository: GitHubProjectSnapshotRepository,
    private readonly agentStore: AgentStore,
    private readonly ledger?: UnpaidDebitLedger,
    options: ProjectSnapshotServiceOptions = {}
  ) {
    this.ttlMs = options.ttlMs ?? SNAPSHOT_DEFAULT_TTL_MS;
    this.now = options.now ?? (() => new Date());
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
    const [data, registry] = await Promise.all([
      this.repository.read(projectId, { ...caps, now: this.now() }),
      this.agentStore.listAgents().then(
        (agents) => ({ agents }),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          this.logger.warn(`Agent registry unreadable for snapshot: ${message}`);
          return { error: message };
        }
      ),
    ]);

    const agents = "agents" in registry ? registry.agents : [];
    const byId = new Map(agents.map((a) => [a.id, a]));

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
        truncation: data.truncation,
        totals: data.totals,
      },
      items: data.items,
      milestones: data.milestones,
      iterations: data.iterations,
      pullRequests: data.pullRequests,
      agents: agents.map((a) => toSnapshotAgent(a, byId)),
      platform: {
        unpaidDebitCount: this.ledger?.size,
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
    };
  }
}
