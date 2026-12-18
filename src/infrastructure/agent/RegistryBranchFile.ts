import { AGENT_REGISTRY_BRANCH } from "../../domain/agent-orchestration-types.js";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory.js";
import type { RegistryFileSlot } from "./RegistryAtomicCommit.js";
import { registryReadGuard } from "./RegistryReadGuard.js";
import {
  errorMessage,
  httpStatus,
  isContentsWriteConflict,
  RegistryContentionError,
} from "./WriteConflict.js";
import { WriteReplay } from "./WriteReplay.js";

export interface RegistryBranchFileOptions<T> {
  /** File name on the `agent-registry` branch, e.g. `unpaid-debits.json`. */
  path: string;
  /** Value of a file that does not exist yet. */
  empty: () => T;
  /** Validates and narrows parsed JSON; throw to reject a corrupt file. */
  parse: (value: unknown) => T;
  /**
   * Text codec of the file; JSON (pretty-printed) when omitted. A line-oriented
   * file (JSONL) supplies its own: `decode` returns what `parse` validates.
   */
  codec?: { decode: (text: string) => unknown; encode: (value: T) => string };
  /** Commit message of a write. */
  message: string;
  /** Creates the registry branch when it is missing (the agent store bootstraps it). */
  ensureBranch: () => Promise<unknown>;
  /** Write attempts before a contended write throws. */
  maxWriteAttempts?: number;
  /** Wait between attempts; tests inject an instant one. */
  sleep?: (ms: number) => Promise<void>;
}

interface FileState<T> {
  value: T;
  /** Blob sha the next write must present; undefined while the file does not exist. */
  sha: string | undefined;
}

/**
 * One JSON document on the `agent-registry` branch, next to `registry.json`,
 * written through the Contents API compare-and-swap (the request carries the
 * blob sha that was read; GitHub answers 409 when the file moved on). Same
 * concurrency contract as {@link AgentStore}: a mutator is re-applied to the
 * FRESH value on a lost race, bounded and jittered; a mutator that changes
 * nothing writes nothing. Durable decision state that must survive a restart
 * and be shared by replicas lives in such files.
 *
 * A write GitHub answers with a 5xx (or whose connection broke) may have landed: it is replayed
 * like a lost race, a few times ({@link WriteReplay}), and when the file already reads exactly as
 * that write left it nothing is written again. A mutator must therefore be idempotent (set by key,
 * dedup by id): it may be handed a value that already holds its own earlier write.
 */
