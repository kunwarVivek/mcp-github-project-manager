import { describe, expect, it, vi } from "vitest";
import { GitHubApiError } from "../../../../domain/errors";
import { MCPErrorCode } from "../../../../domain/mcp-types";
import {
  commitRegistryFiles,
  type RegistryFileSlot,
} from "../../../../infrastructure/agent/RegistryAtomicCommit";
import { blobSha, registryReadGuard } from "../../../../infrastructure/agent/RegistryReadGuard";
import { MAX_AMBIGUOUS_REPLAYS } from "../../../../infrastructure/agent/WriteReplay";
import { FakeGitHub } from "../../../helpers/FakeGitHub";

/**
 * `commitRegistryFiles` when GitHub answers the commit with an error that leaves open whether it
 * applied: the commit is replayed like a lost race, and a replay that finds the files exactly as
 * the failed commit wrote them returns instead of writing again.
 */

const BRANCH = "agent-registry";

interface Doc {
  n: number;
}

/** A `{n}` file as the slots read it: a file that is missing (or the legacy `[]`) is `{ n: 0 }`. */
function decode(text: string | undefined): Doc {
  const parsed = text ? (JSON.parse(text) as Doc | unknown[]) : undefined;
  return parsed && !Array.isArray(parsed) ? parsed : { n: 0 };
}

/** A slot over a JSON `{n}` file, read at the branch tip with the blob sha GitHub gives it. */
function slot(fake: FakeGitHub, path: string): RegistryFileSlot<Doc> {
  return {
    path,
    async readAt() {
      const text = fake.fileText(BRANCH, path);
      return { value: decode(text), sha: text === undefined ? undefined : blobSha(text) };
    },
    serialize: (value) => JSON.stringify(value),
  };
}

function world(maxWriteAttempts = 10) {
  const fake = new FakeGitHub();
  fake.seedRegistry([]);
  const factory = fake.asFactory();
  const waits: number[] = [];
  /** What happens while the loop waits out a backoff (another process commits, say). */
  const during = { wait: () => {} };
  const options = {
    factory,
    message: "test commit",
    maxWriteAttempts,
    sleep: async (ms: number) => {
      waits.push(ms);
      during.wait();
    },
    ensureBranch: vi.fn(async () => undefined),
  };
  /** Mutators that record the `maybeLanded` flag each attempt was given. */
  const flags: boolean[] = [];
  /** The commit evidence (`landed`) each attempt was given. */
  const evidence: Array<boolean | undefined> = [];
  const commit = (mutator: (a: Doc, b: Doc, maybeLanded: boolean) => { a: Doc; b: Doc } = bump) =>
    commitRegistryFiles(
      options,
      slot(fake, "claims.json"),
      slot(fake, "registry.json"),
      (a, b, maybeLanded, landed) => {
        flags.push(maybeLanded);
        evidence.push(landed);
        return mutator(a, b, maybeLanded);
      }
    );
  return { fake, factory, waits, during, flags, evidence, commit };
}

const bump = (a: Doc, b: Doc) => ({ a: { n: a.n + 1 }, b: { n: b.n + 10 } });

const commitRequests = (fake: FakeGitHub) =>
  fake.graphql.mock.calls.filter(([query]) => FakeGitHub.isCommitOnBranch(query)).length;

/** What the request executor makes of a mutation GitHub failed on its side. */
const outcomeUnknown = () =>
  new GitHubApiError(
    "Something went wrong while executing your query",
    undefined,
    "GITHUB_OUTCOME_UNKNOWN",
    MCPErrorCode.GITHUB_OUTCOME_UNKNOWN,
    { outcomeUnknown: true, githubRequestId: "A1B2:C3D4" }
  );
const badGateway = () =>
  new GitHubApiError("Bad Gateway", 502, "API_ERROR", MCPErrorCode.GITHUB_SERVER_ERROR);

