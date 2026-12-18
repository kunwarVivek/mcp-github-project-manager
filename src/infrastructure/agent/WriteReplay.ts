import { blobSha, type RegistryReadGuard } from "./RegistryReadGuard.js";
import { isAmbiguousWriteFailure } from "./WriteConflict.js";

/**
 * Replays of one call after writes that failed ambiguously; the failure after the last one is
 * surfaced. Deliberately fewer than the attempts a contended write may take (30-50): a 5xx that
 * persists ends in seconds with GitHub's own error, not after a minute of identical failures.
 * With the backoff below the waits are about 125-250, 250-500 and 500-1000 ms.
 */
export const MAX_AMBIGUOUS_REPLAYS = 3;

/** The backoff window of the first replay; each further one doubles it. */
const BACKOFF_BASE_MS = 250;

/** A file one attempt of a write loop committed, or tried to. */
export interface AttemptedFile {
  /** Path on the registry branch. */
  path: string;
  /** The exact text the attempt wrote. */
  text: string;
  /** The blob sha the attempt presented as the version it replaces; undefined when it created the file. */
  previousSha: string | undefined;
}

/**
 * What ONE compare-and-swap loop (`AgentStore.mutateAgents`, `RegistryBranchFile.update`,
 * `commitRegistryFiles`, `OpsPolicyStore.update`, `InsightStateStore.update`) knows about writes
 * that failed ambiguously ({@link isAmbiguousWriteFailure}): GitHub answered 5xx, or the
 * connection broke after the request may have left, so the write may have been applied.
 *
 * Such a write is replayed through the same loop as a lost race: re-read, re-run the mutator,
 * write again. That is safe because every write is preconditioned (the blob sha, or the
 * `expectedHeadOid`): one that landed cannot land twice, the replay loses the swap instead. What
 * it needs is a mutator that, run on a state already holding its own write, changes nothing or
 * says so; {@link maybeLanded} tells it when that is possible. Per ambiguous failure the loop:
 *
 * 1. calls {@link failed}, which surfaces the error itself unless it is ambiguous and a replay is
 *    left (the last attempt's error is what the caller gets: a plain 5xx stays a server error, a
 *    write GitHub failed on its side stays `GITHUB_OUTCOME_UNKNOWN`);
 * 2. reads the state again at once ({@link reread}), BEFORE waiting: a rival's commit during the
 *    wait would hide the write from step 3;
 * 3. asks {@link landed} whether the files are byte for byte what the failed attempt wrote (the
 *    same blob sha). They are when it landed and nothing came after it; the loop then returns
 *    without running the mutator, so a result the mutator computed on that attempt is still the
 *    right one. This is what keeps a delta (`tokens += n`) or a guard ("still in review") exact
 *    in the uncontended case. A landing is pinned in the {@link RegistryReadGuard} like a write
 *    that was answered, so a read that lags behind it is corrected;
 * 4. waits ({@link pause}) and goes on with the next attempt.
 */
export class WriteReplay {
  private failures = 0;
  private lastError: unknown;
  private attempted: ReadonlyArray<AttemptedFile & { sha: string }> = [];
  private backoffOwed = false;

  /**
   * An earlier attempt of this call failed ambiguously, so the state the mutator is run on may
   * already hold that attempt's write. A mutator that can tell its own write from a rival's
   * (a record with its id and timestamp; a counter it reported earlier) treats it as done.
   */
  get maybeLanded(): boolean {
    return this.failures > 0;
  }

  /**
   * The attempt that wrote `attempted` failed with `error`.
   *
   * @param attemptLeft whether the loop has an attempt after this one.
   * @throws `error` itself unless it is ambiguous and a replay is left.
   */
  failed(error: unknown, attempted: readonly AttemptedFile[], attemptLeft: boolean): void {
    if (!isAmbiguousWriteFailure(error) || !attemptLeft || this.failures >= MAX_AMBIGUOUS_REPLAYS) {
      throw error;
    }
    this.failures++;
    this.lastError = error;
    this.attempted = attempted.map((file) => ({ ...file, sha: blobSha(file.text) }));
    this.backoffOwed = true;
  }

  /**
   * Read the state after an ambiguous failure. A read that fails too surfaces the write's error:
   * it is the one that says the write may have landed, which a caller deciding whether to retry
   * must not lose.
   */
  async reread<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch {
      throw this.lastError;
    }
  }

  /**
   * Whether the state just read already holds what an attempt that failed ambiguously wrote:
   * every file it wrote is at the blob sha of its text. `shaOf` gives the sha a file was read at,
   * undefined while it does not exist. A blob sha is the hash of the file's exact bytes, so
   * this holds when the write landed and nothing replaced those files since, however a store
   * parses and re-serializes them. A landing is recorded with `guard` as a committed write (the
   * remembered branch head predates it and is dropped).
   */
  landed(guard: RegistryReadGuard, shaOf: (path: string) => string | undefined): boolean {
    if (this.failures === 0 || !this.attempted.every(({ path, sha }) => shaOf(path) === sha)) {
      return false;
    }
    for (const { path, previousSha, sha, text } of this.attempted) {
      guard.recordWrite(path, previousSha, { sha, text });
    }
    guard.forgetHead();
    return true;
  }

  /** Wait out the backoff owed to the last ambiguous failure, once; a no-op otherwise. */
  async pause(sleep: (ms: number) => Promise<void>): Promise<void> {
    if (!this.backoffOwed) return;
    this.backoffOwed = false;
    const window = BACKOFF_BASE_MS * 2 ** (this.failures - 1);
    await sleep(window / 2 + Math.random() * (window / 2));
  }
}