export class RegistryBranchFile<T> {
  private readonly maxWriteAttempts: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly factory: GitHubRepositoryFactory,
    private readonly options: RegistryBranchFileOptions<T>
  ) {
    this.maxWriteAttempts = options.maxWriteAttempts ?? 30;
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  /** Current value; the empty value when the file or the branch does not exist. */
  async read(): Promise<T> {
    return (await this.fetch()).value;
  }

  /**
   * Apply `mutator` to the stored value and commit the result. Returns the
   * committed value (or the unchanged one when the mutator changed nothing).
   * Throws when GitHub rejects the write or every attempt loses the race; a write that keeps
   * failing ambiguously throws its last failure unchanged.
   */
  async update(mutator: (current: T) => T): Promise<T> {
    const replay = new WriteReplay();
    const guard = registryReadGuard(this.factory);
    let state = await this.fetch();
    // The file is created on first write; make sure the branch it lives on exists.
    if (state.sha === undefined) await this.options.ensureBranch();
    for (let attempt = 0; attempt < this.maxWriteAttempts; attempt++) {
      if (replay.landed(guard, () => state.sha)) return state.value;

      const next = mutator(structuredClone(state.value));
      if (state.sha !== undefined && JSON.stringify(next) === JSON.stringify(state.value)) {
        return state.value;
      }
      const text = this.encode(next);
      const attemptLeft = attempt + 1 < this.maxWriteAttempts;
      await replay.pause(this.sleep);
      try {
        if (await this.write(text, state.sha)) return next;
      } catch (error) {
        replay.failed(
          error,
          [{ path: this.options.path, text, previousSha: state.sha }],
          attemptLeft
        );
        state = await replay.reread(() => this.fetch());
        continue;
      }
      if (attemptLeft) {
        await this.sleep(Math.random() * Math.min(2_000, 50 * 2 ** attempt));
        state = await this.fetch();
      }
    }
    throw new RegistryContentionError(
      `Could not update ${AGENT_REGISTRY_BRANCH}:${this.options.path}: ${this.maxWriteAttempts} writes in a row lost the compare-and-swap to concurrent writers. Retry the operation.`
    );
  }

  /** This file as one half of a multi-file atomic commit ({@link commitRegistryFiles}). */
  asSlot(): RegistryFileSlot<T> {
    return {
      path: this.options.path,
      readAt: (commitSha) => this.readAt(commitSha),
      serialize: (value) => this.encode(value),
      parse: (text, sha) => this.parseText(text, sha),
    };
  }

  /** The file at one commit: exact, never served from a lagging replica. */
  private async readAt(commitSha: string): Promise<FileState<T>> {
    const octokit = this.factory.getOctokit();
    const { owner, repo } = this.factory.getConfig();
    try {
      const { data } = await octokit.rest.repos.getContent({
        owner,
        repo,
        path: this.options.path,
        ref: commitSha,
      });
      if (Array.isArray(data) || data.type !== "file") {
        throw new Error(`${AGENT_REGISTRY_BRANCH}:${this.options.path} is not a file.`);
      }
      const base64 =
        data.encoding === "base64"
          ? data.content
          : (await octokit.rest.git.getBlob({ owner, repo, file_sha: data.sha })).data.content;
      return this.parseText(Buffer.from(base64, "base64").toString("utf8"), data.sha);
    } catch (error) {
      if (httpStatus(error) === 404) return { value: this.options.empty(), sha: undefined };
      throw error;
    }
  }

  private async fetch(): Promise<FileState<T>> {
    const octokit = this.factory.getOctokit();
    const { owner, repo } = this.factory.getConfig();
    try {
      const { data } = await octokit.rest.repos.getContent({
        owner,
        repo,
        path: this.options.path,
        ref: AGENT_REGISTRY_BRANCH,
      });
      if (Array.isArray(data) || data.type !== "file") {
        throw new Error(`${AGENT_REGISTRY_BRANCH}:${this.options.path} is not a file.`);
      }
      const pinned = registryReadGuard(this.factory).resolve(this.options.path, data.sha);
      return this.parseText(
        pinned?.text ?? Buffer.from(data.content, "base64").toString("utf8"),
        pinned?.sha ?? data.sha
      );
    } catch (error) {
      const status = httpStatus(error);
      const emptyRepository = status === 409 && /empty/i.test(errorMessage(error));
      if (status === 404 || emptyRepository) {
        const pinned = registryReadGuard(this.factory).resolve(this.options.path, undefined);
        if (pinned) return this.parseText(pinned.text, pinned.sha);
        return { value: this.options.empty(), sha: undefined };
      }
      throw error;
    }
  }

  private encode(value: T): string {
    return this.options.codec?.encode(value) ?? JSON.stringify(value, null, 2);
  }

  private parseText(text: string, sha: string): FileState<T> {
    let parsed: unknown;
    try {
      parsed = this.options.codec?.decode(text) ?? JSON.parse(text);
    } catch (error) {
      throw new Error(
        `${AGENT_REGISTRY_BRANCH}:${this.options.path} contains malformed JSON: ${errorMessage(error)}`
      );
    }
    return { value: this.options.parse(parsed), sha };
  }

  /** @returns true when committed, false when the sha is stale (re-read and retry). */
  private async write(text: string, sha: string | undefined): Promise<boolean> {
    const octokit = this.factory.getOctokit();
    const { owner, repo } = this.factory.getConfig();
    const request = {
      owner,
      repo,
      path: this.options.path,
      branch: AGENT_REGISTRY_BRANCH,
      message: this.options.message,
      content: Buffer.from(text, "utf8").toString("base64"),
      ...(sha ? { sha } : {}),
    };
    try {
      const response = await octokit.rest.repos.createOrUpdateFileContents(request);
      registryReadGuard(this.factory).recordContentsWrite(this.options.path, sha, response, text);
      return true;
    } catch (error) {
      if (isContentsWriteConflict(error, { presentedSha: sha !== undefined })) return false;
      throw error;
    }
  }
}
