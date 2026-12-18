import { describe, expect, it, vi } from "vitest";
import { AGENT_REGISTRY_BRANCH } from "../../../../domain/agent-orchestration-types";
import { applyAck, applySnooze, type emptyInsightState } from "../../../../domain/insights/state";
import {
  InsightStateStore,
  insightStateFile,
} from "../../../../infrastructure/insights/InsightStateStore";
import { FakeGitHub } from "../../../helpers/FakeGitHub";

const NOW = new Date("2026-03-10T12:00:00.000Z");
const sleep = async () => {};
const PROJECT = "PVT_1";

function store(fake: FakeGitHub, options: ConstructorParameters<typeof InsightStateStore>[1] = {}) {
  return new InsightStateStore(fake.asFactory(), { sleep, now: () => NOW, ...options });
}

const ackOf = (id: string, by: string) => (doc: ReturnType<typeof emptyInsightState>) =>
  applyAck(doc, { insightId: id, by, scoreAtAck: 40 }, NOW);

describe("InsightStateStore", () => {
  it("reads an empty state without writing anything when nothing was ever persisted", async () => {
    const fake = new FakeGitHub();
    fake.seedRegistry([]);
    const doc = await store(fake).read(PROJECT);
    expect(doc.acks).toEqual({});
    expect(fake.contentWrites).toEqual([]);
  });

  it("writes per-project path", async () => {
    const fake = new FakeGitHub();
    fake.seedRegistry([]);
    const s = store(fake);
    await s.update("PVT_a", ackOf("x:issue:#1", "alice"));
    expect(insightStateFile("PVT_a")).toBe("insights/PVT_a/state.json");
    expect(fake.fileText(AGENT_REGISTRY_BRANCH, insightStateFile("PVT_a"))).toContain("alice");
    expect(fake.fileText(AGENT_REGISTRY_BRANCH, insightStateFile("PVT_b"))).toBeUndefined();
    expect((await s.read("PVT_b")).acks).toEqual({});
    expect((await s.read("PVT_a")).acks["x:issue:#1"]?.by).toBe("alice");
  });

  it("carries a pre-upgrade shared state file into the first per-project write", async () => {
    const fake = new FakeGitHub();
    const legacy = applyAck(
      (await import("../../../../domain/insights/state")).emptyInsightState(NOW),
      { insightId: "old:issue:#1", by: "carol", scoreAtAck: 40 },
      NOW
    );
    fake.seedRegistry([], { "insights/state.json": JSON.stringify(legacy) });
    const s = store(fake);
    expect((await s.read(PROJECT)).acks["old:issue:#1"]?.by).toBe("carol");
    await s.update(PROJECT, ackOf("new:issue:#2", "alice"));
    const written = fake.fileText(AGENT_REGISTRY_BRANCH, insightStateFile(PROJECT));
    expect(written).toContain("carol");
    expect(written).toContain("alice");
  });

  it("persists an ack next to registry.json and reads it back", async () => {
    const fake = new FakeGitHub();
    fake.seedRegistry([]);
    const s = store(fake);
    await s.update(PROJECT, ackOf("agent_stale:agent:a1", "alice"));
    expect(fake.fileText(AGENT_REGISTRY_BRANCH, insightStateFile(PROJECT))).toContain("alice");
    expect(fake.fileText(AGENT_REGISTRY_BRANCH, "registry.json")).toBe("[]");
    expect((await store(fake).read(PROJECT)).acks["agent_stale:agent:a1"]?.by).toBe("alice");
  });

  it("writes nothing when the mutation changes nothing", async () => {
    const fake = new FakeGitHub();
    fake.seedRegistry([]);
    await store(fake).update(PROJECT, (doc) => doc);
    expect(fake.contentWrites).toEqual([]);
  });

  it.each([
    ["the state file already exists (stale sha -> 409)", true],
    ["the state file is created by both writers (no sha -> 422)", false],
  ])("keeps both writers' acks when they race and %s", async (_name, seeded) => {
    const fake = new FakeGitHub();
    fake.seedRegistry([]);
    const a = store(fake);
    const b = store(fake);
    if (seeded) await a.update(PROJECT, ackOf("seed:project:x", "seed"));

    fake.pauseWrites();
    const first = a.update(PROJECT, ackOf("pr_ci_red:pr:#1", "alice"));
    const second = b.update(PROJECT, ackOf("pr_stale:pr:#2", "bob"));
    await fake.waitForPendingWrites(2);
    fake.releaseOneWrite(0); // alice commits
    fake.releaseOneWrite(0); // bob presents a stale sha / no sha and loses
    await fake.waitForPendingWrites(1);
    fake.releaseWrites();
    await Promise.all([first, second]);

    // alice, bob's losing attempt, bob's retry on the fresh state.
    expect(fake.contentWrites.length).toBeGreaterThanOrEqual(seeded ? 4 : 3);
    const final = await store(fake).read(PROJECT);
    expect(Object.keys(final.acks)).toEqual(
      expect.arrayContaining(["pr_ci_red:pr:#1", "pr_stale:pr:#2"])
    );
    expect(final.acks["pr_ci_red:pr:#1"]?.by).toBe("alice");
    expect(final.acks["pr_stale:pr:#2"]?.by).toBe("bob");
  });

  it("a snooze and an ack by different writers both survive", async () => {
    const fake = new FakeGitHub();
    fake.seedRegistry([]);
    const a = store(fake);
    const b = store(fake);
    await a.update(PROJECT, ackOf("seed:project:x", "seed"));
    fake.pauseWrites();
    const p1 = a.update(PROJECT, ackOf("a:issue:#1", "alice"));
    const p2 = b.update(PROJECT, (doc) =>
      applySnooze(
        doc,
        {
          insightId: "b:issue:#2",
          by: "bob",
          until: "2026-03-11T12:00:00.000Z",
          scoreAtSnooze: 30,
        },
        NOW
      )
    );
    await fake.waitForPendingWrites(2);
    fake.releaseOneWrite(0);
    fake.releaseOneWrite(0);
    await fake.waitForPendingWrites(1);
    fake.releaseWrites();
    await Promise.all([p1, p2]);
    const final = await store(fake).read(PROJECT);
    expect(final.acks["a:issue:#1"]).toBeDefined();
    expect(final.snoozes["b:issue:#2"]).toBeDefined();
  });

  it("gives up with a retryable error when it keeps losing the swap, leaving state intact", async () => {
    const fake = new FakeGitHub();
    fake.seedRegistry([]);
    await store(fake).update(PROJECT, ackOf("seed:project:x", "seed"));
    fake.rejectContentWrites({ status: 409, message: "is at abc but expected def" });
    await expect(
      store(fake, { maxWriteAttempts: 3 }).update(PROJECT, ackOf("x:issue:#1", "alice"))
    ).rejects.toThrow(/3 writes in a row/);
    fake.rejectContentWrites(undefined);
    const state = await store(fake).read(PROJECT);
    expect(state.acks["seed:project:x"]).toBeDefined();
    expect(state.acks["x:issue:#1"]).toBeUndefined();
  });

  it("explains a missing contents:write permission", async () => {
    const fake = new FakeGitHub();
    fake.seedRegistry([]);
    fake.rejectContentWrites({ status: 403, message: "Resource not accessible by integration" });
    await expect(store(fake).update(PROJECT, ackOf("x:issue:#1", "a"))).rejects.toThrow(
      /contents: write/
    );
  });

  it("fails closed on a corrupt state file instead of overwriting it", async () => {
    const fake = new FakeGitHub();
    fake.seedRegistry([]);
    await store(fake).update(PROJECT, ackOf("seed:project:x", "seed"));
    const { rest } = fake.asFactory().getOctokit();
    const params = { owner: "test-owner", repo: "test-repo", path: insightStateFile(PROJECT) };
    const current = await rest.repos.getContent({ ...params, ref: AGENT_REGISTRY_BRANCH });
    await rest.repos.createOrUpdateFileContents({
      ...params,
      branch: AGENT_REGISTRY_BRANCH,
      message: "corrupt",
      content: Buffer.from("{not json", "utf8").toString("base64"),
      sha: (current.data as { sha: string }).sha,
    });
    const writesBefore = fake.contentWrites.length;
    await expect(store(fake).update(PROJECT, ackOf("x:issue:#1", "a"))).rejects.toThrow(
      /malformed JSON/
    );
    expect(fake.contentWrites.length).toBe(writesBefore);
    expect(fake.fileText(AGENT_REGISTRY_BRANCH, insightStateFile(PROJECT))).toBe("{not json");
  });

  describe("when the agent-registry branch does not exist", () => {
    it("refuses to create the branch itself (it would break the agent registry)", async () => {
      const fake = new FakeGitHub();
      await expect(store(fake).update(PROJECT, ackOf("x:issue:#1", "a"))).rejects.toThrow(
        /agent-registry branch does not exist/
      );
      expect(fake.hasBranch(AGENT_REGISTRY_BRANCH)).toBe(false);
    });

    it("asks the agent registry to bootstrap, then writes", async () => {
      const fake = new FakeGitHub();
      const ensureBranch = vi.fn(async () => {
        fake.seedRegistry([]);
      });
      await store(fake, { ensureBranch }).update(PROJECT, ackOf("x:issue:#1", "alice"));
      expect(ensureBranch).toHaveBeenCalledTimes(1);
      expect(fake.fileText(AGENT_REGISTRY_BRANCH, "registry.json")).toBe("[]");
      expect((await store(fake).read(PROJECT)).acks["x:issue:#1"]?.by).toBe("alice");
    });
  });
});

