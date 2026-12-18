import { AGENT_REGISTRY_BRANCH } from "../../domain/agent-orchestration-types";
import { emptyInsightState } from "../../domain/insights/state";
import type { InsightStateDocument } from "../../domain/insights/types";
import { InsightStateDocumentSchema } from "../../domain/insights/types";
import { registryReadGuard } from "../agent/RegistryReadGuard";
import {
  errorMessage,
  httpStatus,
  isContentsWriteConflict,
  isRuleRejection,
  RegistryContentionError,
} from "../agent/WriteConflict";
import { WriteReplay } from "../agent/WriteReplay";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory";
import { projectKey } from "../history/RegistryHistoryStore";

/**
 * Path of one project's insight ack/snooze state on the `agent-registry` orphan branch. Insight
 * ids carry no project, so each project owns a file: an ack on one never reaches another, and
 * one project's complete list never prunes another's entries.
 */
export function insightStateFile(projectId: string): string {
  return `insights/${projectKey(projectId)}/state.json`;
}

/** Pre-per-project shared state file; read once as a fallback on upgrade. */
const LEGACY_STATE_FILE = "insights/state.json";

const location = (path: string): string => `${AGENT_REGISTRY_BRANCH}:${path}`;

export interface InsightStateStoreOptions {
  /** Write attempts before a contended write throws. */
  maxWriteAttempts?: number;
  /** Wait between attempts; tests inject an instant one. */
  sleep?: (ms: number) => Promise<void>;
  /** Clock for the empty document of a first read. */
  now?: () => Date;
  /**
   * Creates the `agent-registry` branch when it does not exist (it also imports any legacy
   * registry), e.g. `() => agentStore.listAgents()`. Without it a write to a repo with no
   * registry branch fails with an actionable error: this store never creates the branch
   * itself, because a branch without `registry.json` would break the agent registry.
   */
  ensureBranch?: () => Promise<unknown>;
}

interface StateRead {
  document: InsightStateDocument;
  /** Blob sha the next write must present; undefined when the file does not exist yet. */
  sha: string | undefined;
}

/**
 * Persists insight acks, snoozes and first-seen times as `insights/<projectKey>/state.json` on the
 * `agent-registry` orphan branch, through the Contents API with sha compare-and-swap
 * (the same discipline as `AgentStore`; see `src/infrastructure/agent/CLAUDE.md`).
 *
 * Writes go through {@link update}: the mutator runs on the FRESH document on every
 * attempt, so a concurrent writer's ack survives a conflict. A mutator that changes
 * nothing writes nothing (so reads never create the file). A corrupt file fails closed (it is never overwritten).
 * A write GitHub answers with a 5xx (it may have landed) is replayed a few times like a lost race
 * (`WriteReplay`); the mutators set entries by key with a fixed clock, so the replay finds its own
 * write already in and changes nothing.
 */
export class InsightStateStore {
  private readonly factory: GitHubRepositoryFactory;
  private readonly maxWriteAttempts: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly ensureBranch: (() => Promise<unknown>) | undefined;

  private static readonly DEFAULT_WRITE_ATTEMPTS = 20;
  private static readonly BACKOFF_BASE_MS = 50;
  private static readonly BACKOFF_CAP_MS = 2_000;

  constructor(factory: GitHubRepositoryFactory, options: InsightStateStoreOptions = {}) {
    this.factory = factory;
    this.maxWriteAttempts = options.maxWriteAttempts ?? InsightStateStore.DEFAULT_WRITE_ATTEMPTS;
    this.sleep =
      options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? (() => new Date());
    this.ensureBranch = options.ensureBranch;
  }

  private static serialize(document: InsightStateDocument): string {
    return JSON.stringify(document, null, 2);
  }

  /** Current state; an empty document when nothing was ever persisted. Never writes. */
  async read(projectId: string): Promise<InsightStateDocument> {
    return (await this.fetch(insightStateFile(projectId))).document;
  }

  private async fetch(path: string): Promise<StateRead> {
    const current = await this.fetchFile(path);
    if (current.sha !== undefined || path === LEGACY_STATE_FILE) return current;
    // No per-project file yet: carry forward a pre-upgrade shared file once. sha stays
    // undefined so the next update seeds the per-project file with it.
    const legacy = await this.fetchFile(LEGACY_STATE_FILE);
    return legacy.sha === undefined ? current : { document: legacy.document, sha: undefined };
  }

  private async fetchFile(path: string): Promise<StateRead> {
    const octokit = this.factory.getOctokit();
    const { owner, repo } = this.factory.getConfig();

    let data: Awaited<ReturnType<typeof octokit.rest.repos.getContent>>["data"];
    try {
      ({ data } = await octokit.rest.repos.getContent({
        owner,
        repo,
        path,
        ref: AGENT_REGISTRY_BRANCH,
      }));
    } catch (error) {
      const status = httpStatus(error);
      const emptyRepository = status === 409 && /empty/i.test(errorMessage(error));
      if (status === 404 || emptyRepository) {
        const pinned = registryReadGuard(this.factory).resolve(path, undefined);
        return pinned
          ? this.parse(path, pinned.text, pinned.sha)
          : { document: emptyInsightState(this.now()), sha: undefined };
      }
      throw error;
    }

    if (Array.isArray(data) || data.type !== "file") {
      throw new Error(`${location(path)} is not a file; the insight state cannot be read.`);
    }
    if (data.encoding !== "base64") {
      throw new Error(
        `${location(path)} is ${data.size} bytes and was returned as "${data.encoding}"; the insight state cannot be read.`
      );
    }
    const pinned = registryReadGuard(this.factory).resolve(path, data.sha);
    if (pinned) return this.parse(path, pinned.text, pinned.sha);
    return this.parse(path, Buffer.from(data.content, "base64").toString("utf8"), data.sha);
  }

