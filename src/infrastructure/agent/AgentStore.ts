import { z } from "zod";
import type { Agent } from "../../domain/agent-orchestration-types.js";
import {
  AGENT_REGISTRY_BRANCH,
  AGENT_REGISTRY_FILE,
  type AgentBudget,
  AgentBudgetSchema,
  AgentSchema,
  agentKey,
} from "../../domain/agent-orchestration-types.js";
import { spentTokens } from "../../domain/claim-state-machine.js";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory.js";
import {
  type AtomicAcquisition,
  applyAtomicAcquire,
  applyAtomicEnd,
  type ClaimEnd,
  type Refuse,
} from "./ClaimTransitions.js";
import {
  type ClaimAcquisition,
  type ClaimsDocument,
  type IssueClaim,
  IssueClaimStore,
  issueClaimsFileOptions,
} from "./IssueClaimStore.js";
import { LegacyAgentRegistry } from "./LegacyAgentRegistry.js";
import { commitRegistryFiles, type RegistryFileSlot } from "./RegistryAtomicCommit.js";
import { RegistryBranchFile, type RegistryBranchFileOptions } from "./RegistryBranchFile.js";
import { registryReadGuard } from "./RegistryReadGuard.js";
import {
  errorMessage,
  httpStatus,
  isContentsWriteConflict,
  isRuleRejection,
  RegistryContentionError,
} from "./WriteConflict.js";
import { WriteReplay } from "./WriteReplay.js";

const AgentRegistrySchema = AgentSchema.array();

/** Human-readable location of the registry, used in every message. */
const REGISTRY_LOCATION = `${AGENT_REGISTRY_BRANCH}:${AGENT_REGISTRY_FILE}`;

/** A registry read: the agents and the blob sha the next write must present. */
interface RegistryState {
  agents: Agent[];
  sha: string;
}

export interface AgentStoreOptions {
  /** Write attempts before a contended registry write throws. */
  maxWriteAttempts?: number;
  /** Wait between attempts; tests inject an instant one. */
  sleep?: (ms: number) => Promise<void>;
}

/** The agent addressed by an update is not (or no longer) registered. */
export class AgentNotFoundError extends Error {
  readonly agentId: string;

  constructor(agentId: string) {
    super(`Agent not found: ${agentId}`);
    this.name = "AgentNotFoundError";
    this.agentId = agentId;
  }
}

/** A create-only registration collided with an existing agent id. */
export class AgentAlreadyExistsError extends Error {
  readonly agentId: string;

  constructor(agentId: string) {
    super(`Agent already registered: ${agentId}`);
    this.name = "AgentAlreadyExistsError";
    this.agentId = agentId;
  }
}

/** A create-only registration found another record already holding the same identity (`agentKey`). */
export class AgentKeyInUseError extends Error {
  readonly agentKey: string;
  readonly existingId: string;

  constructor(key: string, existingId: string) {
    super(`Agent identity ${key} is already registered as ${existingId}`);
    this.name = "AgentKeyInUseError";
    this.agentKey = key;
    this.existingId = existingId;
  }
}

/** A principal already owns the most live agents it may (`PRINCIPAL_MAX_AGENTS`). */
export class PrincipalAgentLimitError extends Error {
  readonly principal: string;
  readonly limit: number;

  constructor(principal: string, limit: number) {
    super(`Principal ${principal} already owns ${limit} live agents`);
    this.name = "PrincipalAgentLimitError";
    this.principal = principal;
    this.limit = limit;
  }
}

/** The budget of a deregistered identity, with the principal that owned it (absent for stdio). */
export type RememberedBudget = AgentBudget & { ownerPrincipal?: string };

const RememberedBudgetSchema = AgentBudgetSchema.extend({ ownerPrincipal: z.string().optional() });

/** The budget without the owner tag the spend file adds. */
function budgetOf(remembered: RememberedBudget): AgentBudget {
  const { ownerPrincipal: _owner, ...budget } = remembered;
  return budget;
}

/** The identity of a stored record; a record from before identities derives it from its name, runtime and owner. */
export function agentKeyOf(agent: Agent): string {
  return agent.agentKey ?? agentKey(agent.name, agent.runtime, agent.ownerPrincipal ?? "local");
}

