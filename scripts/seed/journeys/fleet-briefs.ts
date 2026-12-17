import type { Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { need } from "../state";
import {
  type AgentHandle,
  act,
  addToProject,
  arr,
  createIssue,
  ensureLabel,
  int,
  listAll,
  rec,
  registerAgent,
  str,
  type TaskFixture,
  teardown,
} from "./support";
import {
  brief,
  caveatsOf,
  expectEnvelope,
  expectSendable,
  numbersOf,
  pollBrief,
} from "./support-briefs";

const JOURNEY = "fleet-briefs";
const PRIORITY_RANK: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3, unprioritized: 99 };
/**
 * Points of the chain the critical-path decision stages (root, middle, leaf). The brief weighs a
 * chain by points, so this must outweigh every other chain on the board: the work breakdown's
 * heaviest blocked-by chain is 11 points (8 + 1 + 2), its others are lighter.
 */
const CHAIN_POINTS = [13, 8, 5] as const;

interface DemandRow {
  priority: string;
  readyCount: number;
}

function demandOf(b: Json): DemandRow[] {
  return arr(b.demand, "demand").map((row, i) => {
    const d = rec(row, `demand[${i}]`);
    return {
      priority: str(d.priority, "demand.priority"),
      readyCount: int(d.readyCount, "demand.readyCount"),
    };
  });
}

function readyUnprioritized(b: Json): number {
  return demandOf(b).find((d) => d.priority === "unprioritized")?.readyCount ?? 0;
}

function idleIds(b: Json): string[] {
  return arr(b.supply, "supply").flatMap((s, i) =>
    arr(rec(s, `supply[${i}]`).agentIds, `supply[${i}].agentIds`).map(String)
  );
}

