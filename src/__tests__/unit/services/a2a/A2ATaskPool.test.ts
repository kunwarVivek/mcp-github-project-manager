import { describe, expect, it, vi } from "vitest";
import {
  A2ATaskPool,
  InvalidPageTokenError,
  PoolTaskNotCancelableError,
  PoolTaskNotFoundError,
  PoolTaskNotPooledError,
  PoolTaskTerminalError,
  parsePoolTaskId,
} from "../../../../services/a2a/A2ATaskPool";
import { derivePoolState, type PoolStateInput } from "../../../../services/a2a/pool-task-state";
import { FakePoolGitHub } from "../../../helpers/FakePoolGitHub";

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function poolOver(github: FakePoolGitHub): A2ATaskPool {
  return new A2ATaskPool(github.factory, { projectId: github.projectId, label: "a2a" }, logger);
}

describe("derivePoolState: every pool state as an A2A state", () => {
  const cases: Array<[string, PoolStateInput, string, string | undefined]> = [
    ["queued, never claimed", { issueState: "OPEN" }, "submitted", undefined],
    [
      "board says unclaimed",
      { issueState: "OPEN", agentStatus: "unclaimed" },
      "submitted",
      undefined,
    ],
    [
      "claimed by an agent",
      { issueState: "OPEN", agentStatus: "in_progress", claimedBy: "w-1" },
      "working",
      undefined,
    ],
    [
      "submitted, awaiting review",
      { issueState: "OPEN", agentStatus: "review" },
      "working",
      "Submitted; awaiting review.",
    ],
    [
      "agent blocked",
      { issueState: "OPEN", agentStatus: "blocked", claimedBy: "w-1" },
      "input_required",
      "The agent working on this task is blocked.",
    ],
    [
      "review rejected, back in the pool",
      { issueState: "OPEN", agentStatus: "unclaimed", reworkFeedback: "Add tests" },
      "input_required",
      "Add tests",
    ],
    [
      "re-claimed after a rejection",
      {
        issueState: "OPEN",
        agentStatus: "in_progress",
        claimedBy: "w-2",
        reworkFeedback: "Add tests",
      },
      "working",
      undefined,
    ],
    [
      "done, issue kept open",
      { issueState: "OPEN", agentStatus: "completed" },
      "completed",
      undefined,
    ],
    [
      "closed as completed",
      { issueState: "CLOSED", stateReason: "COMPLETED" },
      "completed",
      undefined,
    ],
    [
      "closed as not planned",
      { issueState: "CLOSED", stateReason: "NOT_PLANNED", agentStatus: "in_progress" },
      "canceled",
      "Closed as not planned.",
    ],
    [
      "closed as duplicate",
      { issueState: "CLOSED", stateReason: "DUPLICATE" },
      "rejected",
      "Closed as a duplicate of another task.",
    ],
  ];

  it.each(cases)("%s", (_name, input, state, message) => {
    expect(derivePoolState(input)).toEqual({ state, ...(message ? { message } : {}) });
  });
});

describe("parsePoolTaskId", () => {
  it("accepts only the issue number as a digit string", () => {
    expect(parsePoolTaskId("42")).toBe(42);
    for (const bad of ["issue-42", "#42", "042", "0", "", "4 2", "42.0"]) {
      expect(parsePoolTaskId(bad), bad).toBeUndefined();
    }
  });
});