/**
 * GitHub-backed agent registry.
 *
 * ## Storage
 *
 * The registry is the file `registry.json` on the orphan branch
 * `agent-registry`, written through the GitHub Contents API. Unlike an issue
 * body, `PUT /contents` is a compare-and-swap: the request carries the blob
 * sha that was read, and GitHub rejects it (409) if the file changed since.
 * There is therefore no write-then-verify window in which two writers can both
 * succeed and one silently disappears.
 *
 * ## Concurrency
 *
 * All mutations go through {@link mutateAgents}: read the file and its sha,
 * apply the mutator, write with that sha. On a sha conflict the mutator is
 * re-applied to the FRESH list (so a concurrent writer's changes are kept) and
 * the write retried with jittered backoff, a bounded number of times;
 * exhaustion throws. A mutator that changes nothing writes nothing.
 *
 * A write GitHub answers with a 5xx (or whose connection broke) may have landed. It is replayed
 * through the same loop, a few times (see {@link WriteReplay}); the replay's mutator then runs on a
 * state that may already hold its own write, so a mutator that can tell (create, remove) treats
 * that as done.
 *
 * Verified live against the GitHub API (the evidence behind the design):
 * - 8 parallel `PUT`s presenting the same sha: exactly one 200 and a 409 for
 *   every other request that reached GitHub
 *   (`is at <sha> but expected <sha>` for a racing commit, `does not match`
 *   for a stale blob sha);
 * - `getContent(ref=branch)` immediately after a write returned the written
 *   sha in 25 of 25 write-then-read cycles, and `git.getRef` returned the new
 *   commit in 25 of 25 — so reading by branch name is read-your-writes and no
 *   resolve-the-commit-first dance is needed.
 *
 * ## Bootstrap and migration
 *
 * The first access creates the branch (blob, tree, parentless commit, then
 * `createRef`) and imports any legacy registry issue. `createRef` is the
 * arbiter: when two processes race, one gets 201 and the other 422
 * "Reference already exists", re-reads, and carries on with the winner's
 * content. Only the winner rewrites the legacy issue to a pointer.
 */
export class AgentStore {
  private readonly factory: GitHubRepositoryFactory;
  private readonly legacy: LegacyAgentRegistry;
  private readonly maxWriteAttempts: number;
  private readonly sleep: (ms: number) => Promise<void>;

  /**
   * Each lost attempt means another writer committed, so N writers that all
   * start together need up to N attempts for the last one. 50 outlasts any
   * realistic burst of concurrent agents; exhaustion still throws.
   */
  private static readonly DEFAULT_WRITE_ATTEMPTS = 50;

  /** Backoff window: attempt n waits a random time in [0, min(cap, base * 2^n)]. */
  private static readonly BACKOFF_BASE_MS = 50;
  private static readonly BACKOFF_CAP_MS = 2_000;

  constructor(factory: GitHubRepositoryFactory, options: AgentStoreOptions = {}) {
    this.factory = factory;
    this.legacy = new LegacyAgentRegistry(factory);
    this.maxWriteAttempts = options.maxWriteAttempts ?? AgentStore.DEFAULT_WRITE_ATTEMPTS;
    this.sleep =
      options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  private static validateAgentRecords(value: unknown, source: string): Agent[] {
    const result = AgentRegistrySchema.safeParse(value);
    if (!result.success) {
      const details = result.error.issues
        .map((issue) => {
          const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
          return `${path}${issue.message}`;
        })
        .join("; ");
      throw new Error(`${source} contains invalid agent records: ${details}`);
    }

    return result.data;
  }

  private static parseRegistry(text: string): Agent[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(
        `Agent registry ${REGISTRY_LOCATION} contains malformed JSON: ${errorMessage(error)}`
      );
    }
    return AgentStore.validateAgentRecords(parsed, `Agent registry ${REGISTRY_LOCATION}`);
  }

  private static serialize(agents: Agent[]): string {
    return JSON.stringify(agents, null, 2);
  }

