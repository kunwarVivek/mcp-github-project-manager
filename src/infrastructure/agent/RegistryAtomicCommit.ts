import { AGENT_REGISTRY_BRANCH } from "../../domain/agent-orchestration-types.js";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory.js";
import { registryReadGuard } from "./RegistryReadGuard.js";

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

/** A rule/protection rejection never resolves by retrying. */
const RULE_REJECTION =
  /rule violation|protected branch|branch protection|ruleset|GH006|GH013|required status|required review/i;

function httpStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "status" in error) {
    const { status } = error;
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The branch head moved (or the ref update lost a race): re-read and retry. */
function lostRace(error: unknown): boolean {
  const status = httpStatus(error);
  const message = errorMessage(error);
  if (RULE_REJECTION.test(message)) return false;
  return status === 409 || (status === 422 && /fast.?forward/i.test(message));
}

/**
 * Change two files of the registry branch in ONE Git commit.
 *
 * Reads both files at the branch head commit, applies `mutator`, then writes
 * blobs -> tree (`base_tree` = head tree) -> commit (parent = head) ->
 * `updateRef` WITHOUT force. A non-fast-forward answer means another writer
 * (of either file) committed first: the compare-and-swap lost, so both files
 * are re-read at the new head and `mutator` runs again, after a jittered
 * backoff, up to `maxWriteAttempts`. Nothing is visible until `updateRef`
 * succeeds, so a failure at any step leaves both files untouched.
 *
 * `mutator` MUST be a pure function of its arguments (it runs once per
 * attempt, on private copies). A file whose serialized text did not change is
 * not rewritten; when neither changed nothing is committed.
 *
 * @returns the committed (or unchanged) values.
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

  const head = async (): Promise<{ commitSha: string; treeSha: string }> => {
    const { data: refData } = await octokit.rest.git.getRef({ owner, repo, ref });
    const commitSha = refData.object.sha;
    const { data: commit } = await octokit.rest.git.getCommit({
      owner,
      repo,
      commit_sha: commitSha,
    });
    return { commitSha, treeSha: commit.tree.sha };
  };

  let current: { commitSha: string; treeSha: string };
  try {
    current = await head();
  } catch (error) {
    const status = httpStatus(error);
    const missing = status === 404 || (status === 409 && /empty/i.test(errorMessage(error)));
    if (!missing) throw error;
    await options.ensureBranch();
    current = await head();
  }

  for (let attempt = 0; attempt < maxWriteAttempts; attempt++) {
    const [readA, readB] = await Promise.all([
      slotA.readAt(current.commitSha),
      slotB.readAt(current.commitSha),
    ]);
    const next = mutator(structuredClone(readA.value), structuredClone(readB.value));
    const textA = slotA.serialize(next.a);
    const textB = slotB.serialize(next.b);
    const changedA = textA !== slotA.serialize(readA.value);
    const changedB = textB !== slotB.serialize(readB.value);
    if (!changedA && !changedB) return { a: readA.value, b: readB.value };

    const writes: Array<{ path: string; text: string; previousSha: string | undefined }> = [];
    if (changedA) writes.push({ path: slotA.path, text: textA, previousSha: readA.sha });
    if (changedB) writes.push({ path: slotB.path, text: textB, previousSha: readB.sha });

    const blobShas = await Promise.all(
      writes.map(async (write) => {
        const { data } = await octokit.rest.git.createBlob({
          owner,
          repo,
          content: write.text,
          encoding: "utf-8",
        });
        return data.sha;
      })
    );
    const { data: tree } = await octokit.rest.git.createTree({
      owner,
      repo,
      base_tree: current.treeSha,
      tree: writes.map((write, index) => ({
        path: write.path,
        mode: "100644" as const,
        type: "blob" as const,
        sha: blobShas[index] as string,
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
      const guard = registryReadGuard(factory);
      writes.forEach((write, index) => {
        guard.recordWrite(write.path, write.previousSha, {
          sha: blobShas[index] as string,
          text: write.text,
        });
      });
      return { a: next.a, b: next.b };
    } catch (error) {
      if (!lostRace(error)) throw error;
    }

    if (attempt + 1 < maxWriteAttempts) {
      await options.sleep(Math.random() * Math.min(2_000, 50 * 2 ** attempt));
      current = await head();
    }
  }

  throw new Error(
    `Could not update ${AGENT_REGISTRY_BRANCH}:${slotA.path} and ${slotB.path}: ${maxWriteAttempts} writes in a row lost the compare-and-swap to concurrent writers. Retry the operation.`
  );
}
