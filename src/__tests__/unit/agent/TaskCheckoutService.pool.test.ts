import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import { AgentStore } from "../../../infrastructure/agent/AgentStore";
import { clearItemHeartbeatTargets } from "../../../infrastructure/agent/ItemHeartbeatStore";
import { AgentAssignmentService } from "../../../services/agent/AgentAssignmentService";
import { AgentBudgetService } from "../../../services/agent/AgentBudgetService";
import type { AgentFieldProvisioner } from "../../../services/agent/AgentFieldProvisioner";
import { clearPoolPageGuesses } from "../../../services/agent/ClaimPool";
import { TaskCheckoutService } from "../../../services/agent/TaskCheckoutService";
import { BoardFake, type BoardIssueSeed } from "../../helpers/BoardFake";
import { FakeGitHub } from "../../helpers/FakeGitHub";

/**
 * What a worker is offered by checkout and smart_assign: the open items of the
 * named project, and only claimable work (an epic or PRD is a container).
 */

const PROJECT = "P1";
const instantly = async (): Promise<void> => {};

const worker = (id: string): Agent => ({
  id,
  name: `agent-${id}`,
  role: "engineer",
  runtime: "claude-code",
  capabilities: ["typescript"],
  status: "idle",
  registeredAt: "2026-01-01T00:00:00Z",
  lastHeartbeat: new Date().toISOString(),
});

const onProject = (number: number, over: Partial<BoardIssueSeed> = {}): BoardIssueSeed => ({
  number,
  items: [{ id: `item-${number}`, projectId: PROJECT }],
  ...over,
});

function world(agents: Agent[], issues: BoardIssueSeed[]) {
  const github = new FakeGitHub();
  github.seedRegistry(agents);
  const board = new BoardFake();
  for (const seed of issues) board.addIssue(seed);
  const factory = board.factory(github);
  const store = new AgentStore(factory, { sleep: instantly });
  const service = new TaskCheckoutService(factory, store, undefined, undefined, undefined, {
    ensure: vi.fn(async () => undefined),
  } as unknown as AgentFieldProvisioner);
  return { board, factory, store, service };
}

describe("checkout claim pool", () => {
  beforeEach(() => {
    clearItemHeartbeatTargets();
  });

  it("offers the project's task, never an older open issue that is not on the project", async () => {
    // #53 is the oldest open issue of the repository and carries no priority: it used to win.
    const w = world(
      [worker("a")],
      [
        { number: 53, createdAt: "2026-01-01T00:00:00Z", items: [] },
        onProject(60, { createdAt: "2026-12-01T00:00:00Z", labels: ["priority:high"] }),
      ]
    );

    const result = await w.service.checkoutTask("a", { projectId: PROJECT });

    expect(result).toMatchObject({ success: true, issueNumber: 60 });
  });

  it("refuses a direct assignment of an issue that is not on the project", async () => {
    const w = world([worker("a")], [{ number: 53, items: [] }, onProject(60)]);

    const result = await w.service.checkoutTask("a", { projectId: PROJECT, issueNumber: 53 });

    expect(result).toMatchObject({ success: false, code: "ISSUE_NOT_IN_PROJECT" });
  });

  it("never hands out an epic or an issue with open sub-issues; its tasks are claimed instead", async () => {
    const w = world(
      [worker("a"), worker("b"), worker("c")],
      [
        onProject(10, { issueType: "Epic", labels: ["priority:high"] }),
        onProject(11, { openSubIssues: 2, labels: ["priority:high"] }),
        onProject(12, { labels: ["priority:low"] }),
        onProject(13, { labels: ["priority:low"] }),
      ]
    );

    const first = await w.service.checkoutTask("a", { projectId: PROJECT });
    const second = await w.service.checkoutTask("b", { projectId: PROJECT });
    const third = await w.service.checkoutTask("c", { projectId: PROJECT });

    expect([first.issueNumber, second.issueNumber].sort()).toEqual([12, 13]);
    expect(third).toMatchObject({ success: false, code: "NO_TASK_AVAILABLE" });
  });

  it("treats the PRD type and the prd label as containers too", async () => {
    const w = world(
      [worker("a")],
      [onProject(20, { issueType: "PRD" }), onProject(21, { labels: ["prd"] }), onProject(22)]
    );

    const result = await w.service.checkoutTask("a", { projectId: PROJECT });

    expect(result).toMatchObject({ success: true, issueNumber: 22 });
  });

  it("refuses a direct assignment of an epic and says to claim a sub-issue", async () => {
    const w = world([worker("a")], [onProject(10, { issueType: "Epic" })]);

    const result = await w.service.checkoutTask("a", { projectId: PROJECT, issueNumber: 10 });

    expect(result).toMatchObject({ success: false, code: "TASK_NOT_CLAIMABLE" });
    expect(result.message).toMatch(/sub-issue/);
  });

  it("tells a reviewer an empty review queue is empty, not that no task is unclaimed", async () => {
    const w = world([worker("rev")], [onProject(1)]);

    const result = await w.service.checkoutTask("rev", { projectId: PROJECT, reviewQueue: true });

    expect(result).toMatchObject({ success: false, code: "NO_TASK_AVAILABLE" });
    expect(result.message).toMatch(/awaiting review/);
  });
});

