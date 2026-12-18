import { beforeEach, describe, expect, it } from "vitest";
import {
  type CheckoutOptions,
  ClaimPool,
  clearPoolPageGuesses,
} from "../../../services/agent/ClaimPool";
import type { AIServiceFactory } from "../../../services/ai/AIServiceFactory";
import { BoardFake, type BoardIssueSeed } from "../../helpers/BoardFake";
import { FakeGitHub } from "../../helpers/FakeGitHub";

/**
 * How a claim's pool read uses GitHub's project filter. A request with `labels` first reads only
 * the items the filter selects; every item it returns is still judged on its live data, and the
 * whole board is read whenever the filtered read cannot stand for it: GitHub's search index lags
 * the board by a second or two, so a task that just appeared must not be reported as missing.
 */

const PROJECT = "P1";
const FILTER = 'label:"probe"';

type Seed = Omit<BoardIssueSeed, "items">;

function boardOf(...issues: Seed[]) {
  const fake = new BoardFake();
  for (const seed of issues) {
    fake.addIssue({ ...seed, items: [{ id: `item-${seed.number}`, projectId: PROJECT }] });
  }
  const pool = new ClaimPool(fake.factory(new FakeGitHub()), {} as unknown as AIServiceFactory);
  const options = (over: Partial<CheckoutOptions>): CheckoutOptions => ({
    projectId: PROJECT,
    labels: ["probe"],
    ...over,
  });
  return {
    fake,
    pool,
    /** The pool as a claim reads it. */
    read: (over: Partial<CheckoutOptions> = {}) =>
      pool.fetchPool("test-owner", "test-repo", options(over)),
    readClaimPool: (over: Partial<CheckoutOptions> = {}) =>
      pool.readClaimPool("test-owner", "test-repo", options(over)),
  };
}

const numbers = (issues: Array<{ number: number }>) => issues.map((issue) => issue.number);