describe("commitRegistryFiles: a commit answered with an error that may have applied", () => {
  it("that landed returns the values it wrote and is not committed again", async () => {
    const w = world();
    const before = w.fake.commitCount(BRANCH);
    w.fake.failCommits(outcomeUnknown(), { times: 1, landed: true });

    const out = await w.commit();

    expect(out).toEqual({ a: { n: 1 }, b: { n: 10 } });
    expect(commitRequests(w.fake)).toBe(1);
    expect(w.fake.commitCount(BRANCH) - before).toBe(1);
    expect(w.flags).toEqual([false]);
    expect(w.waits).toEqual([]);
  });

  it("that did not land is replayed after a short wait, with the replay told it may have landed", async () => {
    const w = world();
    const before = w.fake.commitCount(BRANCH);
    w.fake.failCommits(badGateway(), { times: 1, landed: false });

    const out = await w.commit();

    expect(out).toEqual({ a: { n: 1 }, b: { n: 10 } });
    expect(commitRequests(w.fake)).toBe(2);
    expect(w.fake.commitCount(BRANCH) - before).toBe(1);
    expect(w.flags).toEqual([false, true]);
    expect(w.waits).toHaveLength(1);
  });

  it("that keeps failing is replayed a few times, then surfaces the error unchanged", async () => {
    const w = world();
    const before = w.fake.commitCount(BRANCH);
    const failure = outcomeUnknown();
    w.fake.failCommits(failure, { times: 99, landed: false });

    await expect(w.commit()).rejects.toBe(failure);

    expect(failure.mcpErrorCode).toBe(MCPErrorCode.GITHUB_OUTCOME_UNKNOWN);
    expect(commitRequests(w.fake)).toBe(1 + MAX_AMBIGUOUS_REPLAYS);
    expect(w.flags).toEqual([false, true, true, true]);
    expect(w.waits).toHaveLength(MAX_AMBIGUOUS_REPLAYS);
    expect(w.fake.commitCount(BRANCH)).toBe(before);
    expect(w.fake.fileText(BRANCH, "claims.json")).toBeUndefined();
  });

  it("shares the attempts the call has: with two, it replays once", async () => {
    const w = world(2);
    const failure = badGateway();
    w.fake.failCommits(failure, { times: 99, landed: false });

    await expect(w.commit()).rejects.toBe(failure);

    expect(commitRequests(w.fake)).toBe(2);
  });

  it("that did not land, with a rival committing during the wait, loses the swap once and lands on top of the rival", async () => {
    const w = world();
    let rivalDone = false;
    w.during.wait = () => {
      if (!rivalDone) w.fake.rivalWrite("claims.json", '{"n":5}');
      rivalDone = true;
    };
    w.fake.failCommits(badGateway(), { times: 1, landed: false });

    const out = await w.commit();

    expect(out).toEqual({ a: { n: 6 }, b: { n: 10 } });
    expect(w.fake.fileText(BRANCH, "claims.json")).toBe('{"n":6}');
    // The files were read before the wait, so the replay's commit lost the swap to the rival's
    // and the next attempt read the rival's; both were replays of a failure that may have landed.
    expect(w.flags).toEqual([false, true, true]);
    expect(commitRequests(w.fake)).toBe(3);
  });

  it("that landed, with a rival on top, is left to a mutator that knows its own write", async () => {
    const w = world();
    w.fake.failCommits(badGateway(), {
      times: 1,
      landed: true,
      afterLanding: () => w.fake.rivalWrite("claims.json", '{"n":50}'),
    });

    // The files no longer read as written, so the replay runs the mutator: it sees its own
    // write in `b` (a counter at 10) and the rival's in `a`.
    const out = await w.commit((a, b, maybeLanded) =>
      maybeLanded && b.n >= 10 ? { a, b } : bump(a, b)
    );

    expect(out).toEqual({ a: { n: 50 }, b: { n: 10 } });
    expect(w.flags).toEqual([false, true]);
    expect(commitRequests(w.fake)).toBe(1);
    expect(w.fake.fileText(BRANCH, "registry.json")).toBe('{"n":10}');
  });

  it("a lost race is not mistaken for one: the replay is not told the write may have landed", async () => {
    const w = world();
    // A rival commits between the mutator and the commit: the compare-and-swap is lost.
    let rivalDone = false;
    const out = await w.commit((a, b) => {
      if (!rivalDone) {
        rivalDone = true;
        w.fake.rivalWrite("claims.json", '{"n":5}');
      }
      return bump(a, b);
    });

    expect(out).toEqual({ a: { n: 6 }, b: { n: 10 } });
    expect(w.flags).toEqual([false, false]);
  });

  it("pins what landed like an answered commit, so a read that lags behind it is corrected", async () => {
    const w = world();
    w.fake.failCommits(outcomeUnknown(), { times: 1, landed: true });
    const guard = registryReadGuard(w.factory);

    await w.commit();

    // `claims.json` did not exist before: a read that still says so is stale.
    expect(guard.resolve("claims.json", undefined)).toEqual({
      sha: blobSha('{"n":1}'),
      text: '{"n":1}',
    });
    expect(guard.resolve("registry.json", blobSha("[]"))).toEqual({
      sha: blobSha('{"n":10}'),
      text: '{"n":10}',
    });
  });

  it("tells a replay whether its own commit is in the history: a rival writing the same files is no evidence", async () => {
    // Landed, a rival on top: the nonce of the failed attempt is in the history.
    const landed = world();
    landed.fake.failCommits(badGateway(), {
      times: 1,
      landed: true,
      afterLanding: () => landed.fake.rivalWrite("claims.json", '{"n":50}'),
    });
    await landed.commit((a, b, maybeLanded) => (maybeLanded && b.n >= 10 ? { a, b } : bump(a, b)));
    expect(landed.evidence).toEqual([undefined, true]);

    // Not landed, a rival wrote while the loop waited: no commit of this call is in the history,
    // even though the rival's files could have been byte for byte the ones this call would write.
    const rival = world();
    rival.during.wait = () => rival.fake.rivalWrite("claims.json", '{"n":1}');
    rival.fake.failCommits(badGateway(), { times: 1, landed: false });
    await rival.commit(bump);
    expect(rival.evidence[1]).toBe(false);
  });
});
