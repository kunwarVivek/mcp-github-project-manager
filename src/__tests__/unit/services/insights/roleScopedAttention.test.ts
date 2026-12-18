import { describe, expect, it } from "vitest";
import type { ProjectSnapshot } from "../../../../domain/insights/snapshot";
import { emptyInsightState } from "../../../../domain/insights/state";
import type { InsightStateDocument } from "../../../../domain/insights/types";
import {
  InsightService,
  type InsightStatePort,
} from "../../../../services/insights/InsightService";
import { agent, ago, DAY, healthySnapshot, item, MIN, NOW, pr } from "./snapshotFixture";

class MemoryState implements InsightStatePort {
  doc: InsightStateDocument = emptyInsightState(NOW);
  writes = 0;
  async read(_projectId: string): Promise<InsightStateDocument> {
    return structuredClone(this.doc);
  }
  async update(
    _projectId: string,
    mutator: (fresh: InsightStateDocument) => InsightStateDocument
  ): Promise<InsightStateDocument> {
    const next = mutator(structuredClone(this.doc));
    if (JSON.stringify(next) !== JSON.stringify(this.doc)) {
      this.doc = next;
      this.writes++;
    }
    return next;
  }
}

function setup(snapshot: ProjectSnapshot) {
  const state = new MemoryState();
  const service = new InsightService({
    snapshots: { take: async () => snapshot },
    state,
    now: () => NOW,
  });
  return { state, service };
}

/** #470 is rejected 3 times: addressed to pm, em and orchestrator. */
function rejectionLoop(): ProjectSnapshot {
  const base = healthySnapshot();
  return { ...base, items: [...base.items, item({ number: 470, rejectionCount: 3 })] };
}
const LOOP_ID = "rejection_loop:issue:#470";
const P = "PVT_1";

describe("ack and snooze belong to the role that made them", () => {
  it("a PM ack leaves the insight in the orchestrator digest and in the push feed", async () => {
    const { service } = setup(rejectionLoop());
    const ack = await service.ack({ projectId: P, insightId: LOOP_ID, role: "pm", by: "pam" });
    expect(ack.ok).toBe(true);

    for (let i = 0; i < 2; i++) {
      // a second read must not forget it either (reconciliation keeps live acks)
      expect((await service.list({ projectId: P, role: "pm" })).items).toEqual([]);
    }
    const orchestrator = await service.list({ projectId: P, role: "orchestrator" });
    expect(orchestrator.items.map((i) => i.id)).toEqual([LOOP_ID]);
    expect(orchestrator.items[0]?.ack).toBeUndefined();
    expect((await service.listAll(P)).map((i) => i.id)).toEqual([LOOP_ID]);
    expect((await service.list({ projectId: P, role: "pm" })).suppressed.count).toBe(1);
  });

  it("each role keeps its own ack", async () => {
    const { service } = setup(rejectionLoop());
    await service.ack({ projectId: P, insightId: LOOP_ID, role: "pm", by: "pam" });
    await service.ack({ projectId: P, insightId: LOOP_ID, role: "orchestrator", by: "olga" });
    expect((await service.list({ projectId: P, role: "pm" })).items).toEqual([]);
    expect((await service.list({ projectId: P, role: "orchestrator" })).items).toEqual([]);
    expect((await service.list({ projectId: P, role: "em" })).items).toHaveLength(1);
  });

  it("an ack written before roles existed still hides the insight from every role", async () => {
    const { service, state } = setup(rejectionLoop());
    const listed = (await service.list({ projectId: P, role: "pm" })).items[0];
    state.doc.acks[LOOP_ID] = {
      insightId: LOOP_ID,
      by: "old",
      at: NOW.toISOString(),
      scoreAtAck: listed?.score ?? 0,
    };
    for (const role of ["pm", "em", "orchestrator"] as const) {
      expect((await service.list({ projectId: P, role })).items, role).toEqual([]);
    }
    expect(await service.listAll(P)).toEqual([]);
  });

  it("refuses an ack from a role the insight is not addressed to, writing nothing", async () => {
    const { service, state } = setup(rejectionLoop());
    const out = await service.ack({ projectId: P, insightId: LOOP_ID, role: "worker", by: "w" });
    expect(out).toMatchObject({ ok: false, code: "INSIGHT_NOT_FOR_ROLE" });
    expect(state.writes).toBe(0);
  });

  it("unsnooze with a role frees that role only; without a role it frees every role", async () => {
    const { service } = setup(rejectionLoop());
    const until = new Date(NOW.getTime() + DAY).toISOString();
    await service.snooze({ projectId: P, insightId: LOOP_ID, role: "pm", by: "pam", until });
    await service.snooze({ projectId: P, insightId: LOOP_ID, role: "em", by: "eve", until });

    await service.unsnooze({ projectId: "PVT_1", insightId: LOOP_ID, role: "pm" });
    expect((await service.list({ projectId: P, role: "pm" })).items).toHaveLength(1);
    expect((await service.list({ projectId: P, role: "em" })).items).toEqual([]);

    await service.unsnooze({ projectId: "PVT_1", insightId: LOOP_ID });
    expect((await service.list({ projectId: P, role: "em" })).items).toHaveLength(1);
  });
});