describe("A2ATaskPool", () => {
  it("queues a delegated task on the pool project, labeled, with its context remembered", async () => {
    const github = new FakePoolGitHub();
    const pool = poolOver(github);

    const created = await pool.createTask({
      title: "Add rate limiting",
      body: "Limit /export to 10 rps",
      contextId: "ctx-1",
      submitter: "agent-7",
    });

    expect(created).toMatchObject({ number: 1, state: "submitted", contextId: "ctx-1" });
    expect(github.get(1).inProject).toBe(true);
    // Read back from GitHub: the pool sees it and the context survived the round trip.
    expect(await pool.getTask(1)).toMatchObject({ state: "submitted", contextId: "ctx-1" });
  });

  it("never reports success when the issue could not be queued: it closes the orphan and says so", async () => {
    const github = new FakePoolGitHub();
    github.failAddToProject = true;

    await expect(poolOver(github).createTask({ title: "t", body: "b" })).rejects.toBeInstanceOf(
      PoolTaskNotPooledError
    );
    expect(github.get(1)).toMatchObject({ state: "CLOSED", stateReason: "NOT_PLANNED" });
  });

  it("does not see issues outside the pool project", async () => {
    const github = new FakePoolGitHub();
    const pool = poolOver(github);
    await pool.createTask({ title: "pooled", body: "" });
    github.failAddToProject = false;
    // An unrelated repository issue that was never put on the board.
    github.issues.push({ ...github.get(1), number: 2, nodeId: "I_2", inProject: false });

    expect(await pool.getTask(2)).toBeUndefined();
    expect((await pool.listTasks({ pageSize: 10 })).tasks.map((t) => t.number)).toEqual([1]);
  });

  it("returns completed work as pull-request artifacts, and rejection feedback as the reason", async () => {
    const github = new FakePoolGitHub();
    const pool = poolOver(github);
    await pool.createTask({ title: "a", body: "" });
    await pool.createTask({ title: "b", body: "" });

    github.reject(1, "Missing tests");
    github.complete(2, 77);

    expect(await pool.getTask(1)).toMatchObject({
      state: "input_required",
      statusMessage: "Missing tests",
    });
    const done = await pool.getTask(2);
    expect(done?.state).toBe("completed");
    expect(done?.artifacts).toEqual([
      { id: "pr-77", name: "Pull request #77", url: "https://github.com/acme/platform/pull/77" },
    ]);
  });

  describe("cancel", () => {
    it("closes an unclaimed task as not planned", async () => {
      const github = new FakePoolGitHub();
      const pool = poolOver(github);
      await pool.createTask({ title: "t", body: "" });

      const canceled = await pool.cancelTask(1);

      expect(canceled.state).toBe("canceled");
      expect(github.get(1)).toMatchObject({ state: "CLOSED", stateReason: "NOT_PLANNED" });
    });

    it.each([
      ["claimed by an agent", (g: FakePoolGitHub) => g.claim(1, "w-1"), /claimed by agent w-1/],
      ["in review", (g: FakePoolGitHub) => g.submitForReview(1), /review/],
    ])(
      "refuses a task that is %s and leaves the issue untouched",
      async (_name, arrange, reason) => {
        const github = new FakePoolGitHub();
        const pool = poolOver(github);
        await pool.createTask({ title: "t", body: "" });
        arrange(github);

        const error = await pool.cancelTask(1).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(PoolTaskNotCancelableError);
        expect((error as Error).message).toMatch(reason);
        expect(github.get(1).state).toBe("OPEN");
      }
    );

    it("refuses a finished task", async () => {
      const github = new FakePoolGitHub();
      const pool = poolOver(github);
      await pool.createTask({ title: "t", body: "" });
      github.complete(1, 5);

      await expect(pool.cancelTask(1)).rejects.toThrow(/already completed/);
    });

    it("reopens the issue when an agent claims it while the cancel is in flight", async () => {
      const github = new FakePoolGitHub();
      const pool = poolOver(github);
      await pool.createTask({ title: "t", body: "" });
      github.afterClose = () => github.claim(1, "w-9");

      await expect(pool.cancelTask(1)).rejects.toBeInstanceOf(PoolTaskNotCancelableError);

      expect(github.get(1).state).toBe("OPEN");
      expect((await pool.getTask(1))?.state).toBe("working");
    });

    it("says not-found for a task that is not in the pool", async () => {
      await expect(poolOver(new FakePoolGitHub()).cancelTask(9)).rejects.toBeInstanceOf(
        PoolTaskNotFoundError
      );
    });
  });

  describe("addMessage", () => {
    it("records the client's answer on the task's issue", async () => {
      const github = new FakePoolGitHub();
      const pool = poolOver(github);
      await pool.createTask({ title: "t", body: "" });
      github.reject(1, "Which database?");

      await pool.addMessage(1, "Use Postgres", { submitter: "agent-7" });

      expect(github.get(1).comments.at(-1)?.body).toContain("Use Postgres");
    });

    it("refuses a message to a finished task and writes nothing", async () => {
      const github = new FakePoolGitHub();
      const pool = poolOver(github);
      await pool.createTask({ title: "t", body: "" });
      github.complete(1, 5);
      const comments = github.get(1).comments.length;

      await expect(pool.addMessage(1, "one more thing")).rejects.toBeInstanceOf(
        PoolTaskTerminalError
      );
      expect(github.get(1).comments).toHaveLength(comments);
    });
  });

  describe("listTasks pagination", () => {
    async function board(count: number): Promise<{ github: FakePoolGitHub; pool: A2ATaskPool }> {
      const github = new FakePoolGitHub();
      const pool = poolOver(github);
      for (let i = 1; i <= count; i++) github.seed(`task ${i}`);
      return { github, pool };
    }

    async function drain(
      pool: A2ATaskPool,
      query: Omit<Parameters<A2ATaskPool["listTasks"]>[0], "pageToken">
    ): Promise<number[][]> {
      const pages: number[][] = [];
      let pageToken: string | undefined;
      do {
        const page = await pool.listTasks({ ...query, pageToken });
        pages.push(page.tasks.map((t) => t.number));
        pageToken = page.nextPageToken;
      } while (pageToken && pages.length < 20);
      return pages;
    }

    it("serves every task exactly once, in board order, across pages", async () => {
      const { pool } = await board(7);
      expect(await drain(pool, { pageSize: 3 })).toEqual([[1, 2, 3], [4, 5, 6], [7]]);
    });

    it("filters by state without skipping or repeating tasks at page edges", async () => {
      const { github, pool } = await board(9);
      for (const n of [2, 3, 5, 6, 8]) github.claim(n, "w");

      const pages = await drain(pool, { pageSize: 2, state: "working" });

      expect(pages.flat()).toEqual([2, 3, 5, 6, 8]);
      expect(pages.every((p) => p.length <= 2)).toBe(true);
    });

    it("filters by context", async () => {
      const github = new FakePoolGitHub();
      const pool = poolOver(github);
      await pool.createTask({ title: "a", body: "", contextId: "alpha" });
      await pool.createTask({ title: "b", body: "", contextId: "beta" });
      await pool.createTask({ title: "c", body: "", contextId: "alpha" });

      const page = await pool.listTasks({ pageSize: 10, contextId: "alpha" });

      expect(page.tasks.map((t) => t.number)).toEqual([1, 3]);
    });

    it("rejects a token it did not issue", async () => {
      const { pool } = await board(1);
      await expect(pool.listTasks({ pageSize: 1, pageToken: "garbage" })).rejects.toBeInstanceOf(
        InvalidPageTokenError
      );
    });
  });
});