describe("ClaimPool read through the label filter", () => {
  beforeEach(() => {
    clearPoolPageGuesses();
  });

  it("asks GitHub for the labelled items only", async () => {
    const b = boardOf(
      { number: 1 },
      { number: 2, labels: ["probe"] },
      { number: 3, labels: ["other"] }
    );

    const read = await b.read();

    expect(b.fake.poolFilters).toEqual([FILTER]);
    expect(read.narrowed).toBe(true);
    expect(numbers(read.issues)).toEqual([2]);
  });

  it("selects the issues with ANY of several labels, not only those with all of them", async () => {
    const b = boardOf(
      { number: 1, labels: ["frontend"] },
      { number: 2, labels: ["backend"] },
      { number: 3, labels: ["docs"] },
      { number: 4, labels: ["frontend", "backend"] }
    );

    const read = await b.read({ labels: ["frontend", "backend"] });

    expect(b.fake.poolFilters).toEqual(['label:"frontend","backend"']);
    expect(numbers(read.issues)).toEqual([1, 2, 4]);
  });

  it("keeps the spaces and colons of a label name inside its quotes", async () => {
    const b = boardOf(
      { number: 1, labels: ["priority:high"] },
      { number: 2, labels: ["help wanted"] }
    );

    const read = await b.read({ labels: ["priority:high", "help wanted"] });

    expect(b.fake.poolFilters).toEqual(['label:"priority:high","help wanted"']);
    expect(numbers(read.issues)).toEqual([1, 2]);
  });

  describe("reads the whole board, with no filter, when", () => {
    const board = () => boardOf({ number: 1 }, { number: 2, labels: ["probe"] });

    it.each<[string, Partial<CheckoutOptions>]>([
      ["the request has no labels", { labels: undefined }],
      ["the request names an issue: a direct assignment ignores labels", { issueNumber: 2 }],
      ["the request is for the review queue, which ignores labels", { reviewQueue: true }],
      [
        "a label has a quote in it, which the filter has no verified way to take",
        { labels: ['say "hi"'] },
      ],
      [
        "one of several labels cannot be taken: leaving it out would select fewer items",
        { labels: ["probe", "a,b"] },
      ],
    ])("%s", async (_, over) => {
      const b = board();

      const read = await b.read(over);

      expect(b.fake.poolFilters).toEqual([undefined]);
      expect(read.narrowed).toBe(false);
      expect(numbers(read.issues)).toEqual([1, 2]);
    });
  });

  describe("reads the whole board after the filtered read when it cannot stand for it", () => {
    it("holds no task at all", async () => {
      const b = boardOf({ number: 1 }, { number: 2 });

      const read = await b.read();

      expect(b.fake.poolFilters).toEqual([FILTER, undefined]);
      expect(read.narrowed).toBe(false);
      expect(numbers(read.issues)).toEqual([1, 2]);
    });

    it("holds only tasks someone else holds", async () => {
      const b = boardOf({ number: 1, labels: ["probe"] }, { number: 2, labels: ["probe"] });
      b.fake.setField("item-1", "agent_claimed_by", "other");
      b.fake.setField("item-2", "agent_status", "in_progress");

      const read = await b.read();

      expect(b.fake.poolFilters).toEqual([FILTER, undefined]);
      expect(read.narrowed).toBe(false);
    });

    it("misses a task the search index has not caught up with: labelled a moment ago", async () => {
      const b = boardOf({ number: 1 }, { number: 2 });
      b.fake.freezeSearchIndex();
      b.fake.setLabels(2, ["probe"]);

      const read = await b.read();

      expect(b.fake.poolFilters).toEqual([FILTER, undefined]);
      expect(numbers(read.issues)).toEqual([1, 2]);
      expect(read.issues.find((issue) => issue.number === 2)?.labels.nodes).toEqual([
        { name: "probe" },
      ]);
    });

    it("selects only a stale positive: the label was removed a moment ago", async () => {
      const b = boardOf({ number: 1, labels: ["probe"] }, { number: 2 });
      b.fake.freezeSearchIndex();
      b.fake.setLabels(1, []);
      b.fake.setLabels(2, ["probe"]);

      const read = await b.read();

      // The index still selects #1, whose live labels no longer match: it cannot answer.
      expect(b.fake.poolFilters).toEqual([FILTER, undefined]);
      expect(read.narrowed).toBe(false);
      expect(numbers(read.issues)).toEqual([1, 2]);
    });

    it("selects only an issue that was closed a moment ago", async () => {
      const b = boardOf({ number: 1, labels: ["probe"] }, { number: 2, labels: ["probe"] });
      b.fake.freezeSearchIndex();
      b.fake.closeIssue(1);
      b.fake.closeIssue(2);

      const read = await b.read();

      expect(b.fake.poolFilters).toEqual([FILTER, undefined]);
      expect(read.issues).toEqual([]);
    });
  });

  describe("judges every task of a filtered read on the live data it carries", () => {
    it("answers with the filtered read while a task of it is free, whatever else the index lags on", async () => {
      const b = boardOf({ number: 1, labels: ["probe"] }, { number: 2, labels: ["probe"] });
      b.fake.freezeSearchIndex();
      b.fake.closeIssue(1);

      const read = await b.read();

      expect(b.fake.poolFilters).toEqual([FILTER]);
      expect(read.narrowed).toBe(true);
      // The closed issue is no pool item: only #2 is offered.
      expect(numbers(read.issues)).toEqual([2]);
    });

    it("reads the whole board when a task names a blocker the filtered read does not hold", async () => {
      // #1 is open on the board but has no `probe` label: only a whole read says it blocks #2.
      const b = boardOf({ number: 1 }, { number: 2, labels: ["probe"], body: "Depends on #1" });

      const read = await b.read();

      expect(b.fake.poolFilters).toEqual([FILTER, undefined]);
      expect(read.narrowed).toBe(false);
      expect(numbers(read.issues)).toEqual([1, 2]);
    });

    it("stays on the filtered read when the blocker a task names is part of it", async () => {
      const b = boardOf(
        { number: 1, labels: ["probe"] },
        { number: 2, labels: ["probe"], body: "Blocked by #1" }
      );

      const read = await b.read();

      expect(b.fake.poolFilters).toEqual([FILTER]);
      expect(read.narrowed).toBe(true);
      expect(numbers(read.issues)).toEqual([1, 2]);
    });

    it("does not mind a blocker named by a task nobody could claim anyway", async () => {
      const b = boardOf(
        { number: 1, labels: ["probe"] },
        { number: 2, labels: ["probe"], body: "Depends on #9" }
      );
      b.fake.setField("item-2", "agent_claimed_by", "other");

      const read = await b.read();

      expect(b.fake.poolFilters).toEqual([FILTER]);
      expect(read.narrowed).toBe(true);
    });
  });

  describe("readClaimPool", () => {
    it("hands over a way to read the whole board when the read was filtered", async () => {
      const b = boardOf({ number: 1, labels: ["probe"] }, { number: 2 });

      const pool = await b.readClaimPool();
      const whole = await pool.widen?.();

      expect(numbers(pool.issues)).toEqual([1]);
      expect(pool.widen).toBeDefined();
      expect(numbers(whole ?? [])).toEqual([1, 2]);
      expect(b.fake.poolFilters).toEqual([FILTER, undefined]);
    });

    it("has nothing to widen when it already read the whole board", async () => {
      const b = boardOf({ number: 1, labels: ["probe"] }, { number: 2 });

      const direct = await b.readClaimPool({ issueNumber: 1 });
      const unfilterable = await b.readClaimPool({ labels: ['say "hi"'] });
      const empty = await boardOf({ number: 1 }).readClaimPool();

      expect(direct.widen).toBeUndefined();
      expect(unfilterable.widen).toBeUndefined();
      // A filtered read that held nothing to claim was already followed by the whole one.
      expect(empty.widen).toBeUndefined();
    });
  });
});