  /**
   * Read-only probe: does an agent registry exist in this repo?
   *
   * True when the registry branch exists or a legacy registry issue is still
   * waiting to be migrated. Unlike {@link listAgents} this never writes:
   * background sweeps (e.g. the auto-reclaim scheduler) call it first so a repo
   * that never uses the agent layer is not mutated behind the user's back.
   */
  async registryExists(): Promise<boolean> {
    const octokit = this.factory.getOctokit();
    const config = this.factory.getConfig();

    try {
      await octokit.rest.git.getRef({
        owner: config.owner,
        repo: config.repo,
        ref: `heads/${AGENT_REGISTRY_BRANCH}`,
      });
      return true;
    } catch (error) {
      const status = httpStatus(error);
      const emptyRepository = status === 409 && /empty/i.test(errorMessage(error));
      if (status !== 404 && !emptyRepository) throw error;
    }

    return this.legacy.exists();
  }

  /**
   * Read the registry file and its sha; `null` when the branch or the file
   * does not exist yet.
   *
   * Reading by branch name is strongly consistent here (see the class
   * comment), so a registration is visible to the very next read from any
   * process.
   */
  private async fetchRegistry(): Promise<RegistryState | null> {
    const octokit = this.factory.getOctokit();
    const config = this.factory.getConfig();

    let data: Awaited<ReturnType<typeof octokit.rest.repos.getContent>>["data"];
    try {
      ({ data } = await octokit.rest.repos.getContent({
        owner: config.owner,
        repo: config.repo,
        path: AGENT_REGISTRY_FILE,
        ref: AGENT_REGISTRY_BRANCH,
      }));
    } catch (error) {
      const status = httpStatus(error);
      const emptyRepository = status === 409 && /empty/i.test(errorMessage(error));
      if (status === 404 || emptyRepository) return this.pinnedRegistry(undefined) ?? null;
      throw error;
    }

    if (Array.isArray(data) || data.type !== "file") {
      throw new Error(`${REGISTRY_LOCATION} is not a file; the agent registry cannot be read.`);
    }
    const pinned = this.pinnedRegistry(data.sha);
    if (pinned) return pinned;

    // Above 1 MB the Contents API omits the body (`encoding` is "none"); the Git
    // Blobs API serves it (up to 100 MB). The Contents sha is the blob sha, so
    // it stays the compare-and-swap token for writes.
    const base64 =
      data.encoding === "base64" ? data.content : await this.fetchBlobContent(data.sha, data.size);

    return {
      agents: AgentStore.parseRegistry(Buffer.from(base64, "base64").toString("utf8")),
      sha: data.sha,
    };
  }

  /** Our own last write when GitHub served the version we overwrote (read-your-writes). */
  private pinnedRegistry(readSha: string | undefined): RegistryState | null {
    const pinned = registryReadGuard(this.factory).resolve(AGENT_REGISTRY_FILE, readSha);
    return pinned ? { agents: AgentStore.parseRegistry(pinned.text), sha: pinned.sha } : null;
  }

  /** Base64 body of a registry blob too large for the Contents API to inline. */
  private async fetchBlobContent(sha: string, size: number): Promise<string> {
    const octokit = this.factory.getOctokit();
    const { owner, repo } = this.factory.getConfig();

    const { data: blob } = await octokit.rest.git.getBlob({ owner, repo, file_sha: sha });
    if (blob.encoding !== "base64") {
      throw new Error(
        `${REGISTRY_LOCATION} is ${size} bytes and the Git Blobs API returned it as "${blob.encoding}"; the agent registry cannot be read.`
      );
    }
    return blob.content;
  }

  /** Read the registry, creating (and migrating into) the branch on first use. */
  private async readRegistry(): Promise<RegistryState> {
    const current = await this.fetchRegistry();
    if (current) return current;

    const { agents, imported } = this.legacy.load(await this.legacy.discover(true));
    const created = await this.createBranch(agents);
    if (created) await this.legacy.retire(imported);

    const state = await this.fetchRegistry();
    if (!state) {
      throw new Error(
        `Branch ${AGENT_REGISTRY_BRANCH} exists but has no ${AGENT_REGISTRY_FILE}; the agent registry cannot be read. Restore the file or delete the branch.`
      );
    }
    return state;
  }

