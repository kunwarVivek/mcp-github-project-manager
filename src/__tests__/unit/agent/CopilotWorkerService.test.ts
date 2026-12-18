import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, WorkProduct } from "../../../domain/agent-orchestration-types";
import { defaultOpsPolicyDocument } from "../../../domain/policy";
import type { AgentStore } from "../../../infrastructure/agent/AgentStore";
import type { AgentFieldProvisioner } from "../../../services/agent/AgentFieldProvisioner";
import {
  COPILOT_ACTOR_LOGIN,
  CopilotWorkerService,
  copilotAgentId,
} from "../../../services/agent/CopilotWorkerService";
import { TaskCheckoutService } from "../../../services/agent/TaskCheckoutService";
import { BoardFake } from "../../helpers/BoardFake";
import { FakeGitHub } from "../../helpers/FakeGitHub";
import { InMemoryAgentStore } from "../../helpers/InMemoryAgentStore";

const BOT_ID = "BOT_copilot_id";
const REPO_ID = "R_repo_id";
const ISSUE_ID = "I_issue_42";

interface PrFixture {
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft?: boolean;
  author?: string;
  title?: string;
}

interface World {
  copilotAssignable: boolean;
  issueState: "OPEN" | "CLOSED";
  assignees: string[];
  prs: PrFixture[];
  assignFails: boolean;
}

/** The GitHub boundary: a fake GraphQL endpoint keyed on the operation, recording every call. */
function makeGitHub(world: World) {
  const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const prNode = (pr: PrFixture) => ({
    number: pr.number,
    title: pr.title ?? `PR ${pr.number}`,
    url: `https://github.com/o/r/pull/${pr.number}`,
    state: pr.state,
    merged: pr.state === "MERGED",
    isDraft: pr.isDraft ?? false,
    headRefName: `copilot/fix-${pr.number}`,
    author: { login: pr.author ?? "copilot-swe-agent" },
    files: { nodes: [] },
  });
  const issueNode = () => ({
    id: ISSUE_ID,
    number: 42,
    title: "Fix the login bug",
    state: world.issueState,
    assignees: { nodes: world.assignees.map((login) => ({ login })) },
  });
  const graphql = vi.fn(async (query: string, variables: Record<string, unknown> = {}) => {
    calls.push({ query, variables });
    if (query.includes("addAssigneesToAssignable")) {
      if (world.assignFails) throw new Error("Resource not accessible by integration");
      world.assignees.push(COPILOT_ACTOR_LOGIN);
      return {};
    }
    if (query.includes("suggestedActors")) {
      return {
        repository: {
          id: REPO_ID,
          issue: issueNode(),
          suggestedActors: {
            nodes: [
              ...(world.copilotAssignable
                ? [{ login: COPILOT_ACTOR_LOGIN, __typename: "Bot", id: BOT_ID }]
                : []),
              { login: "octocat", __typename: "User", id: "U_octocat" },
            ],
          },
        },
      };
    }
    return {
      repository: {
        issue: {
          ...issueNode(),
          closedByPullRequestsReferences: { nodes: world.prs.map(prNode) },
          timelineItems: { nodes: world.prs.map((pr) => ({ source: prNode(pr) })) },
        },
      },
    };
  });
  const mutations = () => calls.filter((c) => c.query.includes("addAssigneesToAssignable"));
  return {
    graphql,
    getConfig: () => ({ owner: "o", repo: "r" }),
    calls,
    mutations,
  };
}

