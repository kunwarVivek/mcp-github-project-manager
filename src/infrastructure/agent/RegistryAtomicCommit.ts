import { randomUUID } from "node:crypto";
import { AGENT_REGISTRY_BRANCH } from "../../domain/agent-orchestration-types.js";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory.js";
import { readRegistryHead } from "./RegistryHeadRead.js";
import { blobSha, type KnownHead, registryReadGuard } from "./RegistryReadGuard.js";
import {
  errorMessage,
  httpStatus,
  isRefUpdateConflict,
  RegistryContentionError,
} from "./WriteConflict.js";
import { WriteReplay } from "./WriteReplay.js";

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
  /**
   * The file from text this process already holds: the commit it wrote, or what the one request
   * that read the head returned whole. Such a file is not read again. Omit it and the file is
   * always read with {@link readAt}.
   */
  parse?(text: string, sha: string): { value: T; sha: string | undefined };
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

const CREATE_COMMIT_ON_BRANCH = `mutation($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid } }
}`;

interface CreateCommitOnBranchResult {
  createCommitOnBranch: { commit: { oid: string } };
}

/**
 * Change two files of the registry branch in ONE Git commit.
 *
 * Reads both files at the branch head commit, applies `mutator`, then commits them with ONE
 * GraphQL `createCommitOnBranch` whose `expectedHeadOid` is that head: the branch moves only if
 * it still points there. A lost compare-and-swap (the branch moved) means another writer
 * (of either file) committed first: both files are re-read at the new head and `mutator`
 * runs again, after a jittered backoff, up to `maxWriteAttempts`. Nothing is visible until
 * the commit succeeds, so a failure at any step leaves both files untouched.
 *
 * Round trips of an uncontended commit: one. The first attempt starts from the head this process
 * itself last wrote (see {@link RegistryReadGuard.knownHead}) together with the text it
 * committed there, so it reads neither the ref nor the files. When that is unknown, expired or
 * proved stale, the head and both files are read in ONE GraphQL request ({@link readRegistryHead}),
 * so the files and the `expectedHeadOid` are one snapshot and a cold commit is two round trips.
 * A file that request could not return whole (cut off above 512,000 bytes) is read with the
 * slot's `readAt` at that same commit. When it cannot name the head at all (the branch does not
 * exist yet, or a file is not in the commit: the first claim of a repository) the ref is read on
 * its own and both files at the commit it names. A stale guess loses the commit like any race
 * and is retried at once from the real head, without using up an attempt.
 *
 * A commit GitHub answers with an error that leaves open whether it applied (a 5xx, a GraphQL
 * failure on GitHub's side, a connection that broke after the request left) is replayed like a
 * lost race: the head and both files are read again (at once, before any wait), and when the files
 * are exactly as the failed commit wrote them it landed and nothing is written; otherwise the
 * mutator runs again after a small backoff, up to a few such replays (see {@link WriteReplay}),
 * and the last error is then thrown unchanged. `expectedHeadOid` is what makes the replay safe: a
 * commit that did land has moved the head, so writing it again loses the swap.
 *
 * `mutator` MUST be a pure function of its arguments (it runs once per
 * attempt, on private copies). A file whose serialized text did not change is
 * not rewritten; when neither changed nothing is committed. Its third argument, `maybeLanded`, is
 * true on a replay after such an error: the files it is given may already hold the failed
 * attempt's own write, which a mutator able to tell its own write from a rival's treats as done.
 * Its fourth, `landed`, is the evidence for that when the head moved on: every attempt's commit
 * carries a unique nonce in its message, and the commits between the head the first failed
 * attempt started from and the head now are searched for one (`true`: an attempt of this call is
 * in the history, `false`: none is, `undefined`: no failed attempt yet, or the history could not
 * be read whole). Equal files are no evidence: a rival may write exactly what this call would.
 *
 * @returns the committed (or unchanged) values.
 * @throws {RegistryContentionError} when every attempt lost the compare-and-swap.
 */
