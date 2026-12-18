import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { Agent } from "../../../../domain/agent-orchestration-types";
import type { GitHubApiError } from "../../../../domain/errors";
import { AgentStore } from "../../../../infrastructure/agent/AgentStore";
import { clearItemHeartbeatTargets } from "../../../../infrastructure/agent/ItemHeartbeatStore";
import {
  commitRegistryFiles,
  type RegistryFileSlot,
} from "../../../../infrastructure/agent/RegistryAtomicCommit";
import { registryReadGuard } from "../../../../infrastructure/agent/RegistryReadGuard";
import { RegistryContentionError } from "../../../../infrastructure/agent/WriteConflict";
import type { AgentFieldProvisioner } from "../../../../services/agent/AgentFieldProvisioner";
import { TaskCheckoutService } from "../../../../services/agent/TaskCheckoutService";
import { BoardFake } from "../../../helpers/BoardFake";
import {
  type CommitOnBranchInput,
  FakeGitHub,
  type FakeHeadRead,
  GRAPHQL_BLOB_TEXT_LIMIT,
} from "../../../helpers/FakeGitHub";

const BRANCH = "agent-registry";
const PROJECT = "P1";

interface Doc {
  n: number;
}

/** A `{n}` file as the slots read it: a file that is missing (or the legacy `[]`) is `{ n: 0 }`. */
function decode(text: string | undefined): Doc {
  const parsed = text ? (JSON.parse(text) as Doc | unknown[]) : undefined;
  return parsed && !Array.isArray(parsed) ? parsed : { n: 0 };
}

/**
 * A slot over a JSON `{n}` file; `readAt` reads the branch tip and records the commit each read
 * was asked for, so `reads` lists the files the head read did not bring in whole.
 */
function slot(
  fake: FakeGitHub,
  path: string,
  reads: string[] = [],
  holdsText = false
): RegistryFileSlot<Doc> {
  return {
    ...(holdsText ? { parse: (text: string, sha: string) => ({ value: decode(text), sha }) } : {}),
    path,
    async readAt(commitSha) {
      reads.push(commitSha);
      const text = fake.fileText(BRANCH, path);
      return { value: decode(text), sha: text ? path : undefined };
    },
    serialize: (value) => JSON.stringify(value),
  };
}

function world(maxWriteAttempts = 5) {
  const fake = new FakeGitHub();
  fake.seedRegistry([]);
  const factory = fake.asFactory();
  const sleep = vi.fn(async (_ms: number) => {});
  const git = fake.rest.git;
  const calls: string[] = [];
  const real: Record<string, (...a: unknown[]) => Promise<unknown>> = {};
  const names = ["createBlob", "createTree", "createCommit", "updateRef"] as const;
  for (const name of names) {
    real[name] = git[name] as (...a: unknown[]) => Promise<unknown>;
  }
  /** Replace a git call (still counted in `calls`); `run` gets the untouched implementation. */
  const override = (
    name: (typeof names)[number],
    run: (original: (...a: unknown[]) => Promise<unknown>, ...a: unknown[]) => Promise<unknown>,
    once = false
  ) => {
    const impl = ((...a: unknown[]) => {
      calls.push(name);
      return run(real[name] as never, ...a);
    }) as never;
    const spy = git[name] as unknown as Mock<(...a: unknown[]) => Promise<unknown>>;
    if (once) spy.mockImplementationOnce(impl);
    else spy.mockImplementation(impl);
  };
  for (const name of names) {
    git[name] = vi.fn((...a: unknown[]) => {
      calls.push(name);
      return (real[name] as (...x: unknown[]) => Promise<unknown>)(...a);
    }) as never;
  }
  const options = {
    factory,
    message: "test commit",
    maxWriteAttempts,
    sleep,
    ensureBranch: vi.fn(async () => undefined),
  };
  return { fake, factory, git, calls, sleep, options, override };
}