describe("InsightStateStore: a write GitHub answered with a 5xx", () => {
  const SERVER_ERROR = { status: 500, message: "Internal Server Error" };
  const seeded = () => {
    const fake = new FakeGitHub();
    fake.seedRegistry([]);
    return fake;
  };
  const outcomes = (fake: FakeGitHub) => fake.contentWrites.map((write) => write.outcome);

  it("that landed is a success, and the state holds the ack once", async () => {
    const fake = seeded();
    fake.failContentWrites(SERVER_ERROR, { times: 1, landed: true });

    const doc = await store(fake).update(PROJECT, ackOf("agent_stale:agent:a1", "alice"));

    expect(doc.acks["agent_stale:agent:a1"]?.by).toBe("alice");
    expect(outcomes(fake)).toEqual(["committed"]);
    expect(Object.keys((await store(fake).read(PROJECT)).acks)).toEqual(["agent_stale:agent:a1"]);
  });

  it("that did not land is replayed and lands", async () => {
    const fake = seeded();
    fake.failContentWrites(SERVER_ERROR, { times: 1, landed: false });

    await store(fake).update(PROJECT, ackOf("agent_stale:agent:a1", "alice"));

    expect(outcomes(fake)).toEqual(["rejected", "committed"]);
    expect((await store(fake).read(PROJECT)).acks["agent_stale:agent:a1"]?.by).toBe("alice");
  });

  it("that keeps failing surfaces GitHub's error after the replays", async () => {
    const fake = seeded();
    fake.rejectContentWrites(SERVER_ERROR);

    await expect(
      store(fake).update(PROJECT, ackOf("agent_stale:agent:a1", "alice"))
    ).rejects.toMatchObject({
      status: 500,
    });

    expect(outcomes(fake)).toEqual(["rejected", "rejected", "rejected", "rejected"]);
  });

  it("that landed, with another writer on top, hands the mutator the state with its own write in it", async () => {
    const fake = seeded();
    fake.failContentWrites(SERVER_ERROR, {
      times: 1,
      landed: true,
      afterLanding: () => {
        // Another writer acks a different insight on top of this call's own commit.
        const document = JSON.parse(
          fake.fileText(AGENT_REGISTRY_BRANCH, insightStateFile(PROJECT)) ?? ""
        );
        const theirs = applyAck(
          document,
          { insightId: "pr_stale:pr:#2", by: "carol", scoreAtAck: 40 },
          NOW
        );
        fake.rivalWrite(insightStateFile(PROJECT), JSON.stringify(theirs, null, 2));
      },
    });
    const flags: boolean[] = [];

    const doc = await store(fake).update(PROJECT, (fresh, maybeLanded) => {
      flags.push(maybeLanded);
      return ackOf("agent_stale:agent:a1", "alice")(fresh);
    });

    // The replay was given the state with its own ack next to the rival's; neither is lost or doubled.
    expect(flags).toEqual([false, true]);
    expect(Object.keys(doc.acks).sort()).toEqual(["agent_stale:agent:a1", "pr_stale:pr:#2"]);
    expect(Object.keys((await store(fake).read(PROJECT)).acks).sort()).toEqual([
      "agent_stale:agent:a1",
      "pr_stale:pr:#2",
    ]);
  });
});
