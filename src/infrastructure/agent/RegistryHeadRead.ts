import { AGENT_REGISTRY_BRANCH } from "../../domain/agent-orchestration-types.js";
import { GitHubApiError } from "../../domain/errors.js";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory.js";
import type { KnownHead, PinnedFile } from "./RegistryReadGuard.js";

/**
 * The head of the registry branch and two of its files, in ONE GraphQL request.
 *
 * `Ref.target` and `Commit.file(path:)` are resolved against the same commit object, so the oid
 * and the files are one snapshot: the oid is what `createCommitOnBranch` takes as `expectedHeadOid`
 * and the files are exactly what that head holds (docs.github.com/en/graphql/reference/git:
 * `Ref.target`, `TreeEntry`, `Blob.text` / `isTruncated`; `Commit.file` in /reference/commits).
 * A ref read followed by file reads at the commit it named were two sequential round trips.
 */
const READ_HEAD = `query($owner: String!, $repo: String!, $branch: String!, $pathA: String!, $pathB: String!) {
  repository(owner: $owner, name: $repo) {
    ref(qualifiedName: $branch) {
      target {
        oid
        ... on Commit {
          a: file(path: $pathA) { oid object { ... on Blob { byteSize isTruncated text } } }
          b: file(path: $pathB) { oid object { ... on Blob { byteSize isTruncated text } } }
        }
      }
    }
  }
}`;

/**
 * `Commit.file` as the query selects it. The schema allows `null`, but GitHub answers a path that
 * is not in the commit with a NOT_FOUND error for the whole request (verified against
 * api.github.com), see {@link readRegistryHead}.
 */
interface FileEntry {
  /** The Git blob id: the sha the Contents API reports for the file. */
  oid: string;
  /** A directory (a tree) carries none of the blob fields. */
  object: { byteSize?: number; isTruncated?: boolean; text?: string | null } | null;
}

interface HeadReadResult {
  repository: {
    ref: { target: { oid: string; a: FileEntry | null; b: FileEntry | null } | null } | null;
  };
}

/**
 * GitHub cuts `Blob.text` at 512,000 bytes and flags `isTruncated`; the cut text is NOT null, so
 * a reader that skipped the flag would parse half a file. `byteSize` is the real size: text whose
 * UTF-8 length differs from it is not the file either (binary or lossy decoding).
 */
function wholeFile(entry: FileEntry | null): PinnedFile | undefined {
  const blob = entry?.object;
  if (!entry || blob?.isTruncated !== false || typeof blob.text !== "string") return undefined;
  return Buffer.byteLength(blob.text, "utf8") === blob.byteSize
    ? { sha: entry.oid, text: blob.text }
    : undefined;
}

/**
 * Read the registry branch's head as GitHub has it now, with `pathA` and `pathB` at that commit.
 *
 * `file(path)` of the result holds a file only when this request returned all of it. A file that
 * is cut off (above 512,000 bytes) or is not a regular file is left to the caller's own read at
 * `commitSha`, which decides what that means (too large for the Contents API, an error): the
 * commit is immutable, so that read is still the same snapshot.
 *
 * @returns `undefined` when this one request cannot name the head: the branch does not exist (an
 * empty repository has no refs either), or GitHub answers NOT_FOUND, which it does for the whole
 * request, dropping the files that are there, when a path is not in the commit (a claim file
 * before the first claim). The caller then reads the ref and each file at the commit it names.
 * Any other failure is thrown.
 */
export async function readRegistryHead(
  factory: GitHubRepositoryFactory,
  pathA: string,
  pathB: string
): Promise<KnownHead | undefined> {
  let result: HeadReadResult;
  try {
    result = await factory.graphql<HeadReadResult>(READ_HEAD, {
      branch: `refs/heads/${AGENT_REGISTRY_BRANCH}`,
      pathA,
      pathB,
    });
  } catch (error) {
    if (error instanceof GitHubApiError && error.code === "NOT_FOUND") return undefined;
    throw error;
  }
  const target = result.repository.ref?.target;
  if (!target) return undefined;
  const files = new Map([
    [pathA, wholeFile(target.a)],
    [pathB, wholeFile(target.b)],
  ]);
  return { commitSha: target.oid, file: (path) => files.get(path) };
}