const bump = (a: Doc, b: Doc) => ({ a: { n: a.n + 1 }, b: { n: b.n + 10 } });

/**
 * What the registry's requests look like to GitHub from the moment this is called: what each head
 * read answered (the oid, `"no branch"`, or `"failed: <code>"`), the `expectedHeadOid` each commit
 * named, and the ref reads of the REST API (a rival that reads the ref through it counts too).
 */
function watchTraffic(w: { fake: FakeGitHub; git: FakeGitHub["rest"]["git"] }) {
  const answer = w.fake.graphql.getMockImplementation() as (
    query: string,
    variables?: Record<string, unknown>
  ) => Promise<unknown>;
  const headReads: string[] = [];
  const commits: string[] = [];
  w.fake.graphql.mockImplementation((async (
    query: string,
    variables: Record<string, unknown> = {}
  ) => {
    if (FakeGitHub.isCommitOnBranch(query)) {
      commits.push((variables.input as CommitOnBranchInput).expectedHeadOid);
    }
    let result: unknown;
    try {
      result = await answer(query, variables);
    } catch (error) {
      if (FakeGitHub.isHeadRead(query)) headReads.push(`failed: ${(error as GitHubApiError).code}`);
      throw error;
    }
    if (FakeGitHub.isHeadRead(query)) {
      headReads.push((result as FakeHeadRead).repository.ref?.target.oid ?? "no branch");
    }
    return result;
  }) as never);
  return { headReads, commits, refReads: vi.spyOn(w.git, "getRef") };
}

/** Another process commits `claims.json` straight to the branch, behind this process's back. */
async function rivalWritesClaims(
  fake: FakeGitHub,
  n: number,
  extra: Record<string, unknown> = {}
): Promise<void> {
  const { git } = fake.rest;
  const base = { owner: "test-owner", repo: "test-repo" };
  const ref = `heads/${BRANCH}`;
  const { data: head } = await git.getRef({ ...base, ref });
  const { data: parent } = await git.getCommit({ ...base, commit_sha: head.object.sha });
  const { data: tree } = await git.createTree({
    ...base,
    base_tree: parent.tree.sha,
    tree: [
      {
        path: "claims.json",
        mode: "100644",
        type: "blob",
        content: JSON.stringify({ n, ...extra }),
      },
    ],
  });
  const { data: commit } = await git.createCommit({
    ...base,
    message: "rival",
    tree: tree.sha,
    parents: [head.object.sha],
  });
  await git.updateRef({ ...base, ref, sha: commit.sha, force: false });
}