  /**
   * Create the registry branch as a parentless commit holding `agents`.
   *
   * @returns `true` when this call created it, `false` when another process
   *   did (`createRef` answers 422 "Reference already exists"): the caller
   *   then re-reads the winner's content.
   */
  private async createBranch(agents: Agent[]): Promise<boolean> {
    const octokit = this.factory.getOctokit();
    const { owner, repo } = this.factory.getConfig();

    try {
      const blob = await octokit.rest.git.createBlob({
        owner,
        repo,
        content: AgentStore.serialize(agents),
        encoding: "utf-8",
      });
      const tree = await octokit.rest.git.createTree({
        owner,
        repo,
        tree: [{ path: AGENT_REGISTRY_FILE, mode: "100644", type: "blob", sha: blob.data.sha }],
      });
      const commit = await octokit.rest.git.createCommit({
        owner,
        repo,
        message: "Initialise agent registry",
        tree: tree.data.sha,
        parents: [],
      });
      await octokit.rest.git.createRef({
        owner,
        repo,
        ref: `refs/heads/${AGENT_REGISTRY_BRANCH}`,
        sha: commit.data.sha,
      });
      return true;
    } catch (error) {
      if (httpStatus(error) === 422 && /already exists/i.test(errorMessage(error))) return false;
      throw AgentStore.writeFailure(error, `create the ${AGENT_REGISTRY_BRANCH} branch`);
    }
  }

  /**
   * Turn a rejected registry write into an error that says what to fix.
   *
   * A missing `contents: write` permission and a branch ruleset/protection
   * rejecting the write both look like opaque 403/404/409 responses.
   */
  private static writeFailure(error: unknown, action: string): Error {
    const status = httpStatus(error);
    const message = errorMessage(error);

    if (status === 409 && /empty/i.test(message)) {
      return new Error(
        `Cannot ${action}: the repository has no commits yet. Make an initial commit on the default branch first; ` +
          `creating the registry through the Contents API on an empty repository would turn the ${AGENT_REGISTRY_BRANCH} branch into the default branch.`,
        { cause: error }
      );
    }

    if (status === 403 || status === 404 || isRuleRejection(error)) {
      return new Error(
        `Cannot ${action} for the agent registry (${REGISTRY_LOCATION}): GitHub answered ${status ?? "an error"} "${message}". ` +
          `The token needs the "contents: write" permission on this repository (fine-grained token: Repository permissions → Contents: Read and write; classic token: the repo scope), ` +
          `and no branch ruleset or branch protection may block writes to the ${AGENT_REGISTRY_BRANCH} branch.`,
        { cause: error }
      );
    }

    return error instanceof Error ? error : new Error(message);
  }

  /**
   * A JSON document next to `registry.json` on the registry branch, written
   * with the same sha compare-and-swap. Durable decision state other than the
   * agent records (unpaid budget debits, ...) lives in such files; the branch is
   * bootstrapped through this store when it does not exist yet.
   */
  branchFile<T>(
    options: Omit<RegistryBranchFileOptions<T>, "ensureBranch">
  ): RegistryBranchFile<T> {
    return new RegistryBranchFile(this.factory, {
      ...options,
      sleep: options.sleep ?? this.sleep,
      ensureBranch: () => this.readRegistry(),
    });
  }

  /** Read all agents from the registry. */
  async listAgents(): Promise<Agent[]> {
    return (await this.readRegistry()).agents;
  }

  /** Get a single agent by ID. */
  async getAgent(agentId: string): Promise<Agent | undefined> {
    const agents = await this.listAgents();
    return agents.find((a) => a.id === agentId);
  }

  private issueClaims?: IssueClaimStore;

  private claimStore(): IssueClaimStore {
    this.issueClaims ??= new IssueClaimStore(
      this.branchFile({ ...issueClaimsFileOptions, maxWriteAttempts: this.maxWriteAttempts })
    );
    return this.issueClaims;
  }

