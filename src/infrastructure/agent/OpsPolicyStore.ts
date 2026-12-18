import { AGENT_REGISTRY_BRANCH } from "../../domain/agent-orchestration-types";
import {
  applyOpsPolicyPatch,
  defaultOpsPolicyDocument,
  type OpsPolicyDocument,
  OpsPolicyDocumentSchema,
  type OpsPolicyPatch,
  type OpsPolicyProvider,
} from "../../domain/policy";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory";
import { registryReadGuard } from "./RegistryReadGuard";
import {
  errorMessage,
  httpStatus,
  isContentsWriteConflict,
  isRuleRejection,
  RegistryContentionError,
} from "./WriteConflict";
import { WriteReplay } from "./WriteReplay";

/** Path of the team process policy on the `agent-registry` orphan branch. */
export const OPS_POLICY_FILE = "ops/policy.json";

const LOCATION = `${AGENT_REGISTRY_BRANCH}:${OPS_POLICY_FILE}`;

export interface OpsPolicyStoreOptions {
  /** Write attempts before a contended write throws. */
  maxWriteAttempts?: number;
  /** Wait between attempts; tests inject an instant one. */
  sleep?: (ms: number) => Promise<void>;
  /** Clock for the default document and `updatedAt`. */
  now?: () => Date;
  /** How long a read stays cached in this process; a write through this store invalidates it. */
  cacheTtlMs?: number;
  /** Creates the `agent-registry` branch when missing, e.g. `() => agentStore.listAgents()`. */
  ensureBranch?: () => Promise<unknown>;
}

interface PolicyRead {
  document: OpsPolicyDocument;
  /** Blob sha the next write must present; undefined when the file does not exist yet. */
  sha: string | undefined;
}

/**
 * The team process policy (`ops/policy.json` on the `agent-registry` branch), written with sha
 * compare-and-swap (same discipline as `InsightStateStore` and `AgentStore`). It is the
 * {@link OpsPolicyProvider}: `get()` answers from a short per-process cache so hot paths (briefs,
 * detectors, reclaim sweeps) do not read GitHub on every call; `update` invalidates it, and another
 * server instance's change is seen after `cacheTtlMs`. A missing file means the defaults; a corrupt
 * file fails closed (it is never overwritten).
 */
export class OpsPolicyStore implements OpsPolicyProvider {
  private readonly factory: GitHubRepositoryFactory;
  private readonly maxWriteAttempts: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly cacheTtlMs: number;
  private readonly ensureBranch: (() => Promise<unknown>) | undefined;
  private cached: { document: OpsPolicyDocument; expiresAt: number } | undefined;

  private static readonly DEFAULT_WRITE_ATTEMPTS = 20;
  private static readonly DEFAULT_CACHE_TTL_MS = 15_000;
  private static readonly BACKOFF_BASE_MS = 50;
  private static readonly BACKOFF_CAP_MS = 2_000;

  constructor(factory: GitHubRepositoryFactory, options: OpsPolicyStoreOptions = {}) {
    this.factory = factory;
    this.maxWriteAttempts = options.maxWriteAttempts ?? OpsPolicyStore.DEFAULT_WRITE_ATTEMPTS;
    this.sleep =
      options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? (() => new Date());
    this.cacheTtlMs = options.cacheTtlMs ?? OpsPolicyStore.DEFAULT_CACHE_TTL_MS;
    this.ensureBranch = options.ensureBranch;
  }

  private static serialize(document: OpsPolicyDocument): string {
    return JSON.stringify(document, null, 2);
  }

  /** The effective policy (cached); the defaults when none was ever stored. Never writes. */
  async get(): Promise<OpsPolicyDocument> {
    const hit = this.cached;
    if (hit !== undefined && hit.expiresAt > Date.now()) return hit.document;
    const { document } = await this.fetch();
    this.cached = { document, expiresAt: Date.now() + this.cacheTtlMs };
    return document;
  }