describe("commitRegistryFiles", () => {
  it("writes the tree (contents inline), then the commit, then a non-force updateRef: one commit for both files", async () => {
    const w = world();
    const before = w.fake.commitCount(BRANCH);

    const out = await commitRegistryFiles(
      w.options,
      slot(w.fake, "claims.json"),
      slot(w.fake, "registry.json"),
      bump
    );

    expect(out).toEqual({ a: { n: 1 }, b: { n: 10 } });
    expect(w.calls).toEqual(["createTree", "createCommit", "updateRef"]);
    expect(w.git.updateRef).toHaveBeenCalledWith(
      expect.objectContaining({ ref: `heads/${BRANCH}`, force: false })
    );
    expect(w.fake.commitCount(BRANCH) - before).toBe(1);
    expect(w.fake.branchHistory(BRANCH).at(-1)?.paths.sort()).toEqual([
      "claims.json",
      "registry.json",
    ]);
    expect(JSON.parse(w.fake.fileText(BRANCH, "claims.json") as string)).toEqual({ n: 1 });
    expect(JSON.parse(w.fake.fileText(BRANCH, "registry.json") as string)).toEqual({ n: 10 });
  });

  it("commits only the file that changed, and nothing at all when neither did", async () => {
    const w = world();
    const before = w.fake.commitCount(BRANCH);

    await commitRegistryFiles(
      w.options,
      slot(w.fake, "claims.json"),
      slot(w.fake, "registry.json"),
      (a, b) => ({ a: { n: a.n + 1 }, b })
    );
    expect(w.git.createTree).toHaveBeenCalledWith(
      expect.objectContaining({
        tree: [expect.objectContaining({ path: "claims.json", content: '{"n":1}' })],
      })
    );
    expect(w.fake.branchHistory(BRANCH).at(-1)?.paths).toEqual(["claims.json"]);

    w.calls.length = 0;
    const same = await commitRegistryFiles(
      w.options,
      slot(w.fake, "claims.json"),
      slot(w.fake, "registry.json"),
      (a, b) => ({ a, b })
    );
    expect(same.a).toEqual({ n: 1 });
    expect(w.calls).toEqual([]);
    expect(w.fake.commitCount(BRANCH) - before).toBe(1);
  });

  it("a lost compare-and-swap re-reads both files at the new head and re-runs the mutator", async () => {
    const w = world();
    const reads: string[] = [];
    const seen: Array<[number, number]> = [];
    let rivalDone = false;
    w.override("updateRef", async (original, ...a) => {
      if (!rivalDone) {
        rivalDone = true;
        // Another writer (of claims.json) commits first: the head moves.
        await w.fake.rest.repos.createOrUpdateFileContents({
          owner: "test-owner",
          repo: "test-repo",
          path: "claims.json",
          message: "rival",
          content: Buffer.from(JSON.stringify({ n: 100 })).toString("base64"),
          branch: BRANCH,
        } as never);
      }
      return original(...a);
    });

    const out = await commitRegistryFiles(
      w.options,
      slot(w.fake, "claims.json", reads),
      slot(w.fake, "registry.json", reads),
      (a, b) => {
        seen.push([a.n, b.n]);
        return bump(a, b);
      }
    );

    // Attempt 1 saw the empty files, attempt 2 saw the rival's claims.json.
    expect(seen).toEqual([
      [0, 0],
      [100, 0],
    ]);
    expect(out).toEqual({ a: { n: 101 }, b: { n: 10 } });
    expect(w.calls.filter((c) => c === "updateRef")).toHaveLength(2);
    expect(w.sleep).toHaveBeenCalledTimes(1);
    // The retry reads at a different (newer) commit than the first attempt.
    expect(new Set(reads).size).toBe(2);
    expect(JSON.parse(w.fake.fileText(BRANCH, "claims.json") as string)).toEqual({ n: 101 });
    expect(JSON.parse(w.fake.fileText(BRANCH, "registry.json") as string)).toEqual({ n: 10 });
  });

  it.each([["Update is not a fast forward"], ["Reference cannot be updated"]])(
    "a 422 '%s' is a lost compare-and-swap: both files are re-read and the write succeeds",
    async (text) => {
      const w = world();
      let lost = false;
      w.override("updateRef", async (original, ...a) => {
        if (!lost) {
          lost = true;
          throw Object.assign(new Error(text), { status: 422 });
        }
        return original(...a);
      });

      const out = await commitRegistryFiles(
        w.options,
        slot(w.fake, "claims.json"),
        slot(w.fake, "registry.json"),
        bump
      );

      expect(out).toEqual({ a: { n: 1 }, b: { n: 10 } });
      expect(w.calls.filter((c) => c === "updateRef")).toHaveLength(2);
      expect(w.sleep).toHaveBeenCalledTimes(1);
    }
  );

  it("a lost race that exhausts the attempts is a RegistryContentionError, not a generic failure", async () => {
    const w = world(2);
    w.override("updateRef", async () => {
      throw Object.assign(new Error("Reference cannot be updated"), { status: 422 });
    });

    await expect(
      commitRegistryFiles(
        w.options,
        slot(w.fake, "claims.json"),
        slot(w.fake, "registry.json"),
        bump
      )
    ).rejects.toBeInstanceOf(RegistryContentionError);
  });

  it("the second commit of a process starts from the head it wrote: no head read, one request", async () => {
    const w = world();
    await rivalWritesClaims(w.fake, 0); // a repository that has seen a claim: both files exist
    const getRef = vi.spyOn(w.git, "getRef");
    const getCommit = vi.spyOn(w.git, "getCommit");
    const traffic = watchTraffic(w);
    const run = () =>
      commitRegistryFiles(
        w.options,
        slot(w.fake, "claims.json"),
        slot(w.fake, "registry.json"),
        bump
      );

    await run();
    expect([traffic.headReads.length, traffic.commits.length]).toEqual([1, 1]);
    await run();

    // One request per commit; the head is read once. The tree is never read: GitHub builds it.
    expect([traffic.headReads.length, traffic.commits.length]).toEqual([1, 2]);
    expect(getRef).not.toHaveBeenCalled();
    expect(getCommit).not.toHaveBeenCalled();
    expect(JSON.parse(w.fake.fileText(BRANCH, "claims.json") as string)).toEqual({ n: 2 });
  });

  it("a commit with no remembered head reads the head and both files in ONE request, and commits on that head", async () => {
    const w = world();
    await rivalWritesClaims(w.fake, 7); // claims.json is in the head commit too
    const traffic = watchTraffic(w);
    const reads: string[] = [];
    const seen: Array<[number, number]> = [];

    const out = await commitRegistryFiles(
      w.options,
      slot(w.fake, "claims.json", reads, true),
      slot(w.fake, "registry.json", reads, true),
      (a, b) => {
        seen.push([a.n, b.n]);
        return bump(a, b);
      }
    );

    expect(seen).toEqual([[7, 0]]);
    expect(out.a).toEqual({ n: 8 });
    // One request named the head and returned both files: no ref read, no file read after it.
    expect(traffic.headReads).toHaveLength(1);
    expect(traffic.refReads).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
    // The compare-and-swap is on the very oid those files were read from.
    expect(traffic.commits).toEqual(traffic.headReads);
  });

  it("commits on the head its files were read from: a branch that moved right after the read loses the compare-and-swap instead of being overwritten", async () => {
    const w = world();
    await rivalWritesClaims(w.fake, 7);
    const traffic = watchTraffic(w);
    const watched = w.fake.graphql.getMockImplementation() as (
      query: string,
      variables?: Record<string, unknown>
    ) => Promise<unknown>;
    let rivalCommitted = false;
    w.fake.graphql.mockImplementation((async (
      query: string,
      variables?: Record<string, unknown>
    ) => {
      const answer = await watched(query, variables);
      if (FakeGitHub.isHeadRead(query) && !rivalCommitted) {
        // Another process commits claims.json right after this head read was answered.
        rivalCommitted = true;
        await rivalWritesClaims(w.fake, 100);
      }
      return answer;
    }) as never);
    const seen: Array<[number, number]> = [];

    const out = await commitRegistryFiles(
      w.options,
      slot(w.fake, "claims.json", [], true),
      slot(w.fake, "registry.json", [], true),
      (a, b) => {
        seen.push([a.n, b.n]);
        return bump(a, b);
      }
    );

    // The first attempt worked on the files its head read returned and named THAT head, which the
    // rival had already moved past: it lost. The second attempt read the rival's file and won.
    expect(seen).toEqual([
      [7, 0],
      [100, 0],
    ]);
    expect(traffic.headReads).toHaveLength(2);
    expect(traffic.headReads[1]).not.toBe(traffic.headReads[0]);
    expect(traffic.commits).toEqual(traffic.headReads);
    expect(out.a).toEqual({ n: 101 });
    expect(JSON.parse(w.fake.fileText(BRANCH, "claims.json") as string)).toEqual({ n: 101 });
  });

  it("a file too big for the head read to return whole is read at the head it named, never parsed cut off", async () => {
    const w = world();
    // GitHub returns Blob.text cut at 512,000 bytes (flagged isTruncated) for a larger file.
    const pad = "x".repeat(GRAPHQL_BLOB_TEXT_LIMIT);
    await rivalWritesClaims(w.fake, 5, { pad });
    const traffic = watchTraffic(w);
    const reads: string[] = [];

    const out = await commitRegistryFiles(
      w.options,
      slot(w.fake, "claims.json", reads, true),
      slot(w.fake, "registry.json", reads, true),
      (a, b) => ({ a: { ...a, n: a.n + 1 }, b })
    );

    expect(out.a).toMatchObject({ n: 6, pad });
    // Only the file that did not come back whole is read again, at the commit the head read named.
    expect(reads).toEqual([traffic.headReads[0]]);
    expect(JSON.parse(w.fake.fileText(BRANCH, "claims.json") as string)).toEqual({ n: 6, pad });
  });

  it("a file that is not in the head commit fails the whole head read: the ref is read, then both files at it, and the file reads as absent", async () => {
    const w = world(); // registry.json only: claims.json does not exist yet (the first claim)
    const traffic = watchTraffic(w);
    const reads: string[] = [];
    const seen: Array<[number, number]> = [];

    const out = await commitRegistryFiles(
      w.options,
      slot(w.fake, "claims.json", reads, true),
      slot(w.fake, "registry.json", reads, true),
      (a, b) => {
        seen.push([a.n, b.n]);
        return bump(a, b);
      }
    );

    // GitHub answers NOT_FOUND for the whole request, so no file came back: the ref names the
    // head and every file is read at that commit, which is also the commit that is written on.
    const ref = (await traffic.refReads.mock.results[0]?.value) as {
      data: { object: { sha: string } };
    };
    expect(traffic.headReads).toEqual(["failed: NOT_FOUND"]);
    expect(traffic.refReads).toHaveBeenCalledTimes(1);
    expect(reads).toEqual([ref.data.object.sha, ref.data.object.sha]);
    expect(traffic.commits).toEqual([ref.data.object.sha]);
    expect(seen).toEqual([[0, 0]]);
    expect(out.a).toEqual({ n: 1 });
    expect(JSON.parse(w.fake.fileText(BRANCH, "claims.json") as string)).toEqual({ n: 1 });
  });

  it("a registry branch that does not exist yet is created by the store, then read", async () => {
    const fake = new FakeGitHub(); // no registry branch
    const ensureBranch = vi.fn(async () => {
      fake.seedRegistry([]);
    });
    const options = {
      factory: fake.asFactory(),
      message: "test commit",
      maxWriteAttempts: 3,
      sleep: vi.fn(async (_ms: number) => {}),
      ensureBranch,
    };

    const out = await commitRegistryFiles(
      options,
      slot(fake, "claims.json", [], true),
      slot(fake, "registry.json", [], true),
      bump
    );

    expect(ensureBranch).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ a: { n: 1 }, b: { n: 10 } });
    expect(JSON.parse(fake.fileText(BRANCH, "claims.json") as string)).toEqual({ n: 1 });
  });

  it("a branch the store could not create is an error, not a write", async () => {
    const fake = new FakeGitHub();
    const options = {
      factory: fake.asFactory(),
      message: "test commit",
      maxWriteAttempts: 3,
      sleep: vi.fn(async (_ms: number) => {}),
      ensureBranch: vi.fn(async () => undefined),
    };

    await expect(
      commitRegistryFiles(options, slot(fake, "claims.json"), slot(fake, "registry.json"), bump)
    ).rejects.toThrow(/Not Found/);

    expect(options.ensureBranch).toHaveBeenCalledTimes(1);
    expect(fake.graphql.mock.calls.some(([query]) => FakeGitHub.isCommitOnBranch(query))).toBe(
      false
    );
  });

  it("a stale remembered head costs no attempt: another writer moved the branch, the write still lands with maxWriteAttempts 1", async () => {
    const w = world(1);
    const run = (mutator = bump) =>
      commitRegistryFiles(
        w.options,
        slot(w.fake, "claims.json"),
        slot(w.fake, "registry.json"),
        mutator
      );
    await run();
    // Another process commits claims.json: this process's remembered head is now behind.
    await rivalWritesClaims(w.fake, 100);

    const out = await run();

    expect(out.a).toEqual({ n: 101 });
    expect(JSON.parse(w.fake.fileText(BRANCH, "claims.json") as string)).toEqual({ n: 101 });
  });

  it("the second commit does not read the files it just wrote, and a moved branch is still caught", async () => {
    const w = world(1);
    await rivalWritesClaims(w.fake, 0); // both files are in the head commit
    const traffic = watchTraffic(w);
    const reads: string[] = [];
    const run = () =>
      commitRegistryFiles(
        w.options,
        slot(w.fake, "claims.json", reads, true),
        slot(w.fake, "registry.json", reads, true),
        bump
      );
    await run();
    // The first commit's head read brought both files in whole: no file read at all.
    expect([reads, traffic.headReads.length]).toEqual([[], 1]);

    await run();
    // The second holds the text it wrote: neither a file read nor a head read.
    expect([reads, traffic.headReads.length]).toEqual([[], 1]);
    expect(JSON.parse(w.fake.fileText(BRANCH, "claims.json") as string)).toEqual({ n: 2 });

    // Another process commits claims.json: the held text is now stale. The commit on the old head
    // loses the compare-and-swap, then reads the real head and files, so the rival's write is not
    // overwritten.
    await rivalWritesClaims(w.fake, 100);
    const out = await run();

    expect(out.a).toEqual({ n: 101 });
    expect([reads, traffic.headReads.length]).toEqual([[], 2]);
    expect(JSON.parse(w.fake.fileText(BRANCH, "claims.json") as string)).toEqual({ n: 101 });
  });

  it("a head race worded as a permission error is still retried, not surfaced", async () => {
    const w = world();
    w.fake.headMovedWording = "permission";
    const run = () =>
      commitRegistryFiles(
        w.options,
        slot(w.fake, "claims.json"),
        slot(w.fake, "registry.json"),
        bump
      );
    await run();
    await rivalWritesClaims(w.fake, 100); // the remembered head is now behind

    const out = await run();

    expect(out.a).toEqual({ n: 101 });
  });

  it("a mutator that throws on text held for a remembered head is believed only on the real head", async () => {
    const w = world(1);
    const holds = (path: string) => slot(w.fake, path, [], true);
    const run = (mutator: (a: Doc, b: Doc) => { a: Doc; b: Doc }) =>
      commitRegistryFiles(w.options, holds("claims.json"), holds("registry.json"), mutator);
    await run(bump);
    // Another process registers what this one has never seen.
    await rivalWritesClaims(w.fake, 100);

    // The held claims.json says n = 1; the real one says 100. A refusal that needs the real value
    // must not be answered from the held one.
    const traffic = watchTraffic(w);
    const out = await run((a, b) => {
      if (a.n < 100) throw new Error("not found in the held view");
      return { a: { n: a.n + 1 }, b };
    });

    expect(out.a).toEqual({ n: 101 });
    // The refusal was checked with ONE request that named the real head and returned its files,
    // and the commit that followed is on exactly that head.
    expect(traffic.headReads).toHaveLength(1);
    expect(traffic.commits).toEqual(traffic.headReads);
    expect(traffic.refReads).not.toHaveBeenCalled();
  });

  it("a mutator that throws on the real head still throws, after one head read and with nothing committed", async () => {
    const w = world();
    const holds = (path: string) => slot(w.fake, path, [], true);
    await commitRegistryFiles(w.options, holds("claims.json"), holds("registry.json"), bump);
    const traffic = watchTraffic(w);

    await expect(
      commitRegistryFiles(w.options, holds("claims.json"), holds("registry.json"), () => {
        throw new Error("refused");
      })
    ).rejects.toThrow("refused");

    expect(traffic.headReads).toHaveLength(1);
    expect(traffic.commits).toEqual([]);
  });

  it("a refusal decided on a stale remembered head is confirmed against the real head before it is reported", async () => {
    const w = world();
    const claims = slot(w.fake, "claims.json");
    await commitRegistryFiles(w.options, claims, slot(w.fake, "registry.json"), bump);
    const staleCommit = (await w.git.getRef({ owner: "o", repo: "r", ref: `heads/${BRANCH}` })).data
      .object.sha;
    await rivalWritesClaims(w.fake, 100);
    // A read at the remembered (old) commit sees the old file; at any other commit, the live one.
    const atCommit: RegistryFileSlot<Doc> = {
      ...claims,
      readAt: async (commitSha) =>
        commitSha === staleCommit
          ? { value: { n: 1 }, sha: "claims.json" }
          : claims.readAt(commitSha),
    };
    const seen: number[] = [];

    // "Only act when the claim count is above 50": false on the stale view, true on the real one.
    await commitRegistryFiles(w.options, atCommit, slot(w.fake, "registry.json"), (a, b) => {
      seen.push(a.n);
      return a.n > 50 ? { a: { n: a.n + 1 }, b } : { a, b };
    });

    expect(seen).toEqual([1, 100]);
    expect(JSON.parse(w.fake.fileText(BRANCH, "claims.json") as string)).toEqual({ n: 101 });
  });

  it("is bounded: when every attempt loses it throws after maxWriteAttempts and changes nothing", async () => {
    const w = world(3);
    const before = w.fake.commitCount(BRANCH);
    w.override("updateRef", async () => {
      throw Object.assign(new Error("Update is not a fast forward"), { status: 422 });
    });

    await expect(
      commitRegistryFiles(
        w.options,
        slot(w.fake, "claims.json"),
        slot(w.fake, "registry.json"),
        bump
      )
    ).rejects.toThrow(/3 writes in a row lost the compare-and-swap/);

    expect(w.calls.filter((c) => c === "updateRef")).toHaveLength(3);
    expect(w.sleep).toHaveBeenCalledTimes(2);
    expect(w.fake.commitCount(BRANCH)).toBe(before);
  });

  it("does not retry a branch-protection rejection", async () => {
    const w = world();
    w.fake.rejectRefUpdates({ status: 409, message: "Repository rule violations found" });

    await expect(
      commitRegistryFiles(
        w.options,
        slot(w.fake, "claims.json"),
        slot(w.fake, "registry.json"),
        bump
      )
    ).rejects.toThrow(/rule violations/);

    expect(w.calls.filter((c) => c === "updateRef")).toHaveLength(1);
  });

  it.each([["createTree"], ["createCommit"], ["updateRef"]] as const)(
    "a failure in %s leaves neither file changed",
    async (step) => {
      const w = world();
      const before = w.fake.commitCount(BRANCH);
      w.override(step, async () => {
        throw Object.assign(new Error("boom"), { status: 500 });
      });

      await expect(
        commitRegistryFiles(
          w.options,
          slot(w.fake, "claims.json"),
          slot(w.fake, "registry.json"),
          bump
        )
      ).rejects.toThrow("boom");

      expect(w.fake.commitCount(BRANCH)).toBe(before);
      expect(w.fake.fileText(BRANCH, "claims.json")).toBeUndefined();
      expect(w.fake.fileText(BRANCH, "registry.json")).toBe("[]");
    }
  );

  it("records both files with the read-your-writes guard only after the ref moved", async () => {
    const w = world();
    const guard = registryReadGuard(w.factory);

    // A refusal: unlike a 5xx, which is replayed, it fails the call on the first attempt.
    w.override(
      "updateRef",
      async () => {
        throw Object.assign(new Error("boom"), { status: 403 });
      },
      true
    );
    await expect(
      commitRegistryFiles(
        w.options,
        slot(w.fake, "claims.json"),
        slot(w.fake, "registry.json"),
        bump
      )
    ).rejects.toThrow("boom");
    expect(guard.resolve("claims.json", undefined)).toBeUndefined();

    await commitRegistryFiles(
      w.options,
      slot(w.fake, "claims.json"),
      slot(w.fake, "registry.json"),
      bump
    );
    // A lagging read of the pre-write state (claims.json did not exist) is answered with the written text.
    expect(guard.resolve("claims.json", undefined)?.text).toBe(JSON.stringify({ n: 1 }));
    // registry.json's previous blob is stale too.
    expect(guard.resolve("registry.json", "some-old-sha")).toBeUndefined();
  });
});