describe("a worker's attention is about that worker", () => {
  function twoWorkers(): ProjectSnapshot {
    const base = healthySnapshot();
    return {
      ...base,
      agents: [
        agent({
          id: "w1",
          role: "engineer",
          lastHeartbeat: ago(2 * MIN),
          currentTaskId: "601",
          budget: { used: 900, total: 1000, warningFraction: 0.8, ownerId: "w1" },
        }),
        // a subagent draws on its root's budget
        agent({
          id: "w1-sub",
          role: "engineer",
          parentId: "w1",
          lastHeartbeat: ago(2 * MIN),
          budget: { used: 900, total: 1000, warningFraction: 0.8, ownerId: "w1" },
        }),
        agent({ id: "w2", role: "engineer", lastHeartbeat: ago(2 * MIN), currentTaskId: "602" }),
      ],
      items: [
        ...base.items,
        item({ number: 601, status: "In Progress", claimedBy: "w1", heartbeat: ago(MIN) }),
        item({ number: 602, status: "In Progress", claimedBy: "w2", heartbeat: ago(MIN) }),
      ],
      pullRequests: [
        pr({ number: 71, ciState: "failure", linkedIssueNumbers: [601] }),
        pr({ number: 72, ciState: "failure", linkedIssueNumbers: [602] }),
      ],
    };
  }

  it("returns only the insights that name the calling worker", async () => {
    const { service } = setup(twoWorkers());
    const w2 = await service.list({ projectId: P, role: "worker", agentId: "w2" });
    expect(w2.items.map((i) => i.subject.ref)).toEqual(["#72"]);
    const w1 = await service.list({ projectId: P, role: "worker", agentId: "w1" });
    // w1's own budget warning (subject: the agent w1) belongs to w1 as much as its PR does.
    expect(w1.items.map((i) => i.subject.ref).sort()).toEqual(["#71", "w1"]);
  });

  it("budget_burn_risk warns the worker with a call its preset can send, and the orchestrator with the budget calls", async () => {
    // A worker preset lists no agent_manage: the worker reads its remaining budget in get_my_state.
    const { service } = setup(twoWorkers());
    const w1 = await service.list({ projectId: P, role: "worker", agentId: "w1" });
    const burn = w1.items.find((i) => i.type === "budget_burn_risk");
    expect(burn?.next.map((n) => `${n.tool}.${String(n.args.action)}`)).toEqual([
      "agent_work.get_my_state",
    ]);
    expect(burn).not.toHaveProperty("nextByRole");
    const orchestrator = await service.list({ projectId: P, role: "orchestrator" });
    const raised = orchestrator.items.find((i) => i.type === "budget_burn_risk");
    expect(raised?.next.map((n) => `${n.tool}.${String(n.args.action)}`)).toEqual([
      "agent_manage.get_budget",
      "agent_manage.set_budget",
    ]);
  });

  it("without an agentId the worker digest stays project-wide", async () => {
    const { service } = setup(twoWorkers());
    const all = await service.list({ projectId: P, role: "worker" });
    expect(all.items.map((i) => i.subject.ref)).toEqual(expect.arrayContaining(["#71", "#72"]));
  });
});

describe("reviewer attention", () => {
  it("a task just submitted for review reaches the reviewer digest at once, with the reviewer's calls", async () => {
    const base = healthySnapshot();
    const snap: ProjectSnapshot = {
      ...base,
      agents: [...base.agents, agent({ id: "rev1", role: "reviewer", status: "idle" })],
      items: [
        ...base.items,
        item({
          number: 700,
          status: "Review",
          reviewState: "awaiting_review",
          claimedBy: "a1",
          updatedAt: ago(30 * MIN),
        }),
      ],
    };
    const { service } = setup(snap);
    const digest = await service.list({ projectId: P, role: "reviewer" });
    const pending = digest.items.find((i) => i.type === "review_pending");
    expect(pending).toBeDefined();
    expect(pending?.next.map((n) => n.args)).toEqual([
      { action: "checkout_task", agentId: "rev1", projectId: P, reviewQueue: true },
      { action: "validate_work_product", taskId: "700" },
      { action: "approve_task", reviewerId: "rev1", taskId: "700" },
    ]);
    // and nobody else is told to review
    expect(
      (await service.list({ projectId: P, role: "pm" })).items.some(
        (i) => i.type === "review_pending"
      )
    ).toBe(false);
  });
});

describe("prd_unplanned", () => {
  const prd = (createdDaysAgo: number, subIssueCount = 0, referencingIssueCount = 0) => ({
    number: 90,
    title: "Checkout PRD",
    url: "https://github.com/o/r/issues/90",
    createdAt: ago(createdDaysAgo * DAY),
    subIssueCount,
    referencingIssueCount,
  });

  it("raises for the PM, with the call that plans it, once the PRD is older than the threshold", async () => {
    const { service } = setup({ ...healthySnapshot(), prds: [prd(5)] });
    const [insight] = (await service.list({ projectId: P, role: "pm" })).items;
    expect(insight?.type).toBe("prd_unplanned");
    expect(insight?.next[0]).toMatchObject({
      tool: "ai_generate",
      args: { action: "generate_tasks", prd: "90" },
    });
  });

  it("stays silent for a fresh PRD, and once tasks hang under it or name it as 'Part of PRD #N'", async () => {
    for (const prds of [[prd(1)], [prd(9, 3)], [prd(9, 0, 2)]]) {
      const { service } = setup({ ...healthySnapshot(), prds });
      expect((await service.list({ projectId: P, role: "pm" })).items).toEqual([]);
    }
    const planned: ProjectSnapshot = {
      ...healthySnapshot(),
      prds: [prd(9)],
      items: [...healthySnapshot().items, item({ number: 91, parentNumber: 90 })],
    };
    const { service } = setup(planned);
    expect((await service.list({ projectId: P, role: "pm" })).items).toEqual([]);
  });

  it("does not treat an unrelated ai-generated item as planning the PRD", async () => {
    const { service } = setup({
      ...healthySnapshot(),
      prds: [prd(9)],
      items: [...healthySnapshot().items, item({ number: 92, labels: ["ai-generated"] })],
    });
    const items = (await service.list({ projectId: P, role: "pm" })).items;
    expect(items.map((i) => i.type)).toEqual(["prd_unplanned"]);
  });
});
