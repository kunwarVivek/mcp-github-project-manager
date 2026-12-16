import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { Agent } from "../../../../domain/agent-orchestration-types";
import { AgentStore } from "../../../../infrastructure/agent/AgentStore";
import { clearItemHeartbeatTargets } from "../../../../infrastructure/agent/ItemHeartbeatStore";
import {
  commitRegistryFiles,
  type RegistryFileSlot,
} from "../../../../infrastructure/agent/RegistryAtomicCommit";
import { registryReadGuard } from "../../../../infrastructure/agent/RegistryReadGuard";
import type { AgentContextService } from "../../../../services/agent/AgentContextService";
import type { AgentFieldProvisioner } from "../../../../services/agent/AgentFieldProvisioner";
import { TaskCheckoutService } from "../../../../services/agent/TaskCheckoutService";
import { BoardFake } from "../../../helpers/BoardFake";
import { FakeGitHub } from "../../../helpers/FakeGitHub";

const BRANCH = "agent-registry";
const PROJECT = "P1";

interface Doc {
  n: number;
}

/** A slot over a JSON `{n}` file; reads the branch tip and records the commit each read was asked for. */
function slot(fake: FakeGitHub, path: string, reads: string[] = []): RegistryFileSlot<Doc> {
  return {
    path,
    async readAt(commitSha) {
      reads.push(commitSha);
      const text = fake.fileText(BRANCH, path);
      const parsed = text ? (JSON.parse(text) as Doc | unknown[]) : undefined;
      const value = parsed && !Array.isArray(parsed) ? parsed : { n: 0 };
      return { value, sha: text ? path : undefined };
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

describe("commitRegistryFiles", () => {
  it("writes blobs, then tree, then commit, then a non-force updateRef: one commit for both files", async () => {
    const w = world();
    const before = w.fake.commitCount(BRANCH);

    const out = await commitRegistryFiles(
      w.options,
      slot(w.fake, "claims.json"),
      slot(w.fake, "registry.json"),
      bump
    );

    expect(out).toEqual({ a: { n: 1 }, b: { n: 10 } });
    expect(w.calls).toEqual([
      "createBlob",
      "createBlob",
      "createTree",
      "createCommit",
      "updateRef",
    ]);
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
    expect(w.calls.filter((c) => c === "createBlob")).toHaveLength(1);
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

    w.override(
      "updateRef",
      async () => {
        throw Object.assign(new Error("boom"), { status: 500 });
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
  const service = new TaskCheckoutService(
    factory,
    store,
    { getTaskContext: vi.fn(async () => undefined) } as unknown as AgentContextService,
    undefined,
    undefined,
    undefined,
    { ensure: vi.fn(async () => undefined) } as unknown as AgentFieldProvisioner
  );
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