  private parse(path: string, text: string, sha: string): StateRead {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(
        `Insight state ${location(path)} contains malformed JSON: ${errorMessage(error)}`
      );
    }
    const checked = InsightStateDocumentSchema.safeParse(parsed);
    if (!checked.success) {
      const details = checked.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      throw new Error(`Insight state ${location(path)} is invalid: ${details}`);
    }
    return { document: checked.data, sha };
  }

  /**
   * Applies `mutator` to the fresh document and commits it with sha compare-and-swap.
   * Resolves to the document as written (or as found, when the mutator changed nothing).
   * Throws when {@link InsightStateStoreOptions.maxWriteAttempts} writes in a row lose
   * the swap, or when GitHub rejects the write outright. `maybeLanded` is true on a replay
   * after a failure that left open whether the write applied (see `WriteReplay`).
   */
  async update(
    projectId: string,
    mutator: (fresh: InsightStateDocument, maybeLanded: boolean) => InsightStateDocument
  ): Promise<InsightStateDocument> {
    const path = insightStateFile(projectId);
    const replay = new WriteReplay();
    const guard = registryReadGuard(this.factory);
    let state = await this.fetch(path);
    let branchEnsured = false;

    for (let attempt = 0; attempt < this.maxWriteAttempts; attempt++) {
      if (replay.landed(guard, () => state.sha)) return state.document;

      const next = mutator(structuredClone(state.document), replay.maybeLanded);
      const text = InsightStateStore.serialize(next);
      if (text === InsightStateStore.serialize(state.document)) return state.document;

      await replay.pause(this.sleep);
      let outcome: "committed" | "conflict" | "no_branch";
      try {
        outcome = await this.write(path, text, state.sha);
      } catch (error) {
        replay.failed(
          error,
          [{ path, text, previousSha: state.sha }],
          attempt + 1 < this.maxWriteAttempts
        );
        state = await replay.reread(() => this.fetch(path));
        continue;
      }
      if (outcome === "committed") return next;

      if (outcome === "no_branch") {
        if (branchEnsured || this.ensureBranch === undefined) {
          throw new Error(
            `Cannot persist insight state: the ${AGENT_REGISTRY_BRANCH} branch does not exist. ` +
              `Initialise the agent registry first (register an agent or run agent_manage setup).`
          );
        }
        await this.ensureBranch();
        branchEnsured = true;
        state = await this.fetch(path);
        continue;
      }

      if (attempt + 1 < this.maxWriteAttempts) {
        await this.sleep(
          Math.random() *
            Math.min(
              InsightStateStore.BACKOFF_CAP_MS,
              InsightStateStore.BACKOFF_BASE_MS * 2 ** attempt
            )
        );
        state = await this.fetch(path);
      }
    }

    throw new RegistryContentionError(
      `Could not update the insight state (${location(path)}): ${this.maxWriteAttempts} writes in a row lost the compare-and-swap to concurrent writers. The state is intact; retry the operation.`
    );
  }

  private async write(
    path: string,
    text: string,
    sha: string | undefined
  ): Promise<"committed" | "conflict" | "no_branch"> {
    const octokit = this.factory.getOctokit();
    const { owner, repo } = this.factory.getConfig();

    try {
      const response = await octokit.rest.repos.createOrUpdateFileContents({
        owner,
        repo,
        path,
        branch: AGENT_REGISTRY_BRANCH,
        message: "Update insight state",
        content: Buffer.from(text, "utf8").toString("base64"),
        ...(sha === undefined ? {} : { sha }),
      });
      registryReadGuard(this.factory).recordContentsWrite(path, sha, response, text);
      return "committed";
    } catch (error) {
      const status = httpStatus(error);
      const message = errorMessage(error);
      if (status === 409 && /empty/i.test(message)) {
        throw new Error(
          `Cannot write insight state: the repository has no commits yet. Make an initial commit on the default branch first.`,
          { cause: error }
        );
      }
      if (isContentsWriteConflict(error, { presentedSha: sha !== undefined })) return "conflict";
      if (status === 404 && sha === undefined && /branch/i.test(message)) return "no_branch";
      if (status === 403 || status === 404 || isRuleRejection(error)) {
        throw new Error(
          `Cannot write insight state (${location(path)}): GitHub answered ${status ?? "an error"} "${message}". ` +
            `The token needs the "contents: write" permission on this repository, ` +
            `and no branch ruleset or branch protection may block writes to the ${AGENT_REGISTRY_BRANCH} branch.`,
          { cause: error }
        );
      }
      throw error instanceof Error ? error : new Error(message);
    }
  }
}