/** The pool's claim lifecycle, behaving like TaskCheckoutService for the facts the bridge depends on. */
function makeCheckout(store: InMemoryAgentStore) {
  const checkoutTask = vi.fn(
    async (
      agentId: string,
      options?: { projectId?: string; issueNumber?: number }
    ): Promise<{ success: boolean; code?: string; message: string }> => {
      await store.updateAgent(agentId, (a) => ({
        ...a,
        currentTaskId: String(options?.issueNumber),
        status: "working",
        lastHeartbeat: "2026-01-01T00:00:00Z",
      }));
      return { success: true, message: "ok" };
    }
  );
  const free = (agentId: string) =>
    store.updateAgent(agentId, (a) => ({ ...a, currentTaskId: undefined, status: "idle" }));
  const releaseTask = vi.fn(async (agentId: string) => {
    await free(agentId);
    return { success: true, message: "released" };
  });
  const completeTask = vi.fn(async (agentId: string) => {
    await free(agentId);
    return { success: true, message: "completed" };
  });
  const submitForReview = vi.fn(async (agentId: string) => {
    await store.updateAgent(agentId, (a) => ({ ...a, status: "needs_review" }));
    return { success: true, message: "submitted" };
  });
  const withdrawSubmission = vi.fn(async (_taskId: string, agentId: string) => {
    await store.updateAgent(agentId, (a) => ({ ...a, status: "working" }));
    return { success: true, message: "withdrawn" };
  });
  return { checkoutTask, releaseTask, completeTask, submitForReview, withdrawSubmission };
}

function setup(overrides: Partial<World> = {}, enabled = true) {
  const world: World = {
    copilotAssignable: true,
    issueState: "OPEN",
    assignees: [],
    prs: [],
    assignFails: false,
    ...overrides,
  };
  const github = makeGitHub(world);
  const store = new InMemoryAgentStore();
  const checkout = makeCheckout(store);
  const products: WorkProduct[] = [];
  const workProducts = {
    listWorkProducts: vi.fn(async () => [...products]),
    submitWorkProduct: vi.fn(async (p: WorkProduct) => {
      products.push(p);
      return { success: true as const, product: p };
    }),
  };
  const service = new CopilotWorkerService({
    // The Pick'd ports are the only members the service touches.
    factory: github as never,
    store: store as never,
    checkout: checkout as never,
    workProducts: workProducts as never,
    enabled,
    now: () => new Date("2026-02-01T00:00:00Z"),
  });
  return { world, github, store, checkout, products, workProducts, service };
}

const agent42 = (store: InMemoryAgentStore): Agent | undefined =>
  store.agents.get(copilotAgentId(42));