function agent(id: string, over: Partial<Agent> = {}): Agent {
  return {
    id,
    name: `agent-${id}`,
    role: "engineer",
    runtime: "claude-code",
    capabilities: ["typescript"],
    status: "idle",
    registeredAt: "2026-01-01T00:00:00Z",
    lastHeartbeat: new Date().toISOString(),
    ...over,
  };
}

function serviceWorld(agents: Agent[]) {
  const github = new FakeGitHub();
  github.seedRegistry(agents);
  const board = new BoardFake();
  board.addIssue({ number: 1, items: [{ id: "item-1", projectId: PROJECT }] });
  const factory = board.factory(github);
  const store = new AgentStore(factory, { sleep: async () => {} });
  const service = new TaskCheckoutService(factory, store, undefined, undefined, undefined, {
    ensure: vi.fn(async () => undefined),
  } as unknown as AgentFieldProvisioner);
  const claims = (): Record<string, { agentId: string }> => {
    const text = github.fileText(BRANCH, "claims.json");
    return text ? JSON.parse(text).claims : {};
  };
  return { github, board, store, service, claims };
}

describe("registry crash windows and races (service level)", () => {
  beforeEach(() => {
    clearItemHeartbeatTargets();
  });

  it("two agents checking out the same task in parallel: exactly one holder, one pointer", async () => {
    const w = serviceWorld([agent("a"), agent("b")]);

    const results = await Promise.all([
      w.service.checkoutTask("a", { projectId: PROJECT }),
      w.service.checkoutTask("b", { projectId: PROJECT }),
    ]);

    expect(results.filter((r) => r.success)).toHaveLength(1);
    const holders = Object.values(w.claims()).map((c) => c.agentId);
    expect(holders).toHaveLength(1);
    const withTask = w.github.registryAgents().filter((a) => a.currentTaskId === "1");
    expect(withTask.map((a) => a.id)).toEqual(holders);
  });

  it("a crash after the registry commit but before any board write is recovered by the reaper", async () => {
    // The process dies right after updateRef: claim and pointer are committed, the board never heard of it.
    const w = serviceWorld([agent("a")]);
    await w.store.acquireIssueClaimWithAgent(
      { issueNumber: 1, agentId: "a", claimedAt: new Date().toISOString(), kind: "work" },
      (fresh) => ({
        ...fresh,
        currentTaskId: "1",
        status: "working",
        lastHeartbeat: new Date(Date.now() - 24 * 60 * 60_000).toISOString(),
      })
    );
    expect(w.board.field("item-1", "Agent")).toBeUndefined();
    expect(Object.keys(w.claims())).toEqual(["1"]);

    const result = await w.service.reclaimStaleTasks();

    expect(result.reclaimed).toBe(1);
    expect(w.claims()).toEqual({});
    expect(w.github.registryAgents()[0]?.currentTaskId).toBeUndefined();
    // The task is takeable again.
    expect((await w.service.checkoutTask("a", { projectId: PROJECT })).success).toBe(true);
  });
});
