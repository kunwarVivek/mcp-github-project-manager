import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import { AgentStore } from "../../../infrastructure/agent/AgentStore";
import { clearBoardFieldMaps } from "../../../infrastructure/agent/BoardGateway";
import { clearItemHeartbeatTargets } from "../../../infrastructure/agent/ItemHeartbeatStore";
import { HEAD_TTL_MS } from "../../../infrastructure/agent/RegistryReadGuard";
import type { GitHubRepositoryFactory } from "../../../infrastructure/github/GitHubRepositoryFactory";
import type { AgentFieldProvisioner } from "../../../services/agent/AgentFieldProvisioner";
import { clearPoolPageGuesses } from "../../../services/agent/ClaimPool";
import { TaskCheckoutService } from "../../../services/agent/TaskCheckoutService";
import { BoardFake } from "../../helpers/BoardFake";
import { FakeGitHub } from "../../helpers/FakeGitHub";
import { RequestLedger } from "../../helpers/RequestLedger";

/**
 * The GitHub requests of a claim and of a release, in order, and what a worker waits for.
 *
 * Each request takes the time it takes against github.com (the order of magnitude the seed's
 * registry-latency journey measures: the registry commit is the slow one), so the elapsed fake
 * time is the CRITICAL PATH of the call. A request that could overlap another but is awaited after
 * it shows up here as time, not as a count. The orders pinned below are the ones the claim
 * invariants rest on: the registry commit decides a claim before the board shows it, and a
 * release clears the board before the registry drops the claim and comments after it.
 */

const PROJECT = "P1";
const PROBE = "probe";
/**
 * A label GitHub's project filter has no verified way to take literally (it has a quote): a claim
 * for it reads the whole board, as every claim did before the filter.
 */
const WHOLE_BOARD_LABEL = 'probe "x"';
const instantly = async (): Promise<void> => {};

/**
 * Fake-clock cost of each kind of request. `head` is the registry head and both its files in one
 * GraphQL request: a little over one REST read, far under two in a row. `pool` is a page of the
 * whole board (50 items with their bodies, labels, edges and field values); `poolFiltered` is a
 * page of the items GitHub's project filter selects, which it answers in about 0.2-0.35 s of
 * server time against 0.7-0.8 s for the whole page: a little over one REST read.
 */
const MS = {
  read: 400,
  pool: 850,
  poolFiltered: 500,
  fields: 700,
  board: 800,
  commit: 1700,
  comment: 500,
  head: 500,
};

function latencyMs(label: string): number {
  if (label === "commit") return MS.commit;
  if (label === "GET head") return MS.head;
  if (label.startsWith("pool filtered")) return MS.poolFiltered;
  if (label.startsWith("pool")) return MS.pool;
  if (label === "board read" || label === "board write") return MS.board;
  if (label === "fields") return MS.fields;
  if (label === "POST comment") return MS.comment;
  return MS.read;
}

function worker(id: string): Agent {
  return {
    id,
    name: `agent-${id}`,
    role: "engineer",
    runtime: "claude-code",
    capabilities: ["typescript"],
    status: "idle",
    registeredAt: "2026-01-01T00:00:00Z",
    lastHeartbeat: new Date().toISOString(),
  };
}

/** Runs `work` to its end on the fake clock and reports how long it took there. */
async function timed<T>(work: Promise<T>): Promise<{ result: T; ms: number }> {
  const startedAt = Date.now();
  let finishedAt = startedAt;
  const tracked = work.then((result) => {
    finishedAt = Date.now();
    return result;
  });
  await vi.runAllTimersAsync();
  return { result: await tracked, ms: finishedAt - startedAt };
}

/**
 * A project of `size` unclaimed issues; only the last carries `label`, the one every claim asks
 * for: a scan of the whole board reads every page of it to find that one task, a read through the
 * project filter selects it.
 */
function world(size: number, agents: Agent[] = [worker("a")], label = PROBE) {
  const github = new FakeGitHub();
  github.seedRegistry(agents);
  const board = new BoardFake();
  for (let n = 1; n <= size; n++) {
    board.addIssue({
      number: n,
      labels: n === size ? [label] : [],
      items: [{ id: `item-${n}`, projectId: PROJECT }],
    });
  }
  const ledger = new RequestLedger(latencyMs);
  const processOver = (factory: GitHubRepositoryFactory) => {
    const store = new AgentStore(factory, { sleep: instantly });
    const service = new TaskCheckoutService(factory, store, undefined, undefined, undefined, {
      ensure: vi.fn(async () => undefined),
    } as unknown as AgentFieldProvisioner);
    return { store, service };
  };
  const { store, service } = processOver(ledger.observe(board.factory(github)));
  /** What every claim asks for: the one task with the label. */
  const task = { projectId: PROJECT, labels: [label] };
  const claim = () => timed(service.checkoutTask("a", task));
  const release = () => timed(service.releaseTask("a", String(size), "switching"));
  return {
    board,
    ledger,
    store,
    service,
    task,
    /** A second server process over the same repository and board: it has its own memory of the registry head. */
    secondProcess: () => processOver(board.factory(github)),
    claim,
    release,
    /** One claim and release: the registry head, the field ids and the board's pages are known now. */
    warmUp: async () => {
      await claim();
      await release();
      ledger.clear();
    },
  };
}

