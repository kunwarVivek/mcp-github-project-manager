import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CheckoutOptions,
  ClaimPool,
  clearPoolPageGuesses,
} from "../../../services/agent/ClaimPool";
import type { AIServiceFactory } from "../../../services/ai/AIServiceFactory";
import { BoardFake } from "../../helpers/BoardFake";
import { FakeGitHub } from "../../helpers/FakeGitHub";
import { RequestLedger } from "../../helpers/RequestLedger";

/**
 * How the claiming pool pages through a project's items. A claim waits for its pool read, so the
 * pages it asks for one after the other are what makes a claim slower on a bigger board; a board
 * scanned before is asked for page by page together instead. The pool it returns must be the one
 * a sequential read returns, whatever the board did in between.
 */

const PROJECT = "P1";
const PAGE_MS = 850;
/**
 * The label most of these boards carry. It has a quote, which GitHub's project filter has no
 * verified way to take literally, so a read for it scans the whole board: that scan is what most
 * tests here are about.
 */
const PROBE = 'probe "x"';
/** A label the project filter takes: a read for it asks GitHub for the labelled items only. */
const FILTERED = "probe";
/** Items per pool page. */
const PAGE = 50;

/** The moments `count` pages are requested at when each waits for the one before it. */
function oneAfterTheOther(count: number): number[] {
  return Array.from({ length: count }, (_, page) => page * PAGE_MS);
}

/** The moments `count` pages are requested at when they all go out together. */
function together(count: number): number[] {
  return Array(count).fill(0);
}

/** A project of `size` unclaimed issues; the last `labelled` of them carry `label`. */
function board(size: number, labelled = 1, label = PROBE) {
  const github = new FakeGitHub();
  const fake = new BoardFake();
  for (let n = 1; n <= size; n++) {
    fake.addIssue({
      number: n,
      labels: n > size - labelled ? [label] : [],
      items: [{ id: `item-${n}`, projectId: PROJECT }],
    });
  }
  const ledger = new RequestLedger((label) => (label.startsWith("pool") ? PAGE_MS : 0));
  const pool = new ClaimPool(
    ledger.observe(fake.factory(github)),
    {} as unknown as AIServiceFactory
  );
  /** The pool as a claim reads it, and the moments its pool pages were requested at. */
  const read = async (options: Partial<CheckoutOptions> = { labels: [label] }) => {
    ledger.clear();
    const started = Date.now();
    const reading = pool.fetchPool("test-owner", "test-repo", { projectId: PROJECT, ...options });
    await vi.runAllTimersAsync();
    const { issues, narrowed } = await reading;
    const requested = ledger.requests
      .filter((request) => request.label.startsWith("pool"))
      .map((request) => request.sentAt - started);
    return { issues, narrowed, requested };
  };
  return { fake, read };
}