describe("CopilotWorkerService", () => {
  describe("when the integration is off", () => {
    it("refuses delegate, status and sync with COPILOT_DISABLED and touches nothing", async () => {
      const { service, github, store } = setup({}, false);

      for (const result of [
        await service.delegate(42, { projectId: "P1" }),
        await service.status(42),
        await service.sync(42),
      ]) {
        expect(result).toMatchObject({ ok: false, code: "COPILOT_DISABLED" });
      }
      expect(github.graphql).not.toHaveBeenCalled();
      expect(store.agents.size).toBe(0);
    });
  });

  describe("delegate", () => {
    it("reports COPILOT_UNAVAILABLE and neither claims nor assigns when Copilot is not assignable", async () => {
      const { service, github, store, checkout } = setup({ copilotAssignable: false });

      const result = await service.delegate(42, { projectId: "P1" });

      expect(result).toMatchObject({ ok: false, code: "COPILOT_UNAVAILABLE" });
      expect(result.ok === false && result.message).toContain(COPILOT_ACTOR_LOGIN);
      expect(github.mutations()).toHaveLength(0);
      expect(checkout.checkoutTask).not.toHaveBeenCalled();
      expect(store.agents.size).toBe(0);
    });

    it("assigns the Copilot bot actor id and records the claim for copilot-<issue> in the pool", async () => {
      const { service, github, store, checkout } = setup();

      const result = await service.delegate(42, {
        projectId: "P1",
        baseRef: "develop",
        customInstructions: "Add a regression test",
      });

      expect(result).toMatchObject({ ok: true, assigned: true, agentId: "copilot-42" });
      // The claim is a real pool claim for the synthetic agent...
      expect(checkout.checkoutTask).toHaveBeenCalledWith("copilot-42", {
        projectId: "P1",
        issueNumber: 42,
      });
      expect(agent42(store)).toMatchObject({
        id: "copilot-42",
        status: "working",
        currentTaskId: "42",
        runtime: "custom",
        metadata: { external: "copilot", issueNumber: 42 },
      });
      // ...with no heartbeat, so the stale-claim sweep never frees it under Copilot.
      expect(agent42(store)?.lastHeartbeat).toBeUndefined();
      // ...and the issue goes to the bot, not to any other suggested actor.
      const [assign] = github.mutations();
      expect(assign?.variables).toMatchObject({
        assignableId: ISSUE_ID,
        assigneeIds: [BOT_ID],
        agentAssignment: {
          targetRepositoryId: REPO_ID,
          baseRef: "develop",
          customInstructions: "Add a regression test",
        },
        headers: { "GraphQL-Features": "coding_agent_model_selection" },
      });
    });

    it("claims before assigning: a refused claim assigns nothing and leaves no synthetic agent", async () => {
      const { service, github, store, checkout } = setup();
      checkout.checkoutTask.mockResolvedValueOnce({
        success: false,
        code: "CLAIM_CONFLICT",
        message: "claimed by another agent",
      });

      const result = await service.delegate(42, { projectId: "P1" });

      expect(result).toMatchObject({ ok: false, code: "CLAIM_CONFLICT" });
      expect(github.mutations()).toHaveLength(0);
      expect(store.agents.size).toBe(0);
    });

    it("rolls the claim back when GitHub refuses the assignment", async () => {
      const { service, store, checkout } = setup({ assignFails: true });

      const result = await service.delegate(42, { projectId: "P1" });

      expect(result).toMatchObject({ ok: false, code: "ASSIGN_FAILED" });
      expect(result.ok === false && result.failures?.[0]?.reason).toContain(
        "Resource not accessible"
      );
      expect(checkout.releaseTask).toHaveBeenCalledWith(
        "copilot-42",
        "42",
        expect.stringContaining("failed")
      );
      expect(store.agents.size).toBe(0);
    });

    it("keeps the synthetic agent and says so when the rollback itself fails", async () => {
      const { service, store, checkout } = setup({ assignFails: true });
      checkout.releaseTask.mockResolvedValueOnce({ success: false, message: "board unreachable" });

      const result = await service.delegate(42, { projectId: "P1" });

      expect(result.ok).toBe(false);
      expect(result.ok === false && result.failures?.map((f) => f.reason)).toContain(
        "board unreachable"
      );
      expect(agent42(store)?.currentTaskId).toBe("42");
    });

    it("dryRun checks availability but writes nothing", async () => {
      const { service, github, store, checkout } = setup();

      const result = await service.delegate(42, { projectId: "P1", dryRun: true });

      expect(result).toMatchObject({ ok: true, dryRun: true, assigned: false });
      expect(github.mutations()).toHaveLength(0);
      expect(checkout.checkoutTask).not.toHaveBeenCalled();
      expect(store.agents.size).toBe(0);
    });

    it("refuses a closed issue", async () => {
      const { service, github } = setup({ issueState: "CLOSED" });

      const result = await service.delegate(42, { projectId: "P1" });

      expect(result).toMatchObject({ ok: false, code: "ISSUE_CLOSED" });
      expect(github.mutations()).toHaveLength(0);
    });

    it("on an issue already delegated syncs instead of assigning again", async () => {
      const { service, github, world, checkout } = setup();
      await service.delegate(42, { projectId: "P1" });
      world.prs = [{ number: 7, state: "OPEN", isDraft: false }];

      const result = await service.delegate(42, { projectId: "P1" });

      expect(result).toMatchObject({
        ok: true,
        alreadyDelegated: true,
        assigned: false,
        sync: { applied: expect.arrayContaining(["submitted_for_review"]) },
      });
      expect(github.mutations()).toHaveLength(1);
      expect(checkout.checkoutTask).toHaveBeenCalledTimes(1);
    });
  });

  describe("status", () => {
    async function statusOf(world: Partial<World>, delegated = true) {
      const ctx = setup({ ...world });
      if (delegated) await ctx.service.delegate(42, { projectId: "P1" });
      const result = await ctx.service.status(42);
      if (!result.ok) throw new Error(result.message);
      return { ...ctx, status: result.status };
    }

    it("is not_delegated for an issue nobody handed to Copilot", async () => {
      const { status } = await statusOf({}, false);
      expect(status).toMatchObject({ phase: "not_delegated", claimed: false });
    });

    it("is assigned until Copilot opens a pull request", async () => {
      const { status } = await statusOf({});
      expect(status).toMatchObject({ phase: "assigned", claimed: true, assignedToCopilot: true });
      expect(status.pendingTransition).toBeUndefined();
    });

    it("treats a draft PR as work in progress and a ready PR as review-ready", async () => {
      const draft = await statusOf({ prs: [{ number: 7, state: "OPEN", isDraft: true }] });
      expect(draft.status).toMatchObject({
        phase: "working",
        pullRequest: { number: 7, state: "open", isDraft: true, branch: "copilot/fix-7" },
      });
      expect(draft.status.pendingTransition).toBeUndefined();

      const ready = await statusOf({ prs: [{ number: 7, state: "OPEN", isDraft: false }] });
      expect(ready.status).toMatchObject({
        phase: "ready_for_review",
        pendingTransition: "submit_for_review",
      });
    });

    it("maps a merged PR to complete and a PR closed unmerged to release", async () => {
      const merged = await statusOf({ prs: [{ number: 7, state: "MERGED" }] });
      expect(merged.status).toMatchObject({
        phase: "merged",
        pullRequest: { state: "merged" },
        pendingTransition: "complete",
      });

      const closed = await statusOf({ prs: [{ number: 7, state: "CLOSED" }] });
      expect(closed.status).toMatchObject({
        phase: "closed",
        pullRequest: { state: "closed" },
        pendingTransition: "release",
      });
    });

    it("ignores pull requests a human opened against the issue and follows Copilot's newest one", async () => {
      const { status } = await statusOf({
        prs: [
          { number: 5, state: "CLOSED", author: "copilot-swe-agent" },
          { number: 6, state: "OPEN", isDraft: true, author: "octocat" },
          { number: 8, state: "OPEN", isDraft: true, author: "copilot-swe-agent" },
        ],
      });
      expect(status.pullRequest?.number).toBe(8);
      expect(status.phase).toBe("working");
    });

    it("is read-only: it moves no task and records no work product", async () => {
      const { service, checkout, workProducts } = setup({
        prs: [{ number: 7, state: "MERGED" }],
      });
      await service.delegate(42, { projectId: "P1" });

      await service.status(42);

      expect(checkout.completeTask).not.toHaveBeenCalled();
      expect(checkout.releaseTask).not.toHaveBeenCalled();
      expect(checkout.submitForReview).not.toHaveBeenCalled();
      expect(workProducts.submitWorkProduct).not.toHaveBeenCalled();
    });
  });

  describe("sync", () => {
    let ctx: ReturnType<typeof setup>;

    beforeEach(async () => {
      ctx = setup();
      await ctx.service.delegate(42, { projectId: "P1" });
    });

    it("records the PR once as a work product and submits a ready PR for review exactly once", async () => {
      ctx.world.prs = [{ number: 7, state: "OPEN", isDraft: false, title: "Fix login" }];

      const first = await ctx.service.sync(42);
      const second = await ctx.service.sync(42);

      expect(first).toMatchObject({
        ok: true,
        applied: ["work_product_recorded", "submitted_for_review"],
      });
      expect(second).toMatchObject({ ok: true, applied: [] });
      expect(ctx.products).toHaveLength(1);
      expect(ctx.products[0]).toMatchObject({
        agentId: "copilot-42",
        taskId: "42",
        prNumber: 7,
        branch: "copilot/fix-7",
        prUrl: "https://github.com/o/r/pull/7",
      });
      expect(ctx.checkout.submitForReview).toHaveBeenCalledTimes(1);
      expect(agent42(ctx.store)?.status).toBe("needs_review");
    });

    it("keeps working on a draft PR: recorded, task untouched", async () => {
      ctx.world.prs = [{ number: 7, state: "OPEN", isDraft: true }];

      const result = await ctx.service.sync(42);

      expect(result).toMatchObject({ ok: true, applied: ["work_product_recorded"] });
      expect(ctx.checkout.submitForReview).not.toHaveBeenCalled();
      expect(agent42(ctx.store)?.currentTaskId).toBe("42");
    });

    it("warns in the result when the synthetic agent cannot be removed after the task completed", async () => {
      ctx.world.prs = [{ number: 7, state: "MERGED", title: "Fix login" }];
      ctx.store.removeAgent.mockRejectedValueOnce(new Error("registry write lost the race"));

      const result = await ctx.service.sync(42);

      expect(result).toMatchObject({ ok: true, applied: ["work_product_recorded", "completed"] });
      expect(result.ok && result.failures).toEqual([
        {
          target: "remove synthetic agent copilot-42",
          reason: expect.stringContaining("registry write lost the race"),
        },
      ]);
      expect(agent42(ctx.store)).toBeDefined();
    });

    it("completes the task when the PR is merged and retires the synthetic agent", async () => {
      ctx.world.prs = [{ number: 7, state: "MERGED", title: "Fix login" }];

      const result = await ctx.service.sync(42);

      expect(result).toMatchObject({ ok: true, applied: ["work_product_recorded", "completed"] });
      expect(ctx.checkout.completeTask).toHaveBeenCalledWith(
        "copilot-42",
        "42",
        expect.stringContaining("#7"),
        { prNumber: 7, autoCheckoutNext: false, reviewedByMerge: true }
      );
      expect(agent42(ctx.store)).toBeUndefined();
    });

    it("returns the task to the pool when the PR is closed without merging", async () => {
      ctx.world.prs = [{ number: 7, state: "CLOSED" }];

      const result = await ctx.service.sync(42);

      expect(result).toMatchObject({ ok: true, applied: expect.arrayContaining(["released"]) });
      expect(ctx.checkout.releaseTask).toHaveBeenCalledWith(
        "copilot-42",
        "42",
        expect.stringContaining("closed without merging")
      );
      expect(ctx.checkout.completeTask).not.toHaveBeenCalled();
      expect(agent42(ctx.store)).toBeUndefined();
    });

    it("a submission withdrawn through the dead-submission path is already released: no second release (8s6.63)", async () => {
      ctx.world.prs = [{ number: 7, state: "CLOSED" }];
      await ctx.store.updateAgent("copilot-42", (a) => ({ ...a, status: "needs_review" }));
      // Withdrawing a submission whose PR is dead releases the task itself.
      ctx.checkout.withdrawSubmission.mockImplementationOnce(async (_taskId, agentId) => {
        await ctx.store.updateAgent(agentId, (a) => ({
          ...a,
          currentTaskId: undefined,
          status: "idle",
        }));
        return { success: true, message: "dead submission released" };
      });

      const result = await ctx.service.sync(42);

      expect(result).toMatchObject({ ok: true, applied: expect.arrayContaining(["released"]) });
      expect(result.ok && result.failures).toEqual([]);
      expect(ctx.checkout.releaseTask).not.toHaveBeenCalled();
      expect(agent42(ctx.store)).toBeUndefined();
    });

    it("never reports success for a failed completion: the claim stays so the next sync retries", async () => {
      ctx.world.prs = [{ number: 7, state: "MERGED" }];
      ctx.checkout.completeTask.mockResolvedValueOnce({
        success: false,
        message: "issue could not be closed",
      });

      const result = await ctx.service.sync(42);

      expect(result.ok && result.applied).not.toContain("completed");
      expect(result.ok && result.failures).toEqual([
        { target: "complete #42", reason: "issue could not be closed" },
      ]);
      expect(agent42(ctx.store)?.currentTaskId).toBe("42");

      const retry = await ctx.service.sync(42);
      expect(retry).toMatchObject({ ok: true, applied: ["completed"] });
      expect(agent42(ctx.store)).toBeUndefined();
    });

    it("does nothing for an issue Copilot has no claim on", async () => {
      const fresh = setup({ prs: [{ number: 7, state: "MERGED" }] });

      const result = await fresh.service.sync(42);

      expect(result).toMatchObject({ ok: true, applied: [] });
      expect(fresh.checkout.completeTask).not.toHaveBeenCalled();
      expect(fresh.products).toHaveLength(0);
    });
  });
});

