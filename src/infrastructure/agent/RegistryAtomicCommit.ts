import { createHash } from "node:crypto";
import { AGENT_REGISTRY_BRANCH } from "../../domain/agent-orchestration-types.js";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory.js";
import { registryReadGuard } from "./RegistryReadGuard.js";
import {
  errorMessage,
  httpStatus,
  isRefUpdateConflict,
  RegistryContentionError,
} from "./WriteConflict.js";

/** A file on the registry branch as seen by {@link commitRegistryFiles}. */
export interface RegistryFileSlot<T> {
  /** File name on the `agent-registry` branch. */
  path: string;
  /**
   * The file at one immutable commit (never lagging, unlike a read by branch
   * name); the empty value and an undefined sha when the file does not exist there.
   */
  readAt(commitSha: string): Promise<{ value: T; sha: string | undefined }>;
  /** Exact text that is committed for `value`. */
  serialize(value: T): string;
}

export interface RegistryAtomicCommitOptions {
  factory: GitHubRepositoryFactory;
  /** Commit message. */
  message: string;
  /** Attempts before a contended write throws. */
  maxWriteAttempts: number;
  /** Wait between attempts. */
  sleep: (ms: number) => Promise<void>;
  /** Creates the registry branch when it is missing. */
  ensureBranch: () => Promise<unknown>;
}

/** Git's own object id of a blob: what GitHub assigns to `content` committed as a file. */
function blobSha(text: string): string {
  return createHash("sha1")
    .update(`blob ${Buffer.byteLength(text)}\0${text}`)
    .digest("hex");
}

/**
 * Change two files of the registry branch in ONE Git commit.
 *
 * Reads both files at the branch head commit, applies `mutator`, then writes
 * tree (`base_tree` = head tree, file contents inline) -> commit (parent = head) ->
 * `updateRef` WITHOUT force. A lost compare-and-swap (the branch moved) means another writer
 * (of either file) committed first: both files are re-read at the new head and `mutator`
 * runs again, after a jittered backoff, up to `maxWriteAttempts`. Nothing is visible until
 * `updateRef` succeeds, so a failure at any step leaves both files untouched.
 *
 * Round trips of an uncontended commit: both reads at once, then tree, commit, ref update.
 * The first attempt starts from the head this process itself last wrote (see
 * {@link RegistryReadGuard.knownHead}) and reads the ref and the head commit only when that is
 * unknown or proved stale; a stale guess loses the ref update like any race and is retried at
 * once from the real head, without using up an attempt.
 *
 * `mutator` MUST be a pure function of its arguments (it runs once per
 * attempt, on private copies). A file whose serialized text did not change is
 * not rewritten; when neither changed nothing is committed.
 *
 * @returns the committed (or unchanged) values.
 * @throws {RegistryContentionError} when every attempt lost the compare-and-swap.
 */
export async function commitRegistryFiles<A, B>(
  options: RegistryAtomicCommitOptions,
  slotA: RegistryFileSlot<A>,
  slotB: RegistryFileSlot<B>,
  mutator: (a: A, b: B) => { a: A; b: B }
): Promise<{ a: A; b: B }> {
  const { factory, maxWriteAttempts } = options;
  const octokit = factory.getOctokit();
  const { owner, repo } = factory.getConfig();
  const ref = `heads/${AGENT_REGISTRY_BRANCH}`;
  const guard = registryReadGuard(factory);

  const headCommit = async (): Promise<string> => {
    const { data } = await octokit.rest.git.getRef({ owner, repo, ref });
    return data.object.sha;
  };
  const treeOf = async (commitSha: string): Promise<string> => {
    const { data } = await octokit.rest.git.getCommit({ owner, repo, commit_sha: commitSha });
    return data.tree.sha;
  };

  let current: { commitSha: string; treeSha?: string };
  let fromGuess = false;
  const known = guard.knownHead();
  if (known) {
    current = known;
    fromGuess = true;
  } else {
    try {
      current = { commitSha: await headCommit() };
    } catch (error) {
      const status = httpStatus(error);
      const missing = status === 404 || (status === 409 && /empty/i.test(errorMessage(error)));
      if (!missing) throw error;
      await options.ensureBranch();
      current = { commitSha: await headCommit() };
    }
  }

  for (let attempt = 0; attempt < maxWriteAttempts; attempt++) {
    const [readA, readB, treeSha] = await Promise.all([
      slotA.readAt(current.commitSha),
      slotB.readAt(current.commitSha),
      current.treeSha ?? treeOf(current.commitSha),
    ]);
    const next = mutator(structuredClone(readA.value), structuredClone(readB.value));
    const textA = slotA.serialize(next.a);
    const textB = slotB.serialize(next.b);
    const changedA = textA !== slotA.serialize(readA.value);
    const changedB = textB !== slotB.serialize(readB.value);
    if (!changedA && !changedB) {
      // Nothing is written, so nothing would catch a stale guess: a refusal or a no-op decided on
      // an old head must be confirmed against the real one before it is reported.
      if (fromGuess) {
        const real = await headCommit();
        if (real !== current.commitSha) {
          guard.forgetHead();
          fromGuess = false;
          attempt--;
          current = { commitSha: real };
          continue;
        }
      }
      return { a: readA.value, b: readB.value };
    }

    const writes: Array<{ path: string; text: string; previousSha: string | undefined }> = [];
    if (changedA) writes.push({ path: slotA.path, text: textA, previousSha: readA.sha });
    if (changedB) writes.push({ path: slotB.path, text: textB, previousSha: readB.sha });

    const { data: tree } = await octokit.rest.git.createTree({
      owner,
      repo,
      base_tree: treeSha,
      tree: writes.map((write) => ({
        path: write.path,
        mode: "100644" as const,
        type: "blob" as const,
        content: write.text,
      })),
    });
    const { data: commit } = await octokit.rest.git.createCommit({
      owner,
      repo,
      message: options.message,
      tree: tree.sha,
      parents: [current.commitSha],
    });

    try {
      await octokit.rest.git.updateRef({ owner, repo, ref, sha: commit.sha, force: false });
      for (const write of writes) {
        guard.recordWrite(write.path, write.previousSha, {
          sha: blobSha(write.text),
          text: write.text,
        });
      }
      guard.recordHead({ commitSha: commit.sha, treeSha: tree.sha });
      return { a: next.a, b: next.b };
    } catch (error) {
      if (!isRefUpdateConflict(error)) throw error;
    }

    guard.forgetHead();
    if (fromGuess) {
      // The remembered head was only a guess: look at the real one without spending an attempt.
      fromGuess = false;
      attempt--;
      current = { commitSha: await headCommit() };
      continue;
    }
    if (attempt + 1 < maxWriteAttempts) {
      await options.sleep(Math.random() * Math.min(2_000, 50 * 2 ** attempt));
      current = { commitSha: await headCommit() };
    }
  }

  throw new RegistryContentionError(
    `Could not update ${AGENT_REGISTRY_BRANCH}:${slotA.path} and ${slotB.path}: ${maxWriteAttempts} writes in a row lost the compare-and-swap to concurrent writers. Retry the operation.`
  );
}