describe("worker request plan", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearBoardFieldMaps();
    clearPoolPageGuesses();
    clearItemHeartbeatTargets();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("checkout_task", () => {
    it("is the reads together, the registry commit, then the board write: three round trips", async () => {
      const w = world(3);
      await w.warmUp();

      const { result, ms } = await w.claim();

      expect(result).toMatchObject({ success: true, issueNumber: 3 });
      const sent = w.ledger.sent();
      expect(sent.slice(0, 4).sort()).toEqual([
        "GET claims.json",
        "GET registry.json",
        "GET unpaid-debits.json",
        "pool filtered",
      ]);
      expect(sent[4]).toBe("commit");
      expect(sent.slice(5).sort()).toEqual(["GET comments", "board write"]);
      expect(ms).toBe(MS.poolFiltered + MS.commit + MS.board);
    });

    it("decides the claim in the registry before the board shows it", async () => {
      const w = world(3);
      await w.warmUp();

      await w.claim();

      expect(w.ledger.all("commit")).toHaveLength(1);
      expect(w.ledger.one("board write").sentAt).toBeGreaterThanOrEqual(
        w.ledger.one("commit").answeredAt
      );
    });

    it.each([36, 250])(
      "reads only the labelled items, one filtered page, on a board of %i items",
      async (size) => {
        const w = world(size);
        await w.warmUp();

        const { result, ms } = await w.claim();

        expect(result).toMatchObject({ success: true, issueNumber: size });
        expect(w.ledger.sent().filter((label) => label.startsWith("pool"))).toEqual([
          "pool filtered",
        ]);
        expect(ms).toBe(MS.poolFiltered + MS.commit + MS.board);
      }
    );

    it("takes the whole-board page off the critical path: the same claim without the filter waits for it", async () => {
      const filtered = world(250);
      const whole = world(250, [worker("a")], WHOLE_BOARD_LABEL);
      await filtered.warmUp();
      await whole.warmUp();

      const after = await filtered.claim();
      const before = await whole.claim();

      expect(before.ms).toBe(MS.pool + MS.commit + MS.board);
      expect(after.ms).toBe(MS.poolFiltered + MS.commit + MS.board);
    });

    it("is one page where a board nobody scanned before takes five without the filter", async () => {
      const filtered = world(250);
      const whole = world(250, [worker("a")], WHOLE_BOARD_LABEL);
      await filtered.warmUp();
      await whole.warmUp();
      clearPoolPageGuesses();

      const after = await filtered.claim();
      const before = await whole.claim();

      expect(before.ms).toBe(5 * MS.pool + MS.commit + MS.board);
      expect(after.ms).toBe(MS.poolFiltered + MS.commit + MS.board);
    });

    it("reads the whole board once when the filtered read holds no task to claim, so a lagging index hides nothing", async () => {
      const w = world(3);
      await w.warmUp();
      // The label moved from #3 to #2 a moment ago: GitHub's search index still selects #3, not #2.
      w.board.freezeSearchIndex();
      w.board.setLabels(3, []);
      w.board.setLabels(2, [PROBE]);

      const { result, ms } = await w.claim();

      expect(result).toMatchObject({ success: true, issueNumber: 2 });
      expect(w.ledger.sent().filter((label) => label.startsWith("pool"))).toEqual([
        "pool filtered",
        "pool",
      ]);
      expect(ms).toBe(MS.poolFiltered + MS.pool + MS.commit + MS.board);
    });

    it("waits for one page of a big board once it has scanned it, not for every page", async () => {
      const w = world(250, [worker("a")], WHOLE_BOARD_LABEL);
      await w.claim();
      await w.release();
      w.ledger.clear();

      const { result, ms } = await w.claim();

      // 250 items are five pages of 50, all asked for together this time.
      expect(result).toMatchObject({ success: true, issueNumber: 250 });
      const pages = w.ledger.requests.filter((request) => request.label.startsWith("pool"));
      expect(pages).toHaveLength(5);
      expect(new Set(pages.map((request) => request.sentAt)).size).toBe(1);
      expect(ms).toBe(MS.pool + MS.commit + MS.board);
    });

    it("reads a board nobody scanned before one page after the other", async () => {
      const w = world(250, [worker("a")], WHOLE_BOARD_LABEL);

      const { result } = await w.claim();

      expect(result).toMatchObject({ success: true, issueNumber: 250 });
      const pages = w.ledger.requests.filter((request) => request.label.startsWith("pool"));
      expect(pages.map((request) => request.label)).toEqual([
        "pool",
        "pool after:item-50",
        "pool after:item-100",
        "pool after:item-150",
        "pool after:item-200",
      ]);
      for (let page = 1; page < pages.length; page++) {
        expect(pages[page]?.sentAt).toBe(pages[page - 1]?.answeredAt);
      }
    });

    it("claims the same task when the board moved since its last scan", async () => {
      const w = world(250, [worker("a")], WHOLE_BOARD_LABEL);
      await w.warmUp();
      w.board.removeIssue(1);

      const { result, ms } = await w.claim();

      // The guessed pages did not line up with the real ones, so the real cursors were followed:
      // as slow as a scan nobody did before, and as right.
      expect(result).toMatchObject({ success: true, issueNumber: 250 });
      expect(w.board.field("item-250", "agent_claimed_by")).toBe("a");
      expect(ms).toBe(5 * MS.pool + MS.commit + MS.board);
    });

    it("reads the field ids while the registry commits when they are not cached", async () => {
      const w = world(3);
      await w.warmUp();
      clearBoardFieldMaps();

      const { result, ms } = await w.claim();

      expect(result).toMatchObject({ success: true });
      const fields = w.ledger.one("fields");
      const commit = w.ledger.one("commit");
      // Sent with the commit and answered before it: the cold read costs the claim nothing.
      expect(fields.sentAt).toBe(commit.sentAt);
      expect(fields.answeredAt).toBeLessThanOrEqual(commit.answeredAt);
      expect(ms).toBe(MS.poolFiltered + MS.commit + MS.board);
    });

    it("projects the claim even when the early read of the field ids failed", async () => {
      const w = world(3);
      await w.warmUp();
      clearBoardFieldMaps();
      w.ledger.failNext("fields", new Error("GraphQL 502"));

      const { result } = await w.claim();

      // The projection read the field ids itself, after the commit, as it always could.
      expect(result).toMatchObject({ success: true, issueNumber: 3 });
      expect(w.ledger.all("fields")).toHaveLength(2);
      expect(w.board.field("item-3", "agent_claimed_by")).toBe("a");
      expect(w.board.field("item-3", "agent_status")).toBe("in_progress");
    });
  });

  describe("release_task", () => {
    it("is the reads together, the board clear, the registry commit, then the comment: four round trips", async () => {
      const w = world(3);
      await w.warmUp();
      await w.claim();
      w.ledger.clear();

      const { result, ms } = await w.release();

      expect(result).toMatchObject({ success: true, projectId: PROJECT });
      const sent = w.ledger.sent();
      expect(sent.slice(0, 3).sort()).toEqual([
        "GET claims.json",
        "GET registry.json",
        "board read",
      ]);
      expect(sent.slice(3)).toEqual(["board write", "commit", "POST comment"]);
      expect(ms).toBe(MS.board + MS.board + MS.commit + MS.comment);
    });

    it("clears the board before the registry drops the claim and comments after it", async () => {
      const w = world(3);
      await w.warmUp();
      await w.claim();
      w.ledger.clear();

      await w.release();

      const clear = w.ledger.one("board write");
      const commit = w.ledger.one("commit");
      expect(commit.sentAt).toBeGreaterThanOrEqual(clear.answeredAt);
      expect(w.ledger.one("POST comment").sentAt).toBeGreaterThanOrEqual(commit.answeredAt);
    });

    it("reads the field ids while it reads the board item when they are not cached", async () => {
      const w = world(3);
      await w.warmUp();
      await w.claim();
      clearBoardFieldMaps();
      w.ledger.clear();

      const { result, ms } = await w.release();

      expect(result).toMatchObject({ success: true });
      const fields = w.ledger.one("fields");
      // The claim record names the project, so its field ids are read while the board item is.
      expect(fields.sentAt).toBe(w.ledger.one("GET claims.json").answeredAt);
      expect(fields.sentAt).toBeLessThan(w.ledger.one("board read").answeredAt);
      expect(w.ledger.one("board write").sentAt).toBe(fields.answeredAt);
      expect(ms).toBe(MS.read + MS.fields + MS.board + MS.commit + MS.comment);
    });
  });

  describe("when the registry head this process remembers has expired", () => {
    /** A worker that pauses longer than its remembered head is trusted: the next commit reads the head first. */
    const pause = () => vi.advanceTimersByTimeAsync(HEAD_TTL_MS + 1_000);

    it("a checkout reads the head and both registry files in ONE request before its commit", async () => {
      const w = world(3);
      await w.warmUp();
      await pause();

      const { result, ms } = await w.claim();

      expect(result).toMatchObject({ success: true, issueNumber: 3 });
      const sent = w.ledger.sent();
      expect(sent.slice(0, 4).sort()).toEqual([
        "GET claims.json",
        "GET registry.json",
        "GET unpaid-debits.json",
        "pool filtered",
      ]);
      // Nothing between the head read and the commit: no ref read, no file read at that commit.
      expect(sent.slice(4, 6)).toEqual(["GET head", "commit"]);
      expect(sent.slice(6).sort()).toEqual(["GET comments", "board write"]);
      expect(ms).toBe(MS.poolFiltered + MS.head + MS.commit + MS.board);
    });

    it("a release reads the head and both registry files in ONE request after the board clear", async () => {
      const w = world(3);
      await w.warmUp();
      await w.claim();
      await pause();
      w.ledger.clear();

      const { result, ms } = await w.release();

      expect(result).toMatchObject({ success: true, projectId: PROJECT });
      const sent = w.ledger.sent();
      expect(sent.slice(0, 3).sort()).toEqual([
        "GET claims.json",
        "GET registry.json",
        "board read",
      ]);
      expect(sent.slice(3)).toEqual(["board write", "GET head", "commit", "POST comment"]);
      expect(ms).toBe(MS.board + MS.board + MS.head + MS.commit + MS.comment);
    });

    it("a repository with no claims.json yet fails the head read, then reads the ref and both files at its commit, once: the first claim creates the file", async () => {
      const w = world(3);

      const { result, ms } = await w.claim();

      expect(result).toMatchObject({ success: true, issueNumber: 3 });
      // GitHub fails the WHOLE head read when a path is not in the commit, so the first claim of a
      // bare repository pays that request on top of the ref and the file reads it always paid.
      // (The board's field ids, uncached on a first claim, are read beside the commit.)
      const sent = w.ledger.sent().filter((label) => label !== "fields");
      expect(sent.slice(4, 6)).toEqual(["GET head", "GET ref"]);
      expect(sent.slice(6, 8).sort()).toEqual([
        "GET claims.json at commit",
        "GET registry.json at commit",
      ]);
      expect(sent[8]).toBe("commit");
      expect(ms).toBe(MS.poolFiltered + MS.head + MS.read + MS.read + MS.commit + MS.board);
      const held = await timed(w.store.getIssueClaim(3));
      expect(held.result).toMatchObject({ agentId: "a", issueNumber: 3 });
    });

    it("a refusal decided on a head another process has since moved is checked with one head read, not believed", async () => {
      const w = world(3);
      await w.warmUp();
      // Another server process registers an agent this one has never seen: the head this one
      // remembers is behind, and on the registry it holds there is no agent "b".
      await w.secondProcess().store.createAgent(worker("b"));
      w.ledger.clear();

      const { result, ms } = await timed(w.service.checkoutTask("b", w.task));

      // Refused on what it remembers, "b" is claimed on the real head instead, found with ONE
      // request that also returned the files.
      expect(result).toMatchObject({ success: true, issueNumber: 3 });
      const sent = w.ledger.sent();
      expect(sent.slice(4, 6)).toEqual(["GET head", "commit"]);
      expect(sent.filter((label) => label.endsWith("at commit"))).toEqual([]);
      expect(ms).toBe(MS.poolFiltered + MS.head + MS.commit + MS.board);
      const held = await timed(w.store.getIssueClaim(3));
      expect(held.result).toMatchObject({ agentId: "b", issueNumber: 3 });
    });
  });

  describe("what the overlap must not change", () => {
    it("a release whose board clear fails commits nothing, comments nothing and keeps the claim", async () => {
      const w = world(3);
      await w.warmUp();
      await w.claim();
      w.ledger.clear();
      w.board.rejectMutations(new Error("GitHub 502"));

      const { result } = await w.release();

      expect(result).toMatchObject({ success: false, code: "RELEASE_FAILED" });
      expect(w.ledger.sent()).not.toContain("commit");
      expect(w.ledger.sent()).not.toContain("POST comment");
      const held = await timed(w.store.getIssueClaim(3));
      expect(held.result).toMatchObject({ agentId: "a", issueNumber: 3 });
    });

    it("of two agents claiming one task only the registry's winner writes the board", async () => {
      const w = world(3, [worker("a"), worker("b")]);
      await w.warmUp();
      w.board.holdPoolReads(2);

      const { result } = await timed(
        Promise.all([w.service.checkoutTask("a", w.task), w.service.checkoutTask("b", w.task)])
      );

      const [first, second] = result;
      expect([first.success, second.success].filter(Boolean)).toHaveLength(1);
      expect(w.board.field("item-3", "agent_claimed_by")).toBe(first.success ? "a" : "b");
      expect(w.ledger.all("board write")).toHaveLength(1);
      expect(w.ledger.all("GET comments")).toHaveLength(1);
    });
  });
});