describe("a claim for labels", () => {
  const FILTER = 'label:"probe"';
  const probe = { projectId: PROJECT, labels: ["probe"] };

  beforeEach(() => {
    clearItemHeartbeatTargets();
    clearPoolPageGuesses();
  });

  it("claims from the labelled items GitHub's project filter selects, in one filtered read", async () => {
    const w = world(
      [worker("a")],
      [onProject(1), onProject(2, { labels: ["probe"] }), onProject(3)]
    );

    const result = await w.service.checkoutTask("a", probe);

    expect(result).toMatchObject({ success: true, issueNumber: 2 });
    expect(w.board.poolFilters).toEqual([FILTER]);
  });

  it("is offered the tasks with ANY of the labels, and nothing with none of them", async () => {
    const w = world(
      [worker("a"), worker("b"), worker("c")],
      [
        onProject(1, { labels: ["frontend"] }),
        onProject(2, { labels: ["backend"] }),
        onProject(3, { labels: ["docs"] }),
      ]
    );
    const labels = ["frontend", "backend"];

    const first = await w.service.checkoutTask("a", { projectId: PROJECT, labels });
    const second = await w.service.checkoutTask("b", { projectId: PROJECT, labels });
    const third = await w.service.checkoutTask("c", { projectId: PROJECT, labels });

    expect([first.issueNumber, second.issueNumber].sort()).toEqual([1, 2]);
    expect(third).toMatchObject({ success: false, code: "NO_TASK_AVAILABLE" });
    expect(w.board.field("item-3", "agent_claimed_by")).toBeUndefined();
    // The first two found their task in the filtered read; the third found none and read the board.
    const any = 'label:"frontend","backend"';
    expect(w.board.poolFilters).toEqual([any, any, any, undefined]);
  });

  it("still claims by a label with a quote in it, from a read of the whole board", async () => {
    const label = 'say "hi"';
    const w = world([worker("a")], [onProject(1), onProject(2, { labels: [label] })]);

    const result = await w.service.checkoutTask("a", { projectId: PROJECT, labels: [label] });

    expect(result).toMatchObject({ success: true, issueNumber: 2 });
    expect(w.board.poolFilters).toEqual([undefined]);
  });

  it("never claims a task whose label was removed a moment ago, which the index still selects", async () => {
    const w = world([worker("a")], [onProject(1, { labels: ["probe"] })]);
    w.board.freezeSearchIndex();
    w.board.setLabels(1, []);

    const result = await w.service.checkoutTask("a", probe);

    expect(result).toMatchObject({ success: false, code: "NO_TASK_AVAILABLE" });
    expect(w.board.field("item-1", "agent_claimed_by")).toBeUndefined();
  });

  it("never claims an issue closed a moment ago, and claims the next labelled one", async () => {
    const w = world(
      [worker("a")],
      [onProject(1, { labels: ["probe"] }), onProject(2, { labels: ["probe"] })]
    );
    w.board.freezeSearchIndex();
    w.board.closeIssue(1);

    const result = await w.service.checkoutTask("a", probe);

    expect(result).toMatchObject({ success: true, issueNumber: 2 });
    expect(w.board.field("item-1", "agent_claimed_by")).toBeUndefined();
  });

  it("claims a task the index has not caught up with instead of reporting that there is none", async () => {
    const w = world([worker("a")], [onProject(1), onProject(2)]);
    w.board.freezeSearchIndex();
    // Labelled a moment ago: the filter does not select it yet.
    w.board.setLabels(2, ["probe"]);

    const result = await w.service.checkoutTask("a", probe);

    expect(result).toMatchObject({ success: true, issueNumber: 2 });
    expect(w.board.poolFilters).toEqual([FILTER, undefined]);
  });

  it("reads the whole board before reporting no task when the registry holds back what the filter selected", async () => {
    const w = world(
      [worker("a"), worker("b")],
      [onProject(1, { labels: ["probe"] }), onProject(2)]
    );
    // b holds #1 in the registry while the board still shows it free: the projection lags the claim.
    await w.service.checkoutTask("b", probe);
    w.board.setField("item-1", "agent_claimed_by", "");
    w.board.setField("item-1", "agent_status", "unclaimed");
    // #2 was labelled a moment ago: the filter does not select it yet.
    w.board.freezeSearchIndex();
    w.board.setLabels(2, ["probe"]);

    const result = await w.service.checkoutTask("a", probe);

    expect(result).toMatchObject({ success: true, issueNumber: 2 });
    expect(w.board.poolFilters).toEqual([FILTER, FILTER, undefined]);
  });

  it("does not claim a labelled task that depends on an open issue the filter did not select", async () => {
    const w = world(
      [worker("a")],
      [onProject(1), onProject(2, { labels: ["probe"], body: "Depends on #1" })]
    );

    const result = await w.service.checkoutTask("a", probe);

    expect(result).toMatchObject({ success: false, code: "NO_TASK_AVAILABLE" });
    expect(w.board.field("item-2", "agent_claimed_by")).toBeUndefined();
  });

  it("claims the dependency first when both are labelled", async () => {
    const w = world(
      [worker("a")],
      [
        onProject(1, { labels: ["probe"] }),
        onProject(2, { labels: ["probe"], body: "Depends on #1" }),
      ]
    );

    const result = await w.service.checkoutTask("a", probe);

    expect(result).toMatchObject({ success: true, issueNumber: 1 });
    expect(w.board.poolFilters).toEqual([FILTER]);
  });
});

describe("smart_assign ready work", () => {
  beforeEach(() => {
    clearItemHeartbeatTargets();
  });

  it("does not assign an epic or a PRD and reports them as containers", async () => {
    const w = world(
      [worker("a")],
      [
        onProject(10, { issueType: "Epic", labels: ["typescript"] }),
        onProject(11, { issueType: "PRD", labels: ["typescript"] }),
        onProject(12, { openSubIssues: 1, labels: ["typescript"] }),
        onProject(13, { labels: ["typescript"] }),
      ]
    );
    const assignment = new AgentAssignmentService(
      w.factory,
      w.store,
      new AgentBudgetService(w.store),
      w.service
    );

    const result = await assignment.smartAssign({ projectId: PROJECT, dryRun: true });

    expect(result.assignments.map((a) => a.issueNumber)).toEqual([13]);
    expect(result.skippedIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ issueNumber: 10, reason: "container" }),
        expect.objectContaining({ issueNumber: 11, reason: "container" }),
        expect.objectContaining({ issueNumber: 12, reason: "container" }),
      ])
    );
  });
});