  /** Every issue-level claim: the registry's record of who holds which issue. */
  async listIssueClaims(): Promise<IssueClaim[]> {
    return this.claimStore().list();
  }

  /** The claim on one issue, if any. */
  async getIssueClaim(issueNumber: number): Promise<IssueClaim | undefined> {
    return this.claimStore().get(issueNumber);
  }

  /**
   * Take an issue for an agent, arbitrated by the registry's compare-and-swap:
   * of several concurrent callers exactly one is `acquired`, the rest get the
   * holder back. Idempotent for the holder.
   */
  async acquireIssueClaim(claim: IssueClaim): Promise<ClaimAcquisition> {
    return this.claimStore().acquire(claim);
  }

  /**
   * Drop an issue claim; with `holders`, only when one of them holds it.
   * @returns the claim that was dropped, or `undefined` when none was.
   */
  async releaseIssueClaim(
    issueNumber: number,
    holders?: readonly string[]
  ): Promise<IssueClaim | undefined> {
    return this.claimStore().release(issueNumber, holders);
  }

  /** `registry.json` as one half of a multi-file atomic commit. */
  private registrySlot(): RegistryFileSlot<Agent[]> {
    return {
      path: AGENT_REGISTRY_FILE,
      readAt: async (commitSha) => {
        const octokit = this.factory.getOctokit();
        const { owner, repo } = this.factory.getConfig();
        const { data } = await octokit.rest.repos
          .getContent({ owner, repo, path: AGENT_REGISTRY_FILE, ref: commitSha })
          .catch((error: unknown) => {
            if (httpStatus(error) !== 404) throw error;
            throw new Error(
              `Branch ${AGENT_REGISTRY_BRANCH} exists but has no ${AGENT_REGISTRY_FILE}; the agent registry cannot be read. Restore the file or delete the branch.`
            );
          });
        if (Array.isArray(data) || data.type !== "file") {
          throw new Error(`${REGISTRY_LOCATION} is not a file; the agent registry cannot be read.`);
        }
        const base64 =
          data.encoding === "base64"
            ? data.content
            : await this.fetchBlobContent(data.sha, data.size);
        return {
          value: AgentStore.parseRegistry(Buffer.from(base64, "base64").toString("utf8")),
          sha: data.sha,
        };
      },
      serialize: AgentStore.serialize,
      parse: (text, sha) => ({ value: AgentStore.parseRegistry(text), sha }),
    };
  }

  /** Commit `claims.json` and `registry.json` together in one Git commit. */
  private async commitClaimsAndRegistry<R>(
    message: string,
    mutator: (
      claims: ClaimsDocument,
      agents: Agent[],
      maybeLanded: boolean,
      landed: boolean | undefined
    ) => R
  ): Promise<R> {
    let result: R | undefined;
    const claims = this.claimStore();
    try {
      await commitRegistryFiles(
        {
          factory: this.factory,
          message,
          maxWriteAttempts: this.maxWriteAttempts,
          sleep: this.sleep,
          ensureBranch: () => this.readRegistry(),
        },
        claims.slot(),
        this.registrySlot(),
        (doc, agents, maybeLanded, landed) => {
          result = mutator(doc, agents, maybeLanded, landed);
          return { a: doc, b: agents };
        }
      );
    } catch (error) {
      if (error instanceof AgentNotFoundError) throw error;
      throw AgentStore.writeFailure(error, `write to the ${AGENT_REGISTRY_BRANCH} branch`);
    }
    return result as R;
  }

  /**
   * Take an issue for an agent AND record it as the agent's current task in
   * ONE commit: no state exists in which only one of the two is written. The
   * claim is arbitrated exactly as in {@link acquireIssueClaim}; a claim whose
   * holder no longer holds it (deregistered, or pointing at another task) is
   * taken over. `mutateAgent` runs on the agent's fresh record on every attempt
   * (pure function of its argument) and may refuse with `{ refuse }`: the commit
   * then changes nothing, so a guard on the FRESH record (a task already held, a
   * budget spent since the gate) is decided inside the atomic write.
   *
   * @returns the acquisition; when it is not `acquired`, nothing was written.
   * @throws {AgentNotFoundError} when `claim.agentId` is not registered (nothing written).
   */
  async acquireIssueClaimWithAgent(
    claim: IssueClaim,
    mutateAgent: (fresh: Agent) => Agent | Refuse
  ): Promise<AtomicAcquisition> {
    return this.commitClaimsAndRegistry(
      "Claim issue and update agent",
      (doc, agents, maybeLanded) =>
        applyAtomicAcquire(
          doc,
          agents,
          claim,
          mutateAgent,
          () => {
            throw new AgentNotFoundError(claim.agentId);
          },
          maybeLanded
        )
    );
  }