/**
 * Role: orchestrator (and the engineering manager reading over its shoulder). Is there more work
 * than hands, who would take what, who delivered what, which chain of work decides the finish,
 * and where does work wait.
 *
 * Judged against a fleet the journey stages and therefore knows: two idle engineers, three ready
 * unprioritized items, one item blocked by a ready one; then one engineer takes a ready item
 * and is no longer supply. The completed review loop (agents domain) answers the scorecard and
 * bottleneck questions. The critical path is judged against a chain the journey stages itself:
 * the agents domain consumes the work breakdown's blocked chain (it closes the first two links),
 * and the brief weighs a chain by points, so that chain is neither live nor the heaviest.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "orchestrator",
  needsDomains: ["preflight", "labels-milestones", "project", "work-breakdown", "agents"],
  // Supply, demand and the claim pool are fleet-wide figures judged as before/after deltas.
  serial: true,
  tiers: ["full"],
  estimatePoints: 220,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const completed = need(ctx.shared, "agents.completedTasks");
    const engineers = [need(ctx.shared, "agents.engineerA"), need(ctx.shared, "agents.engineerB")];
    const agents: AgentHandle[] = [];
    const issues: number[] = [];
    const held: { agentId: string; taskId: string }[] = [];
    const label = `journey:${JOURNEY}-${ctx.runId}`;

    let ready: number[] = [];
    let blocked = 0;
    let holdTarget = 0;
    let baseDemand = 0;

    try {
      const staged = await j.step(
        "setup: two idle engineers, three ready unprioritized items and one item blocked by a ready one",
        async () => {
          await ensureLabel(ctx, label, `Seed journey ${JOURNEY}, run ${ctx.runId}`);
          agents.push(
            await registerAgent(ctx, JOURNEY, "idle-a", "engineer"),
            await registerAgent(ctx, JOURNEY, "idle-b", "engineer")
          );
          const before = await pollBrief(
            ctx,
            "capacity lists the new agents",
            "capacity",
            {},
            (x) => agents.every((a) => idleIds(x).includes(a.agentId))
          );
          baseDemand = readyUnprioritized(before);

          const made = [];
          for (const [step, title, labels] of [
            ["r1", "Fleet ready item 1", []],
            ["r2", "Fleet ready item 2", []],
            ["r3", "Fleet ready item 3 (taken later)", [label]],
            ["b1", "Fleet item blocked by ready item 1", []],
          ] as const) {
            made.push(
              await createIssue(ctx, JOURNEY, step, title, `${title}: a fixture of ${JOURNEY}.`, [
                "task",
                ...labels,
              ])
            );
          }
          issues.push(...made.map((m) => m.number));
          await addToProject(ctx, JOURNEY, made);
          const [r1, r2, r3, b1] = made as [
            (typeof made)[number],
            (typeof made)[number],
            (typeof made)[number],
            (typeof made)[number],
          ];
          await act(ctx, "manage_issues", {
            action: "add_blocker",
            issueId: String(b1.number),
            blockingIssueId: String(r1.number),
          });
          ready = [r1.number, r2.number, r3.number];
          blocked = b1.number;
          holdTarget = r3.number;
          return true;
        },
        { critical: true }
      );
      if (!staged) return;
      const [idleA, idleB] = agents as [AgentHandle, AgentHandle];

      await j.step(
        "Decision: is there more work than hands - ready work by priority against idle agents by role, and what to do about it",
        async () => {
          const b = await pollBrief(
            ctx,
            "capacity counts the three ready items",
            "capacity",
            {},
            (x) => readyUnprioritized(x) >= baseDemand + 3
          );
          expectEnvelope(j, b, "capacity", projectId);
          j.equal(
            readyUnprioritized(b),
            baseDemand + 3,
            "three ready items arrived; the blocked one is not ready work"
          );
          const demand = demandOf(b);
          const ranks = demand.map((d) => PRIORITY_RANK[d.priority] ?? 50);
          j.equal(
            ranks,
            [...ranks].sort((a, c) => a - c),
            "demand is listed most urgent priority first"
          );
          for (const d of demand)
            j.expect(d.readyCount >= 1, `a demand row (${d.priority}) holds ready work`);

          const supply = arr(b.supply, "supply").map((s, i) => rec(s, `supply[${i}]`));
          const engineerRow = supply.find((s) => s.role === "engineer");
          j.expect(engineerRow !== undefined, "idle engineers are supply");
          const ids = arr(engineerRow?.agentIds, "engineer.agentIds").map(String);
          for (const a of agents) j.expect(ids.includes(a.agentId), `${a.name} is idle supply`);
          for (const s of supply) {
            j.equal(
              s.idleAgents,
              arr(s.agentIds, "agentIds").length,
              `${String(s.role)}: idleAgents counts its agentIds`
            );
          }
          j.expect(
            caveatsOf(b).some(
              (c) => /capabilit/i.test(c) && /not judged|not in the project snapshot/i.test(c)
            ),
            "capabilities are not part of the snapshot, and the brief says it does not judge label fit"
          );
          j.equal(
            arr(b.unassignable, "unassignable").length,
            0,
            "with idle agents nothing is unassignable"
          );
          for (const gap of arr(b.gaps, "gaps").map(String)) {
            j.expect(
              !/no idle agent/i.test(gap),
              `ready work and idle agents: no "no idle agent" gap, got "${gap}"`
            );
          }
          await expectSendable(ctx, j, b.nextActions, "orchestrator", "capacity");
          const next = arr(b.nextActions, "nextActions").map((n) => rec(n, "next"));
          j.expect(
            next.some(
              (n) =>
                rec(n.args, "args").action === "smart_assign" && rec(n.args, "args").dryRun === true
            ),
            "ready work and idle agents: preview the assignment"
          );
        }
      );

      await j.step(
        "Decision: who gets what - proposals only for ready unclaimed items, one per agent, never the blocked one",
        async () => {
          const supply = await brief(ctx, "capacity");
          const idle = new Set(idleIds(supply));
          const plan = await brief(ctx, "assignment_plan");
          expectEnvelope(j, plan, "assignment_plan", projectId);
          const proposals = arr(plan.proposals, "proposals").map((p, i) =>
            rec(p, `proposals[${i}]`)
          );
          const agentsUsed = proposals.map((p) => String(p.agentId));
          const issuesUsed = proposals.map((p) =>
            int(rec(p.issue, "issue").number, "issue.number")
          );
          j.equal(new Set(agentsUsed).size, agentsUsed.length, "an agent takes at most one task");
          j.equal(new Set(issuesUsed).size, issuesUsed.length, "a task goes to at most one agent");
          for (const p of proposals) {
            j.expect(idle.has(String(p.agentId)), `${String(p.agentId)} is idle supply`);
            j.expect(Number.isFinite(p.score), "a proposal has a score");
            str(p.reason, "proposal.reason");
          }
          j.expect(!issuesUsed.includes(blocked), `blocked #${blocked} is never proposed`);
          // Whatever else the board holds: no proposal waits on a blocker that is still open.
          for (const n of issuesUsed) {
            const { items } = await listAll(ctx, "manage_issues", {
              action: "list_dependencies",
              issueId: String(n),
              dependencyDirection: "blocked_by",
              view: "detail",
            });
            const open = items.filter((d) => d.state !== "CLOSED" && d.state !== "closed");
            j.equal(
              open.length,
              0,
              `#${n} is proposed but waits on ${open.length} open blocker(s)`
            );
          }
          j.expect(proposals.length >= 1, "idle agents and ready work: something is proposed");

          const mine = await brief(ctx, "assignment_plan", { agentIds: [idleA.agentId] });
          const mineProposals = arr(mine.proposals, "proposals").map((p) => rec(p, "proposal"));
          j.equal(mineProposals.length, 1, "one agent asked for: one task");
          j.equal(mineProposals[0]?.agentId, idleA.agentId, "the plan is for that agent only");
          j.expect(
            !numbersOf(
              mineProposals.map((p) => p.issue),
              "issues"
            ).includes(blocked),
            "not the blocked item"
          );
          const scope = arr(plan.nextActions, "nextActions").map((n) => rec(n, "next"));
          j.expect(
            scope.some(
              (n) => rec(n.args, "args").action === "smart_assign" && n.effect === "write"
            ),
            "the plan is applied with smart_assign, which writes"
          );
          // Writes are checked against the spec and the preset, never executed here.
          await expectSendable(ctx, j, plan.nextActions, "orchestrator", "assignment_plan");
        }
      );

      await j.step(
        "Decision: a busy engineer is not supply - one takes a ready item and the plan stops offering it",
        async () => {
          await act(ctx, "agent_work", {
            action: "checkout_task",
            agentId: idleB.agentId,
            projectId,
            labels: [label],
          });
          held.push({ agentId: idleB.agentId, taskId: String(holdTarget) });
          const b = await pollBrief(
            ctx,
            "capacity sees the claim",
            "capacity",
            {},
            (x) => !idleIds(x).includes(idleB.agentId) && readyUnprioritized(x) === baseDemand + 2
          );
          j.equal(readyUnprioritized(b), baseDemand + 2, "a claimed item is no longer ready work");
          j.expect(idleIds(b).includes(idleA.agentId), "the other engineer is still idle");

          const forBusy = await brief(ctx, "assignment_plan", { agentIds: [idleB.agentId] });
          j.equal(
            arr(forBusy.proposals, "proposals").length,
            0,
            "a busy agent is proposed nothing"
          );
          j.expect(
            caveatsOf(forBusy).some((c) => /Nothing to assign/.test(c)),
            "the brief says there is nothing to assign"
          );
          const forIdle = await brief(ctx, "assignment_plan", { agentIds: [idleA.agentId] });
          const picked = numbersOf(
            arr(forIdle.proposals, "proposals").map((p) => rec(p, "proposal").issue),
            "issue"
          );
          j.expect(
            picked.length === 1 && !picked.includes(holdTarget) && !picked.includes(blocked),
            `the idle agent is offered a free item, got ${JSON.stringify(picked)}`
          );
          for (const r of arr(forIdle.rebalance, "rebalance").map((x) => rec(x, "rebalance"))) {
            str(r.reason, "rebalance.reason");
            j.expect(
              typeof r.fromAgentId === "string",
              "a rebalance names the agent it takes work from"
            );
          }
        }
      );

      await j.step(
        "Decision: who delivers - scorecards attribute the closed review loop to the engineers and show nothing for idle agents",
        async () => {
          const b = await brief(ctx, "agent_scorecards", { days: 14 });
          expectEnvelope(j, b, "agent_scorecards", projectId);
          const window = rec(b.window, "window");
          j.equal(window.days, 14, "the window asked for is the window answered");
          const rows = arr(b.agents, "agents").map((a, i) => rec(a, `agents[${i}]`));
          const closedCounts = rows.map((r) => int(r.closed, "closed"));
          j.equal(
            closedCounts,
            [...closedCounts].sort((a, c) => c - a),
            "most closed first"
          );
          const byId = new Map(rows.map((r) => [String(r.agentId), r]));
          for (const a of agents) {
            const row = byId.get(a.agentId);
            j.expect(row !== undefined, `${a.name} has a scorecard`);
            j.equal(row?.closed, 0, `${a.name} closed nothing`);
            j.equal(row?.mergedPrs, 0, "and merged nothing");
            j.expect(
              row?.firstPassRate === undefined,
              "a first-pass rate is not invented without reviewed work"
            );
            j.expect(
              row?.costPerMergedPr === undefined,
              "a cost per merged PR is not invented without a merged PR"
            );
          }
          for (const r of rows) {
            if (r.firstPassRate !== undefined) {
              j.expect(
                Number(r.firstPassRate) >= 0 && Number(r.firstPassRate) <= 1,
                "a first-pass rate is a share"
              );
            }
            j.expect(
              Number(r.tokensUsed) >= 0 && Number(r.reworkCount) >= 0,
              "spend and rework are counts"
            );
          }
          if (completed.length > 0) {
            const delivered = engineers.reduce(
              (n, e) => n + Number(byId.get(e.agentId)?.closed ?? 0),
              0
            );
            j.expect(
              delivered >= 1,
              `${completed.length} task(s) were completed through the review loop; the engineers' scorecards show ${delivered} closed`
            );
          }
          await expectSendable(ctx, j, b.nextActions, "orchestrator", "agent_scorecards");
        }
      );

      const links = await j.step(
        "setup: a chain of three blocked-by links, root blocker first, heavier than anything else on the board",
        async () => {
          const pointsField = need(ctx.shared, "project.fieldIds").Points;
          j.expect(pointsField !== undefined, "the project has no Points field");
          const made = [];
          for (const [step, title] of [
            ["c1", "Fleet chain root"],
            ["c2", "Fleet chain middle"],
            ["c3", "Fleet chain leaf"],
          ] as const) {
            made.push(
              await createIssue(ctx, JOURNEY, step, title, `${title}: a fixture of ${JOURNEY}.`, [
                "task",
              ])
            );
          }
          issues.push(...made.map((m) => m.number));
          const onBoard = await addToProject(ctx, JOURNEY, made);
          const [root, middle, leaf] = onBoard as [TaskFixture, TaskFixture, TaskFixture];
          for (const [fixture, points] of [
            [root, CHAIN_POINTS[0]],
            [middle, CHAIN_POINTS[1]],
            [leaf, CHAIN_POINTS[2]],
          ] as const) {
            await act(ctx, "manage_project", {
              action: "set_field_value",
              projectId,
              itemId: fixture.itemId,
              fieldId: pointsField,
              value: points,
            });
          }
          for (const [blocker, blocked] of [
            [root, middle],
            [middle, leaf],
          ] as const) {
            await act(ctx, "manage_issues", {
              action: "add_blocker",
              issueId: String(blocked.number),
              blockingIssueId: String(blocker.number),
            });
          }
          return [root.number, middle.number, leaf.number] as const;
        }
      );

      await j.step(
        "Decision: what decides the finish - the critical path is the heaviest open blocked-by chain, root blocker first, and a finished link leaves it",
        async () => {
          j.expect(links !== undefined, "the chain was not staged: see the setup step");
          const [root, middle, leaf] = links;
          const b = await pollBrief(
            ctx,
            "critical_path follows the staged chain",
            "critical_path",
            {},
            (x) => JSON.stringify(numbersOf(x.path, "path")) === JSON.stringify(links)
          );
          expectEnvelope(j, b, "critical_path", projectId);
          j.equal(b.unit, "points", "the links are sized, so the path is weighed in points");
          j.equal(
            Number(b.totalEstimate),
            CHAIN_POINTS[0] + CHAIN_POINTS[1] + CHAIN_POINTS[2],
            "the estimate adds up the points of every link"
          );
          j.equal(arr(b.cycles, "cycles").length, 0, "no dependency cycle");
          // The brief names no call for a path: there is nothing to send, and what it sends is sendable.
          await expectSendable(ctx, j, b.nextActions, "orchestrator", "critical_path");

          await act(ctx, "manage_issues", {
            action: "update",
            issueId: String(root),
            status: "closed",
          });
          const rest = await pollBrief(
            ctx,
            "critical_path drops the finished root",
            "critical_path",
            {},
            (x) => JSON.stringify(numbersOf(x.path, "path")) === JSON.stringify([middle, leaf])
          );
          j.equal(
            Number(rest.totalEstimate),
            CHAIN_POINTS[1] + CHAIN_POINTS[2],
            "a finished link no longer counts toward the finish"
          );
        }
      );

      await j.step(
        "Decision: where does work wait - time in stage per status, the worst stage and the rework rate",
        async () => {
          const b = await brief(ctx, "bottlenecks");
          expectEnvelope(j, b, "bottlenecks", projectId);
          const stages = arr(b.stages, "stages").map((s, i) => rec(s, `stages[${i}]`));
          j.expect(stages.length >= 1, "stages are measured");
          for (const s of stages) {
            j.expect(
              Number(s.p50Hours) <= Number(s.p85Hours),
              `${String(s.status)}: p50 does not exceed p85`
            );
            j.expect(Number(s.count) >= 1, "a stage has items");
          }
          const backlog = stages.find((s) => s.status === "backlog");
          j.expect(backlog !== undefined, "unstarted work is waiting in the backlog");
          j.expect(Number(backlog?.count) >= ready.length, "every ready item waits in the backlog");
          const worst = rec(b.worstStage, "worstStage");
          const maxP85 = Math.max(...stages.map((s) => Number(s.p85Hours)));
          j.equal(
            Number(worst.p85Hours),
            maxP85,
            "the worst stage is the one with the highest p85"
          );
          const rework = Number(b.reworkRate);
          j.expect(
            rework > 0 && rework <= 1,
            `the seed rejected work once: the rework rate is a share above 0, got ${String(b.reworkRate)}`
          );
          await expectSendable(ctx, j, b.nextActions, "orchestrator", "bottlenecks");
        }
      );
    } finally {
      await j.step("teardown: claims released, agents removed, fixtures closed", async () => {
        await teardown(
          ctx,
          held,
          agents.map((a) => a.agentId),
          issues
        );
      });
    }
  },
});