describe("ClaimPool paging", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearPoolPageGuesses();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads a board of 130 items in three pages, each after the one before", async () => {
    const b = board(130);

    const { issues, requested } = await b.read();

    expect(issues).toHaveLength(130);
    expect(requested).toEqual(oneAfterTheOther(3));
  });

  it("asks for all the pages of a board it has read before at once, and returns the same pool", async () => {
    const b = board(250);
    const cold = await b.read();

    const warm = await b.read();

    expect(cold.requested).toEqual(oneAfterTheOther(5));
    expect(warm.requested).toEqual(together(5));
    expect(warm.issues).toEqual(cold.issues);
  });

  it("returns the pool of a sequential read when the pages moved since the last read", async () => {
    const b = board(250);
    await b.read();
    // Every page now ends one item later than it did: the guessed cursors name the wrong pages.
    b.fake.removeIssue(1);

    const warm = await b.read();
    // The same board read by a process that never saw it before: a plain sequential read.
    clearPoolPageGuesses();
    const reference = board(250);
    reference.fake.removeIssue(1);
    const sequential = await reference.read();

    expect(warm.issues).toEqual(sequential.issues);
    expect(warm.issues).toHaveLength(249);
    // The guessed pages were wasted, not waited for: the real cursors were followed one by one.
    expect(warm.requested.slice(0, 5)).toEqual(together(5));
    expect(warm.requested.slice(5)).toEqual(oneAfterTheOther(5).slice(1));
  });

  it("reads again from the real cursors, and in parallel, once a changed board was read", async () => {
    const b = board(250);
    await b.read();
    b.fake.removeIssue(1);
    await b.read();

    const next = await b.read();

    expect(next.requested).toEqual(together(5));
    expect(next.issues).toHaveLength(249);
  });

  it("is not stopped by a guessed page whose cursor no longer exists", async () => {
    const b = board(250);
    await b.read();
    // The guessed cursor of the third page named this item.
    b.fake.removeIssue(2 * PAGE);

    const warm = await b.read();

    expect(warm.issues).toHaveLength(249);
    expect(warm.issues.at(-1)?.number).toBe(250);
  });

  it("is not made to read pages a smaller board no longer has", async () => {
    const b = board(250);
    await b.read();
    for (let n = 1; n <= 160; n++) b.fake.removeIssue(n);

    const warm = await b.read();

    expect(warm.issues).toHaveLength(90);
  });

  it("stops after the page that holds enough claimable tasks, read before or not", async () => {
    // Every issue is claimable: the first page alone has as many as the pool needs.
    const b = board(130, 130);

    const cold = await b.read({});
    const warm = await b.read({});

    expect(cold.issues).toHaveLength(PAGE);
    expect(cold.requested).toEqual([0]);
    expect(warm.issues).toHaveLength(PAGE);
    expect(warm.requested).toEqual([0]);
  });

  it("does not lend the depth of a scan to one that asks for something else", async () => {
    const b = board(250, 1);
    await b.read({ labels: [PROBE] });

    // Without the label filter the first page already holds enough claimable tasks.
    const unfiltered = await b.read({});

    expect(unfiltered.requested).toEqual([0]);
  });

  it("reads at most 1000 items however big the board is, in 20 pages", async () => {
    const b = board(1100);

    const cold = await b.read();
    const warm = await b.read();

    expect(cold.issues).toHaveLength(1000);
    expect(cold.requested).toHaveLength(20);
    expect(warm.requested).toEqual(together(20));
    expect(warm.issues).toEqual(cold.issues);
  });

  it("stops at the issue a direct assignment names and never guesses ahead", async () => {
    const b = board(250);
    await b.read();

    const direct = await b.read({ issueNumber: 150 });

    // Issue 150 ends the third page: three pages one after the other, no guessed fourth.
    expect(direct.requested).toEqual(oneAfterTheOther(3));
    expect(direct.issues.some((issue) => issue.number === 150)).toBe(true);
  });
});

/** Hand the issues `from`..`to` to someone: they stay on the board but are nothing to claim. */
function hold(fake: BoardFake, from: number, to: number): void {
  for (let n = from; n <= to; n++) fake.setField(`item-${n}`, "agent_claimed_by", "someone");
}

describe("ClaimPool paging through the label filter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearPoolPageGuesses();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks for the labelled items only, and stops at the page that holds enough of them", async () => {
    // 130 of 250 issues carry the label, the last 130: a scan of the whole board reaches the 50th
    // claimable one on its fourth page, a filtered read on its first.
    const whole = await board(250, 130, PROBE).read();
    const filtered = await board(250, 130, FILTERED).read();

    expect(whole.narrowed).toBe(false);
    expect(whole.requested).toEqual(oneAfterTheOther(4));
    expect(filtered.narrowed).toBe(true);
    expect(filtered.requested).toEqual([0]);
    expect(filtered.issues).toHaveLength(PAGE);
    expect(
      filtered.issues.every((issue) => issue.labels.nodes.some((label) => label.name === FILTERED))
    ).toBe(true);
  });

  it("pages through a filtered set bigger than a page, together once it has read it", async () => {
    // Only #250 is left to claim, so the filtered read has to go through all 130 labelled items.
    const b = board(250, 130, FILTERED);
    hold(b.fake, 121, 249);

    const cold = await b.read();
    const warm = await b.read();

    expect(cold.narrowed).toBe(true);
    expect(cold.issues).toHaveLength(130);
    expect(cold.requested).toEqual(oneAfterTheOther(3));
    expect(warm.requested).toEqual(together(3));
    expect(warm.issues).toEqual(cold.issues);
  });

  it("keeps the pages of a filtered scan apart from those of the whole scan it fell back to", async () => {
    // Every labelled issue is held: the filtered read has nothing to offer, the whole board is read.
    const b = board(250, 130, FILTERED);
    hold(b.fake, 121, 250);

    const cold = await b.read();
    const warm = await b.read();

    expect(cold.narrowed).toBe(false);
    expect(cold.issues).toHaveLength(250);
    // Three filtered pages, then the five of the whole board, each after the one before.
    expect(cold.requested).toEqual(oneAfterTheOther(8));
    // Each scan guesses its own pages: the filtered three together, then the whole board's five.
    expect(warm.requested).toEqual([...together(3), ...Array(5).fill(PAGE_MS)]);
    expect(warm.issues).toEqual(cold.issues);
  });
});