describe("CopilotWorkerService over the real claim lifecycle", () => {
  function realWorld(prs: PrFixture[]) {
    const ctx = setup({ prs });
    const github = new FakeGitHub();
    const board = new BoardFake();
    board.addIssue({ number: 42, items: [{ id: "item-42", projectId: "P1" }] });
    const factory = board.factory(github);
    vi.mocked(factory.getOctokit).mockReturnValue({
      rest: {
        ...github.rest,
        issues: {
          ...github.rest.issues,
          update: vi.fn(async () => ({ data: {} })),
          get: vi.fn(async () => ({ data: { state: "open" } })),
          createComment: vi.fn(async () => ({ data: {} })),
        },
      },
    } as never);
    const checkout = new TaskCheckoutService(
      factory,
      ctx.store as unknown as AgentStore,
      undefined,
      undefined,
      undefined,
      { ensure: vi.fn(async () => undefined) } as unknown as AgentFieldProvisioner,
      {
        get: async () => {
          const policy = defaultOpsPolicyDocument(new Date());
          return { ...policy, workLoop: { ...policy.workLoop, requireLinkedPr: false } };
        },
      }
    );
    const service = new CopilotWorkerService({
      factory: ctx.github as never,
      store: ctx.store as never,
      checkout,
      workProducts: ctx.workProducts as never,
      enabled: true,
      now: () => new Date("2026-02-01T00:00:00Z"),
    });
    return { ...ctx, board, checkout, service };
  }

  it("a submitted Copilot task whose PR closes unmerged returns to the pool", async () => {
    const w = realWorld([{ number: 7, state: "OPEN" }]);
    await w.store.createAgent({
      id: copilotAgentId(42),
      name: "GitHub Copilot (#42)",
      role: "engineer",
      runtime: "custom",
      capabilities: [],
      status: "idle",
      registeredAt: "2026-01-01T00:00:00Z",
      lastHeartbeat: new Date().toISOString(),
    });
    expect(
      (await w.checkout.checkoutTask(copilotAgentId(42), { projectId: "P1", issueNumber: 42 }))
        .success
    ).toBe(true);
    const submitted = await w.service.sync(42);
    expect(submitted).toMatchObject({
      ok: true,
      applied: expect.arrayContaining(["submitted_for_review"]),
    });
    expect(agent42(w.store)?.status).toBe("needs_review");

    w.world.prs = [{ number: 7, state: "CLOSED" }];
    const closed = await w.service.sync(42);

    expect(closed).toMatchObject({
      ok: true,
      applied: expect.arrayContaining(["released"]),
      failures: [],
    });
    expect(w.board.field("item-42", "agent_status")).toBe("unclaimed");
    expect(agent42(w.store)).toBeUndefined();
  });

  it("records no work product for a PR that was closed without merging", async () => {
    const w = setup({ prs: [{ number: 7, state: "CLOSED" }] });
    await w.store.createAgent({
      id: copilotAgentId(42),
      name: "c",
      role: "engineer",
      runtime: "custom",
      capabilities: [],
      status: "working",
      currentTaskId: "42",
      registeredAt: "2026-01-01T00:00:00Z",
    });

    const result = await w.service.sync(42);

    expect(w.workProducts.submitWorkProduct).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, failures: [] });
  });
});