  /**
   * Drop an issue claim (only when one of `holders` holds it) AND update the
   * records of `agentIds` (the ending agent, or every agent a verdict releases) in
   * ONE commit. An agent that is no longer registered is skipped. `mutateAgent` is
   * a pure function of the fresh record; returning `undefined` for any agent refuses
   * the transition and nothing is written (`ended: false`).
   */
  async releaseIssueClaimWithAgent(
    issueNumber: number,
    holders: readonly string[],
    agentIds: readonly string[],
    mutateAgent: (fresh: Agent, held: IssueClaim | undefined) => Agent | undefined
  ): Promise<ClaimEnd> {
    // The first attempt's end, kept for a replay: when that attempt's commit landed and a rival
    // wrote the registry on top, the guard refuses the fresh state and `earlier` is the answer.
    let earlier: ClaimEnd | undefined;
    return this.commitClaimsAndRegistry(
      "Release issue and update agent",
      (doc, agents, maybeLanded, landed) => {
        const end = applyAtomicEnd(
          doc,
          agents,
          issueNumber,
          holders,
          agentIds,
          mutateAgent,
          maybeLanded ? earlier : undefined,
          landed
        );
        if (end.ended && end !== earlier) earlier = end;
        return end;
      }
    );
  }

  /**
   * Add a new agent. Create-only: an existing `id` is never replaced.
   *
   * @throws {AgentAlreadyExistsError} when an agent with this id is registered.
   * @throws {AgentKeyInUseError} when another record already has this `agentKey`: decided on the
   *   fresh registry inside the compare-and-swap, so two processes registering one identity at the
   *   same time cannot both create it.
   * @throws {PrincipalAgentLimitError} when `maxOwnedAgents` is given and the agent's owner
   *   principal already owns that many records: counted on the same fresh registry inside the
   *   compare-and-swap, so concurrent registrations (any process) cannot both take the last slot.
   */
  async createAgent(agent: Agent, maxOwnedAgents?: number): Promise<void> {
    // An identity that was deregistered with spend on its budget gets that budget back: removal
    // and re-registration must not reset a hard stop.
    const remembered = agent.agentKey ? (await this.spendFile().read())[agent.agentKey] : undefined;
    const record = remembered ? { ...agent, budget: budgetOf(remembered) } : agent;
    await this.mutateAgents((agents, maybeLanded) => {
      const existing = agents.find((a) => a.id === record.id);
      // This call's own record, left by an earlier attempt that GitHub answered with an error
      // after committing it: decided first, because it would also trip the identity and limit
      // checks below. The id and `registeredAt` make a record this call's, not a rival's.
      if (
        maybeLanded &&
        existing?.registeredAt === record.registeredAt &&
        agentKeyOf(existing) === agentKeyOf(record)
      ) {
        return agents;
      }
      if (existing) {
        throw new AgentAlreadyExistsError(record.id);
      }
      const holder = record.agentKey
        ? agents.find((a) => agentKeyOf(a) === record.agentKey)
        : undefined;
      if (holder) throw new AgentKeyInUseError(record.agentKey as string, holder.id);
      const owner = record.ownerPrincipal;
      if (
        maxOwnedAgents !== undefined &&
        owner !== undefined &&
        agents.filter((a) => a.ownerPrincipal === owner).length >= maxOwnedAgents
      ) {
        throw new PrincipalAgentLimitError(owner, maxOwnedAgents);
      }
      agents.push(record);
      return agents;
    });
  }