export async function commitRegistryFiles<A, B>(
  options: RegistryAtomicCommitOptions,
  slotA: RegistryFileSlot<A>,
  slotB: RegistryFileSlot<B>,
  mutator: (a: A, b: B, maybeLanded: boolean, landed: boolean | undefined) => { a: A; b: B }
): Promise<{ a: A; b: B }> {
  const { factory, maxWriteAttempts } = options;
  const octokit = factory.getOctokit();
  const { owner, repo } = factory.getConfig();
  const ref = `heads/${AGENT_REGISTRY_BRANCH}`;
  const guard = registryReadGuard(factory);
  const replay = new WriteReplay();
  /** Nonces of this call's attempts that failed ambiguously, and the head the first of them started from. */
  const nonces: string[] = [];
  let firstBase: string | undefined;
  let landed: boolean | undefined;

  /** Whether a commit carrying one of `nonces` lies between `base` (exclusive) and `head`; undefined when unreadable. */
  const nonceLanded = async (head: string, base: string): Promise<boolean | undefined> => {
    if (head === base) return false;
    try {
      const { data } = await octokit.rest.repos.listCommits({
        owner,
        repo,
        sha: head,
        per_page: 100,
      });
      for (const entry of data) {
        if (entry.sha === base) return false;
        if (nonces.some((nonce) => entry.commit.message.includes(nonce))) return true;
      }
      return undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * The branch head as GitHub has it NOW, with the files at it when one request can give both.
   * Otherwise (see {@link readRegistryHead}) the head is the ref on its own and holds no file:
   * each slot is read at that commit.
   */
  const readHead = async (): Promise<KnownHead> => {
    const head = await readRegistryHead(factory, slotA.path, slotB.path);
    if (head) return head;
    const { data } = await octokit.rest.git.getRef({ owner, repo, ref });
    return { commitSha: data.object.sha, file: () => undefined };
  };
  let current: KnownHead;
  let fromGuess = false;
  const known = guard.knownHead();
  if (known) {
    current = known;
    fromGuess = true;
  } else {
    try {
      current = await readHead();
    } catch (error) {
      const status = httpStatus(error);
      const missing = status === 404 || (status === 409 && /empty/i.test(errorMessage(error)));
      if (!missing) throw error;
      await options.ensureBranch();
      current = await readHead();
    }
  }

  for (let attempt = 0; attempt < maxWriteAttempts; attempt++) {
    const readSlot = <T>(slot: RegistryFileSlot<T>) => {
      const held = current.file(slot.path);
      return held && slot.parse
        ? Promise.resolve(slot.parse(held.text, held.sha))
        : slot.readAt(current.commitSha);
    };
    const [readA, readB] = await Promise.all([readSlot(slotA), readSlot(slotB)]);
    // An earlier attempt GitHub answered with an error may have landed: then both files read
    // exactly as it wrote them, and there is nothing left to write.
    if (replay.landed(guard, (path) => (path === slotA.path ? readA.sha : readB.sha))) {
      return { a: readA.value, b: readB.value };
    }
    let next: { a: A; b: B };
    try {
      next = mutator(
        structuredClone(readA.value),
        structuredClone(readB.value),
        replay.maybeLanded,
        landed
      );
    } catch (error) {
      // A refusal is decided on the files as read. On a guessed head those are the text this
      // process last wrote, which another process may have changed since (an agent it registered):
      // nothing would catch that, so the refusal is only believed on the real head.
      if (fromGuess) {
        const real = await readHead().catch(() => current);
        if (real.commitSha !== current.commitSha) {
          guard.forgetHead();
          fromGuess = false;
          attempt--;
          current = real;
          continue;
        }
      }
      throw error;
    }
    const textA = slotA.serialize(next.a);
    const textB = slotB.serialize(next.b);
    const changedA = textA !== slotA.serialize(readA.value);
    const changedB = textB !== slotB.serialize(readB.value);
    if (!changedA && !changedB) {
      // Nothing is written, so nothing would catch a stale guess: a refusal or a no-op decided on
      // an old head must be confirmed against the real one before it is reported.
      if (fromGuess) {
        const real = await readHead();
        if (real.commitSha !== current.commitSha) {
          guard.forgetHead();
          fromGuess = false;
          attempt--;
          current = real;
          continue;
        }
      }
      return { a: readA.value, b: readB.value };
    }

    const writes: Array<{ path: string; text: string; previousSha: string | undefined }> = [];
    if (changedA) writes.push({ path: slotA.path, text: textA, previousSha: readA.sha });
    if (changedB) writes.push({ path: slotB.path, text: textB, previousSha: readB.sha });

    await replay.pause(options.sleep);
    const nonce = randomUUID();
    try {
      // One request: GitHub builds the tree and the commit on `expectedHeadOid` and moves the
      // branch only if it still points there, the same compare-and-swap as a non-force ref update.
      const { createCommitOnBranch } = await factory.graphql<CreateCommitOnBranchResult>(
        CREATE_COMMIT_ON_BRANCH,
        {
          input: {
            branch: {
              repositoryNameWithOwner: `${owner}/${repo}`,
              branchName: AGENT_REGISTRY_BRANCH,
            },
            message: { headline: options.message, body: `Attempt: ${nonce}` },
            expectedHeadOid: current.commitSha,
            fileChanges: {
              additions: writes.map((write) => ({
                path: write.path,
                contents: Buffer.from(write.text, "utf8").toString("base64"),
              })),
            },
          },
        }
      );
      for (const write of writes) {
        guard.recordWrite(write.path, write.previousSha, {
          sha: blobSha(write.text),
          text: write.text,
        });
      }
      guard.recordHead(
        { commitSha: createCommitOnBranch.commit.oid },
        new Map(writes.map((w) => [w.path, { sha: blobSha(w.text), text: w.text }])),
        current.commitSha
      );
      return { a: next.a, b: next.b };
    } catch (error) {
      if (!isRefUpdateConflict(error)) {
        // The commit may or may not have moved the branch: the head this process remembers can no
        // longer be trusted, and the real one is read at once (the next pass asks whether the
        // files are as this commit wrote them).
        replay.failed(error, writes, attempt + 1 < maxWriteAttempts);
        nonces.push(nonce);
        firstBase ??= current.commitSha;
        const real = await replay.reread(readHead);
        landed = await nonceLanded(real.commitSha, firstBase);
        // A head that moved on (this commit landed, or a rival's did) makes the one this process
        // remembers stale; one that did not is still the head to start the next commit from.
        if (real.commitSha !== current.commitSha) guard.forgetHead();
        fromGuess = false;
        current = real;
        continue;
      }
    }

    guard.forgetHead();
    if (fromGuess) {
      // The remembered head was only a guess: look at the real one without spending an attempt.
      fromGuess = false;
      attempt--;
      current = await readHead();
      continue;
    }
    if (attempt + 1 < maxWriteAttempts) {
      await options.sleep(Math.random() * Math.min(2_000, 50 * 2 ** attempt));
      current = await readHead();
    }
  }

  throw new RegistryContentionError(
    `Could not update ${AGENT_REGISTRY_BRANCH}:${slotA.path} and ${slotB.path}: ${maxWriteAttempts} writes in a row lost the compare-and-swap to concurrent writers. Retry the operation.`
  );
}
