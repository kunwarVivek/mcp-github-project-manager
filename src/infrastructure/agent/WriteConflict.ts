/**
 * How a failed write to the `agent-registry` branch is read: one place for every store
 * (registry, branch files, atomic two-file commit, ops policy, insight state).
 *
 * GitHub's answers to a compare-and-swap that lost to a concurrent writer:
 * - Contents API `PUT` with a stale blob sha: `409` ("... does not match ...").
 * - Contents API `PUT` creating a file a rival created first: `422` `"sha" wasn't supplied`.
 * - GraphQL `createCommitOnBranch` whose `expectedHeadOid` is no longer the head: an error of type
 *   `STALE_DATA`, "Expected branch to point to ... but it did not" (no HTTP status). Under real
 *   cross-process contention GitHub answers the same loss with a `FORBIDDEN`-typed error whose
 *   message is only "is at <sha> but expected <sha>", which GitHubErrorHandler words as
 *   "Permission denied while ...: is at ... but expected ...". The two shas are what tells it from
 *   a genuine permission error.
 * - Git refs `PATCH` (non-force) after the head moved: `422` "Update is not a fast forward" or,
 *   as observed on github.com under concurrent updates, `422` "Reference cannot be updated"
 *   (docs.github.com/rest/git/refs#update-a-reference lists only the status codes, not the texts).
 * A rule or protection rejection can answer 409/422 too but never resolves by retrying.
 */

/** A rule/protection rejection looks like a conflict but never resolves by retrying. */
export const RULE_REJECTION =
  /rule violation|protected branch|branch protection|ruleset|GH006|GH013|required status|required review/i;

const REF_MOVED = /fast.?forward|reference cannot be updated/i;
/** GraphQL `createCommitOnBranch` with an `expectedHeadOid` the branch no longer has: type `STALE_DATA`. */
const GRAPHQL_HEAD_MOVED =
  /\[STALE_DATA\]|expected branch to point to|\bis at [0-9a-f]{40} but expected [0-9a-f]{40}\b/i;
const SHA_REQUIRED = /sha/i;

export function httpStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "status" in error) {
    const { status } = error;
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True when GitHub refused for a rule or protection: retrying cannot help. */
export function isRuleRejection(error: unknown): boolean {
  return RULE_REJECTION.test(errorMessage(error));
}

export interface WriteConflictContext {
  /**
   * The write presented a blob sha (`true`) or created the file (`false`). A 422 about a missing
   * `sha` is a lost race only on a create; with a sha it is a malformed request.
   */
  presentedSha: boolean;
}

/**
 * Whether `error` from a Contents API `PUT` means another writer got there first: the caller
 * re-reads and re-applies its mutation. A store that treats a 409 on an empty repository
 * differently checks that first.
 */
export function isContentsWriteConflict(error: unknown, context: WriteConflictContext): boolean {
  if (isRuleRejection(error)) return false;
  const status = httpStatus(error);
  if (status === 409) return true;
  if (status !== 422) return false;
  const message = errorMessage(error);
  // The Contents API moves the branch ref itself, so it can lose the same race a ref update does.
  return REF_MOVED.test(message) || (!context.presentedSha && SHA_REQUIRED.test(message));
}

/**
 * Whether `error` from a branch write that expects a head (a non-force Git ref update, or
 * GraphQL `createCommitOnBranch` with `expectedHeadOid`) means the head moved under us.
 */
export function isRefUpdateConflict(error: unknown): boolean {
  if (isRuleRejection(error)) return false;
  if (GRAPHQL_HEAD_MOVED.test(errorMessage(error))) return true;
  const status = httpStatus(error);
  if (status === 409) return true;
  return status === 422 && REF_MOVED.test(errorMessage(error));
}

/**
 * Thrown when every attempt of a compare-and-swap loop lost to concurrent writers. The stored
 * data is intact and the operation is safe to retry; callers map it to a typed refusal.
 */
export class RegistryContentionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistryContentionError";
  }
}