  /**
   * Applies `patch` to the FRESH stored document (re-applied on every compare-and-swap retry, so a
   * concurrent writer's other fields survive) and returns the document as written. A patch that
   * changes nothing writes nothing, which also makes a write GitHub answered with a 5xx (it may
   * have landed) safe to replay: the replay finds the patch already in and returns.
   */
  async update(patch: OpsPolicyPatch): Promise<OpsPolicyDocument> {
    this.cached = undefined;
    const replay = new WriteReplay();
    const guard = registryReadGuard(this.factory);
    let state = await this.fetch();
    let branchEnsured = false;

    for (let attempt = 0; attempt < this.maxWriteAttempts; attempt++) {
      const landed = replay.landed(guard, () => state.sha);
      const next = landed ? state.document : applyOpsPolicyPatch(state.document, patch, this.now());
      if (next === state.document) {
        this.cached = { document: next, expiresAt: Date.now() + this.cacheTtlMs };
        return next;
      }

      const text = OpsPolicyStore.serialize(next);
      await replay.pause(this.sleep);
      let outcome: "committed" | "conflict" | "no_branch";
      try {
        outcome = await this.write(text, state.sha);
      } catch (error) {
        replay.failed(
          error,
          [{ path: OPS_POLICY_FILE, text, previousSha: state.sha }],
          attempt + 1 < this.maxWriteAttempts
        );
        state = await replay.reread(() => this.fetch());
        continue;
      }
      if (outcome === "committed") {
        this.cached = { document: next, expiresAt: Date.now() + this.cacheTtlMs };
        return next;
      }

      if (outcome === "no_branch") {
        if (branchEnsured || this.ensureBranch === undefined) {
          throw new Error(
            `Cannot persist the ops policy: the ${AGENT_REGISTRY_BRANCH} branch does not exist. ` +
              `Initialise the agent registry first (register an agent or run agent_manage setup).`
          );
        }
        await this.ensureBranch();
        branchEnsured = true;
        state = await this.fetch();
        continue;
      }

      if (attempt + 1 < this.maxWriteAttempts) {
        await this.sleep(
          Math.random() *
            Math.min(OpsPolicyStore.BACKOFF_CAP_MS, OpsPolicyStore.BACKOFF_BASE_MS * 2 ** attempt)
        );
        state = await this.fetch();
      }
    }

    throw new RegistryContentionError(
      `Could not update the ops policy (${LOCATION}): ${this.maxWriteAttempts} writes in a row lost the compare-and-swap to concurrent writers. The policy is intact; retry the update.`
    );
  }

  private async fetch(): Promise<PolicyRead> {
    const octokit = this.factory.getOctokit();
    const { owner, repo } = this.factory.getConfig();

    let data: Awaited<ReturnType<typeof octokit.rest.repos.getContent>>["data"];
    try {
      ({ data } = await octokit.rest.repos.getContent({
        owner,
        repo,
        path: OPS_POLICY_FILE,
        ref: AGENT_REGISTRY_BRANCH,
      }));
    } catch (error) {
      const status = httpStatus(error);
      const emptyRepository = status === 409 && /empty/i.test(errorMessage(error));
      if (status === 404 || emptyRepository) {
        const pinned = registryReadGuard(this.factory).resolve(OPS_POLICY_FILE, undefined);
        return pinned
          ? this.parse(pinned.text, pinned.sha)
          : { document: defaultOpsPolicyDocument(this.now()), sha: undefined };
      }
      throw error;
    }

    if (Array.isArray(data) || data.type !== "file") {
      throw new Error(`${LOCATION} is not a file; the ops policy cannot be read.`);
    }
    if (data.encoding !== "base64") {
      throw new Error(
        `${LOCATION} is ${data.size} bytes and was returned as "${data.encoding}"; the ops policy cannot be read.`
      );
    }
    const pinned = registryReadGuard(this.factory).resolve(OPS_POLICY_FILE, data.sha);
    if (pinned) return this.parse(pinned.text, pinned.sha);
    return this.parse(Buffer.from(data.content, "base64").toString("utf8"), data.sha);
  }

  private parse(text: string, sha: string): PolicyRead {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`Ops policy ${LOCATION} contains malformed JSON: ${errorMessage(error)}`);
    }
    const checked = OpsPolicyDocumentSchema.safeParse(parsed);
    if (!checked.success) {
      const details = checked.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      throw new Error(`Ops policy ${LOCATION} is invalid: ${details}`);
    }
    return { document: checked.data, sha };
  }

  private async write(
    text: string,
    sha: string | undefined
  ): Promise<"committed" | "conflict" | "no_branch"> {
    const octokit = this.factory.getOctokit();
    const { owner, repo } = this.factory.getConfig();

    try {
      const response = await octokit.rest.repos.createOrUpdateFileContents({
        owner,
        repo,
        path: OPS_POLICY_FILE,
        branch: AGENT_REGISTRY_BRANCH,
        message: "Update ops policy",
        content: Buffer.from(text, "utf8").toString("base64"),
        ...(sha === undefined ? {} : { sha }),
      });
      registryReadGuard(this.factory).recordContentsWrite(OPS_POLICY_FILE, sha, response, text);
      return "committed";
    } catch (error) {
      const status = httpStatus(error);
      const message = errorMessage(error);
      if (status === 409 && /empty/i.test(message)) {
        throw new Error(
          `Cannot write the ops policy: the repository has no commits yet. Make an initial commit on the default branch first.`,
          { cause: error }
        );
      }
      if (isContentsWriteConflict(error, { presentedSha: sha !== undefined })) return "conflict";
      if (status === 404 && sha === undefined && /branch/i.test(message)) return "no_branch";
      if (status === 403 || status === 404 || isRuleRejection(error)) {
        throw new Error(
          `Cannot write the ops policy (${LOCATION}): GitHub answered ${status ?? "an error"} "${message}". ` +
            `The token needs the "contents: write" permission on this repository, ` +
            `and no branch ruleset or branch protection may block writes to the ${AGENT_REGISTRY_BRANCH} branch.`,
          { cause: error }
        );
      }
      throw error instanceof Error ? error : new Error(message);
    }
  }
}
