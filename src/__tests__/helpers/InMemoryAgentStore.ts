import { vi } from "vitest";
import type { Agent } from "../../domain/agent-orchestration-types";
import {
  AgentAlreadyExistsError,
  AgentKeyInUseError,
  AgentNotFoundError,
  agentKeyOf,
} from "../../infrastructure/agent/AgentStore";
import {
  type AtomicAcquisition,
  applyAtomicAcquire,
  applyAtomicEnd,
  type ClaimEnd,
  type Refuse,
} from "../../infrastructure/agent/ClaimTransitions";
import type {
  ClaimAcquisition,
  ClaimsDocument,
  IssueClaim,
} from "../../infrastructure/agent/IssueClaimStore";

/**
 * A stateful stand-in for `AgentStore` with the same field-level contract:
 * `updateAgent` runs its mutator on the record as stored at write time and
 * throws `AgentNotFoundError` for an unknown id.
 *
 * `updateAgent` reads through `getAgent`, so a test may still pin what an
 * agent looks like with `store.getAgent.mockResolvedValue(...)`.
 */
export class InMemoryAgentStore {
  readonly agents: Map<string, Agent>;
  /** Every record an `updateAgent`/`createAgent` committed, in order. */
  readonly writes: Agent[] = [];

  constructor(initial: Agent[] = []) {
    this.agents = new Map(initial.map((a) => [a.id, structuredClone(a)]));
  }

  readonly getAgent = vi.fn(async (id: string): Promise<Agent | undefined> => {
    const found = this.agents.get(id);
    return found ? structuredClone(found) : undefined;
  });

  readonly listAgents = vi.fn(
    async (): Promise<Agent[]> => structuredClone([...this.agents.values()])
  );

  readonly getChildren = vi.fn(
    async (parentId: string): Promise<Agent[]> =>
      structuredClone([...this.agents.values()].filter((a) => a.parentAgentId === parentId))
  );

  readonly removeAgent = vi.fn(async (id: string): Promise<boolean> => this.agents.delete(id));

  readonly removeSubagents = vi.fn(async (parentId: string): Promise<number> => {
    const doomed = new Set<string>();
    for (let grew = true; grew; ) {
      grew = false;
      for (const a of this.agents.values()) {
        const parent = a.parentAgentId;
        if (parent && (parent === parentId || doomed.has(parent)) && !doomed.has(a.id)) {
          doomed.add(a.id);
          grew = true;
        }
      }
    }
    for (const id of doomed) this.agents.delete(id);
    return doomed.size;
  });

  /** Issue-level claims, keyed by issue number (the registry's `claims.json`). */
  readonly claims = new Map<number, IssueClaim>();

  readonly listIssueClaims = vi.fn(
    async (): Promise<IssueClaim[]> => structuredClone([...this.claims.values()])
  );

  readonly getIssueClaim = vi.fn(async (issueNumber: number): Promise<IssueClaim | undefined> => {
    const found = this.claims.get(issueNumber);
    return found ? structuredClone(found) : undefined;
  });

  readonly acquireIssueClaim = vi.fn(async (claim: IssueClaim): Promise<ClaimAcquisition> => {
    const existing = this.claims.get(claim.issueNumber);
    if (existing && existing.agentId !== claim.agentId) {
      return { acquired: false, holder: structuredClone(existing) };
    }
    this.claims.set(claim.issueNumber, structuredClone(claim));
    return { acquired: true, claim };
  });

  readonly releaseIssueClaim = vi.fn(
    async (issueNumber: number, holders?: readonly string[]): Promise<IssueClaim | undefined> => {
      const existing = this.claims.get(issueNumber);
      if (!existing || (holders && !holders.includes(existing.agentId))) return undefined;
      this.claims.delete(issueNumber);
      return existing;
    }
  );

  readonly registryExists = vi.fn(async (): Promise<boolean> => true);

  readonly createAgent = vi.fn(async (agent: Agent): Promise<void> => {
    if (this.agents.has(agent.id)) throw new AgentAlreadyExistsError(agent.id);
    const holder = agent.agentKey
      ? [...this.agents.values()].find((a) => agentKeyOf(a) === agent.agentKey)
      : undefined;
    if (holder) throw new AgentKeyInUseError(agent.agentKey as string, holder.id);
    this.agents.set(agent.id, structuredClone(agent));
    this.writes.push(structuredClone(agent));
  });

  readonly updateAgent = vi.fn(
    async (id: string, mutator: (fresh: Agent) => Agent): Promise<Agent> => {
      const current = this.agents.get(id) ?? (await this.getAgent(id));
      if (!current) throw new AgentNotFoundError(id);
      const next = mutator(structuredClone(current));
      // Like the real store: an unchanged record is not a write.
      if (JSON.stringify(next) === JSON.stringify(current)) return next;
      this.agents.set(id, structuredClone(next));
      this.writes.push(structuredClone(next));
      return next;
    }
  );

  /** The claims and agents as the pure atomic transitions see them. */
  private async snapshot(
    ids: readonly string[]
  ): Promise<{ doc: ClaimsDocument; agents: Agent[] }> {
    for (const id of ids) {
      // A test may pin an agent with `getAgent.mockResolvedValue(...)` without registering it.
      if (!this.agents.has(id)) {
        const pinned = await this.getAgent(id);
        if (pinned) this.agents.set(id, structuredClone(pinned));
      }
    }
    return {
      doc: {
        version: 1,
        claims: Object.fromEntries(
          [...this.claims].map(([issue, claim]) => [String(issue), structuredClone(claim)])
        ),
      },
      agents: structuredClone([...this.agents.values()]),
    };
  }

  /** Commit the transition's result: claim table and every agent record it changed. */
  private commit(doc: ClaimsDocument, agents: Agent[]): void {
    this.claims.clear();
    for (const claim of Object.values(doc.claims)) this.claims.set(claim.issueNumber, claim);
    for (const next of agents) {
      const before = this.agents.get(next.id);
      if (JSON.stringify(before) === JSON.stringify(next)) continue;
      this.agents.set(next.id, structuredClone(next));
      this.writes.push(structuredClone(next));
    }
  }

  /** Like the real store: claim and agent record change together, or neither does. */
  readonly acquireIssueClaimWithAgent = vi.fn(
    async (
      claim: IssueClaim,
      mutateAgent: (fresh: Agent) => Agent | Refuse
    ): Promise<AtomicAcquisition> => {
      const { doc, agents } = await this.snapshot([claim.agentId]);
      const outcome = applyAtomicAcquire(doc, agents, claim, mutateAgent, () => {
        throw new AgentNotFoundError(claim.agentId);
      });
      if (outcome.acquired) this.commit(doc, agents);
      return outcome;
    }
  );

  readonly releaseIssueClaimWithAgent = vi.fn(
    async (
      issueNumber: number,
      holders: readonly string[],
      agentIds: readonly string[],
      mutateAgent: (fresh: Agent, held: IssueClaim | undefined) => Agent | undefined
    ): Promise<ClaimEnd> => {
      const { doc, agents } = await this.snapshot(agentIds);
      const end = applyAtomicEnd(doc, agents, issueNumber, holders, agentIds, mutateAgent);
      if (end.ended) this.commit(doc, agents);
      return end;
    }
  );
}
