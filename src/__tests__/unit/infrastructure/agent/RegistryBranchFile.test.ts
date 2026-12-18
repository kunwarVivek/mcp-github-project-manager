import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { RegistryBranchFile } from "../../../../infrastructure/agent/RegistryBranchFile";
import { MAX_AMBIGUOUS_REPLAYS } from "../../../../infrastructure/agent/WriteReplay";
import { FakeGitHub } from "../../../helpers/FakeGitHub";

const BRANCH = "agent-registry";
const FILE = "counters.json";
const SERVER_ERROR = { status: 500, message: "Internal Server Error" };

type Doc = Record<string, number>;

/** A branch file holding `{ key: number }`, created by its first write. */
function world(maxWriteAttempts?: number) {
  const fake = new FakeGitHub();
  fake.seedRegistry([]);
  const delays: number[] = [];
  const file = new RegistryBranchFile<Doc>(fake.asFactory(), {
    path: FILE,
    empty: () => ({}),
    parse: (value) => z.record(z.string(), z.number()).parse(value),
    message: "Update counters",
    ensureBranch: async () => undefined,
    sleep: async (ms) => {
      delays.push(ms);
    },
    ...(maxWriteAttempts === undefined ? {} : { maxWriteAttempts }),
  });
  return { fake, file, delays };
}

const set = (key: string, value: number) => (doc: Doc) => ({ ...doc, [key]: value });
const outcomes = (fake: FakeGitHub) => fake.contentWrites.map((write) => write.outcome);

describe("RegistryBranchFile: a write answered with a 5xx", () => {
  it("that landed, creating the file, is a success: the file holds the value once", async () => {
    const w = world();
    w.fake.failContentWrites(SERVER_ERROR, { times: 1, landed: true });

    await expect(w.file.update(set("a", 1))).resolves.toEqual({ a: 1 });

    expect(outcomes(w.fake)).toEqual(["committed"]);
    expect(await w.file.read()).toEqual({ a: 1 });
    expect(w.delays).toEqual([]);
  });

  it("that landed is not applied a second time by a mutator that is not idempotent", async () => {
    const w = world();
    await w.file.update(set("n", 5));
    w.fake.failContentWrites(SERVER_ERROR, { times: 1, landed: true });

    // The files read exactly as the failed write left them: the mutator is not run again.
    await expect(w.file.update((doc) => ({ ...doc, n: (doc.n ?? 0) + 1 }))).resolves.toEqual({
      n: 6,
    });

    expect(await w.file.read()).toEqual({ n: 6 });
  });

  it("that did not land is replayed after a short wait and lands", async () => {
    const w = world();
    w.fake.failContentWrites(SERVER_ERROR, { times: 1, landed: false });

    await expect(w.file.update(set("a", 1))).resolves.toEqual({ a: 1 });

    expect(outcomes(w.fake)).toEqual(["rejected", "committed"]);
    expect(w.delays).toHaveLength(1);
    expect(w.delays[0]).toBeGreaterThanOrEqual(125);
    expect(w.delays[0]).toBeLessThanOrEqual(250);
  });

  it("that keeps failing surfaces GitHub's error after the replays", async () => {
    const w = world();
    w.fake.rejectContentWrites(SERVER_ERROR);

    await expect(w.file.update(set("a", 1))).rejects.toMatchObject({ status: 500 });

    expect(outcomes(w.fake)).toEqual(Array(1 + MAX_AMBIGUOUS_REPLAYS).fill("rejected"));
    expect(w.delays).toHaveLength(MAX_AMBIGUOUS_REPLAYS);
  });

  it("replays within the attempt budget the file has", async () => {
    const w = world(2);
    w.fake.rejectContentWrites(SERVER_ERROR);

    await expect(w.file.update(set("a", 1))).rejects.toMatchObject({ status: 500 });

    expect(outcomes(w.fake)).toEqual(["rejected", "rejected"]);
  });

  it("is not replayed when GitHub says the write was refused", async () => {
    const w = world();
    w.fake.rejectContentWrites({ status: 403, message: "Resource not accessible by integration" });

    await expect(w.file.update(set("a", 1))).rejects.toThrow(
      "Resource not accessible by integration"
    );

    expect(outcomes(w.fake)).toEqual(["rejected"]);
  });

  it("that landed, with another writer on top, hands an idempotent mutator the state holding its write", async () => {
    const w = world();
    w.fake.failContentWrites(SERVER_ERROR, {
      times: 1,
      landed: true,
      afterLanding: () => w.fake.rivalWrite(FILE, JSON.stringify({ a: 1, b: 2 }, null, 2)),
    });

    await expect(w.file.update(set("a", 1))).resolves.toEqual({ a: 1, b: 2 });

    expect(outcomes(w.fake)).toEqual(["committed"]);
  });

  it("that landed, behind a read that lags, is found once the read catches up and not written twice", async () => {
    const w = world();
    w.fake.failContentWrites(SERVER_ERROR, { times: 1, landed: true });
    w.fake.serveStaleReadsAfterWrite(1);

    await expect(w.file.update((doc) => ({ ...doc, n: (doc.n ?? 0) + 1 }))).resolves.toEqual({
      n: 1,
    });

    // The replay saw no file yet, tried to create it and was refused (422: it exists): a lost race.
    expect(outcomes(w.fake)).toEqual(["committed", "rejected"]);
    expect(await w.file.read()).toEqual({ n: 1 });
  });

  it("that landed leaves the value readable right after, whatever a lagging read says", async () => {
    const w = world();
    await w.file.update(set("a", 1));
    const before = await w.fake.rest.repos.getContent({
      owner: "test-owner",
      repo: "test-repo",
      path: FILE,
      ref: BRANCH,
    });
    w.fake.failContentWrites(SERVER_ERROR, { times: 1, landed: true });
    await w.file.update(set("b", 2));

    // GitHub serves the file as it was before the write, the way a lagging replica does.
    w.fake.rest.repos.getContent = vi.fn(async () => before) as never;

    expect(await w.file.read()).toEqual({ a: 1, b: 2 });
  });
});