  /**
   * Change one agent, field-level.
   *
   * `mutator` receives the agent exactly as stored at the moment of EACH write
   * attempt — on a lost compare-and-swap it is re-run on the winner's record —
   * so it must derive its result from its argument only: counters are applied
   * as deltas (`used += n`), never copied from an earlier snapshot, and an
   * unrelated field another writer changed in the meantime is preserved. A
   * mutator that returns the record unchanged writes nothing.
   *
   * @returns the agent as committed (or as found, when the mutator changed nothing).
   * @throws {AgentNotFoundError} when the agent is not registered (any more).
   */
  async updateAgent(agentId: string, mutator: (fresh: Agent) => Agent): Promise<Agent> {
    let result: Agent | undefined;
    await this.mutateAgents((agents) => {
      const idx = agents.findIndex((a) => a.id === agentId);
      const current = agents[idx];
      if (!current) throw new AgentNotFoundError(agentId);
      result = mutator(structuredClone(current));
      agents[idx] = result;
      return agents;
    });
    if (!result) throw new AgentNotFoundError(agentId);
    return result;
  }

  /** Remove an agent by ID. Returns `true` if found and removed. */
  async removeAgent(agentId: string): Promise<boolean> {
    let removed = false;
    await this.mutateAgents((agents, maybeLanded) => {
      const filtered = agents.filter((a) => a.id !== agentId);
      // After a replay the agent being gone may be this call's own doing: it still removed it.
      removed = filtered.length !== agents.length || (maybeLanded && removed);
      return filtered;
    });
    return removed;
  }

  private spend?: RegistryBranchFile<Record<string, RememberedBudget>>;

  /** Budgets of deregistered identities that had spend, by agent key (`agent-budgets.json`). */
  private spendFile(): RegistryBranchFile<Record<string, RememberedBudget>> {
    this.spend ??= this.branchFile<Record<string, RememberedBudget>>({
      path: "agent-budgets.json",
      empty: () => ({}),
      parse: (value) => z.record(z.string(), RememberedBudgetSchema).parse(value),
      message: "Remember agent budget spend",
      maxWriteAttempts: this.maxWriteAttempts,
    });
    return this.spend;
  }

  /**
   * The remembered budgets of deregistered identities, by agent key. An entry stays after its
   * identity re-registers (the record carries the budget again): callers count one whose key
   * has no live record.
   */
  async listRememberedBudgets(): Promise<Record<string, RememberedBudget>> {
    return this.spendFile().read();
  }

  /** Remove an agent and all its descendants. Returns count of removed agents. */
  async removeAgentCascade(agentId: string): Promise<number> {
    // The spend of a budget owner outlives its record (see `createAgent`).
    const target = await this.getAgent(agentId);
    const budget = target?.budget;
    if (target?.agentKey && budget && !target.parentAgentId && spentTokens(budget) > 0) {
      const key = target.agentKey;
      const remembered: RememberedBudget = {
        ...budget,
        ...(target.ownerPrincipal !== undefined ? { ownerPrincipal: target.ownerPrincipal } : {}),
      };
      await this.spendFile().update((current) => ({ ...current, [key]: remembered }));
    }
    let removedCount = 0;
    await this.mutateAgents((agents, maybeLanded) => {
      // After a replay, a target already gone may be this call's own doing: it keeps the count of
      // the attempt that removed it.
      if (!maybeLanded) removedCount = 0;
      if (!agents.some((a) => a.id === agentId)) return agents;

      const toRemove = new Set([agentId]);
      let found = true;
      while (found) {
        found = false;
        for (const a of agents) {
          if (a.parentAgentId && toRemove.has(a.parentAgentId) && !toRemove.has(a.id)) {
            toRemove.add(a.id);
            found = true;
          }
        }
      }

      removedCount = 0;
      return agents.filter((a) => {
        if (!toRemove.has(a.id)) return true;
        removedCount++;
        return false;
      });
    });
    return removedCount;
  }

  /** Remove every descendant of an agent (not the agent itself) in ONE commit. Returns how many were removed. */
  async removeSubagents(agentId: string): Promise<number> {
    let removedCount = 0;
    await this.mutateAgents((agents, maybeLanded) => {
      const doomed = new Set<string>();
      let grew = true;
      while (grew) {
        grew = false;
        for (const a of agents) {
          const parent = a.parentAgentId;
          if (parent && (parent === agentId || doomed.has(parent)) && !doomed.has(a.id)) {
            doomed.add(a.id);
            grew = true;
          }
        }
      }
      // After a replay, subagents already gone may be this call's own doing: it keeps what it counted.
      if (doomed.size > 0 || !maybeLanded) removedCount = doomed.size;
      return agents.filter((a) => !doomed.has(a.id));
    });
    return removedCount;
  }

  /** Get direct children of an agent. */
  async getChildren(parentId: string): Promise<Agent[]> {
    const agents = await this.listAgents();
    return agents.filter((a) => a.parentAgentId === parentId);
  }

  /**
   * Apply a mutation to the registry with compare-and-swap.
   *
   * `mutator` receives a private copy of the current list and returns the new
   * one; it may be called more than once (once per attempt), each time on the
   * freshest list, so it must derive its result from its argument only. When
   * it returns an identical list nothing is written.
   *
   * Throws when {@link AgentStoreOptions.maxWriteAttempts} writes in a row lose
   * the compare-and-swap, or when GitHub rejects the write outright. A write that fails
   * ambiguously (5xx, broken connection) is replayed like a lost race, a few times (see
   * {@link WriteReplay}); `maybeLanded` tells the mutator the state it is given may already hold its
   * own write. The last such failure is thrown unchanged once the replays are used up.
   */
  private async mutateAgents(
    mutator: (agents: Agent[], maybeLanded: boolean) => Agent[]
  ): Promise<void> {
    const replay = new WriteReplay();
    const guard = registryReadGuard(this.factory);
    let state = await this.readRegistry();

    for (let attempt = 0; attempt < this.maxWriteAttempts; attempt++) {
      if (replay.landed(guard, () => state.sha)) return;

      const next = mutator(structuredClone(state.agents), replay.maybeLanded);
      const text = AgentStore.serialize(next);
      if (text === AgentStore.serialize(state.agents)) return;

      const attemptLeft = attempt + 1 < this.maxWriteAttempts;
      await replay.pause(this.sleep);
      try {
        if (await this.writeRegistry(text, state.sha)) return;
      } catch (error) {
        replay.failed(
          error,
          [{ path: AGENT_REGISTRY_FILE, text, previousSha: state.sha }],
          attemptLeft
        );
        state = await replay.reread(() => this.readRegistry());
        continue;
      }

      if (attemptLeft) {
        await this.sleep(
          Math.random() *
            Math.min(AgentStore.BACKOFF_CAP_MS, AgentStore.BACKOFF_BASE_MS * 2 ** attempt)
        );
        state = await this.readRegistry();
      }
    }

    throw new RegistryContentionError(
      `Could not update the agent registry (${REGISTRY_LOCATION}): ${this.maxWriteAttempts} writes in a row lost the compare-and-swap to concurrent writers. The registry is intact; retry the operation.`
    );
  }

  /**
   * Commit the registry file's new `text`, presenting `sha` as the version it
   * replaces.
   *
   * @returns `true` when committed, `false` when `sha` is stale (another
   *   writer committed first) so the caller re-reads and re-applies.
   */
  private async writeRegistry(text: string, sha: string): Promise<boolean> {
    const octokit = this.factory.getOctokit();
    const { owner, repo } = this.factory.getConfig();

    try {
      const response = await octokit.rest.repos.createOrUpdateFileContents({
        owner,
        repo,
        path: AGENT_REGISTRY_FILE,
        branch: AGENT_REGISTRY_BRANCH,
        message: "Update agent registry",
        content: Buffer.from(text, "utf8").toString("base64"),
        sha,
      });
      registryReadGuard(this.factory).recordContentsWrite(AGENT_REGISTRY_FILE, sha, response, text);
      return true;
    } catch (error) {
      if (isContentsWriteConflict(error, { presentedSha: true })) return false;
      throw AgentStore.writeFailure(error, `write to the ${AGENT_REGISTRY_BRANCH} branch`);
    }
  }
}
