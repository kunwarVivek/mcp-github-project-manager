import type { Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { GitHubRestError, gh, githubToken } from "../runtime/github";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { stepKey, tagged } from "../runtime/util";
import { need } from "../state";
import {
  act,
  addToProject,
  arr,
  createIssue,
  dataOf,
  entity,
  expectRefusal,
  int,
  listPage,
  outcome,
  rec,
  send,
  str,
  teardown,
} from "./support";
import { expectSendable, pollBrief } from "./support-briefs";

const JOURNEY = "typed-guards";
const DEFAULT_REPO_2 = "mcp-gpm-e2e-scratch-2";
const DAY_MS = 86_400_000;

function isoDay(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

function digits(runId: string): string {
  return runId.replace(/\D/g, "");
}

/**
 * Role: PM and operator. A refusal is part of the product: it has a stable code, says what
 * happened, says what WAS written, and carries a call that fixes it which an agent can send as it
 * is. The guards on top of the data (closing a milestone that still holds work, overcommitting a
 * sprint, reaching into another repository by node id) stop the mistake without blocking the
 * legitimate case.
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "pm",
  needsDomains: ["preflight", "labels-milestones", "project", "work-breakdown", "sprints"],
  // Creates a finished sprint (velocity history) and sprint scope the briefs of other lanes would read.
  serial: true,
  tiers: ["full"],
  estimatePoints: 220,
  async run(ctx: SeedContext, j: JourneyRunner) {
    const projectId = need(ctx.shared, "project.id");
    const repo2 = process.env.SEED_GITHUB_REPO_2 || DEFAULT_REPO_2;
    const issues: number[] = [];
    const foreign: number[] = [];

    try {
      await j.step(
        "an unknown sprint is SPRINT_NOT_FOUND with a hint and a call that lists the sprints",
        async () => {
          const refused = await expectRefusal(
            ctx,
            "manage_sprints",
            { action: "get_metrics", projectId, sprintId: "0a1b2c3d" },
            "SPRINT_NOT_FOUND"
          );
          j.expect(
            typeof refused.state?.hint === "string" && refused.state.hint !== "",
            `the refusal explains itself: ${JSON.stringify(refused.state)}`
          );
          j.expect(refused.nextActions.length >= 1, "and offers a call");
          await expectSendable(ctx, j, refused.nextActions, "pm", "SPRINT_NOT_FOUND");
          j.expect(
            refused.nextActions.some(
              (n) => n.tool === "manage_sprints" && n.args.action === "list"
            ),
            "the call lists the project's sprints"
          );
        }
      );

      await j.step(
        "a missing label is LABEL_NOT_FOUND: the issue is still written, one failure per label, and creating the label then fixing the issue works",
        async () => {
          const missing = `seed-guard-label-${digits(ctx.runId)}`;
          const runTag = need(ctx.shared, "labels.runTag");
          const reply = await send(ctx, "manage_issues", {
            action: "create",
            title: tagged(ctx, "Guard: label not found"),
            description: `Seed ${ctx.runId}: ${JOURNEY}`,
            labels: [runTag, missing],
            idempotencyKey: stepKey(ctx, `${JOURNEY}-label`),
          });
          const refused = outcome(reply);
          j.equal(refused.ok, false, "an unknown label is not dropped silently");
          j.equal(refused.code, "LABEL_NOT_FOUND", "the code is stable");
          const written = rec(refused.data, "data");
          const number = int(written.number, "the issue that WAS written");
          issues.push(number);
          ctx.manifest.record({
            domain: `journey:${JOURNEY}`,
            kind: "issue",
            id: String(number),
            number,
            cleanup: {
              tool: "manage_issues",
              args: { action: "update", issueId: String(number), status: "closed" },
            },
          });
          j.equal(
            refused.failures.map((f) => f.target),
            [missing],
            "one failure per label that does not exist, naming it"
          );
          const got = dataOf(
            await act(ctx, "manage_issues", { action: "get", issueId: String(number) }),
            "get"
          );
          j.expect(
            arr(got.labels, "labels").includes(runTag),
            "the labels that exist were applied"
          );
          j.expect(
            !arr(got.labels, "labels").includes(missing),
            "the missing one was not invented"
          );

          const create = refused.nextActions.find(
            (n) => n.tool === "manage_labels" && n.args.action === "create"
          );
          j.expect(create !== undefined, "the refusal recommends manage_labels create");
          j.equal(create?.args.name, missing, "for exactly the missing label");
          await expectSendable(ctx, j, refused.nextActions, "pm", "LABEL_NOT_FOUND", {
            execute: false,
          });

          // Follow it as it is, then the issue takes the label.
          await act(ctx, "manage_labels", create?.args as Json);
          ctx.manifest.record({ domain: `journey:${JOURNEY}`, kind: "label", id: missing });
          const fixed = dataOf(
            await act(ctx, "manage_issues", {
              action: "update",
              issueId: String(number),
              labels: [runTag, missing],
            }),
            "update"
          );
          j.expect(
            arr(fixed.labels, "labels").includes(missing),
            "with the label created, the update sets it"
          );
        }
      );

      await j.step(
        "closing a milestone with open work is MILESTONE_HAS_OPEN_ITEMS: the preview writes nothing, confirm closes it",
        async () => {
          const created = dataOf(
            await act(ctx, "manage_milestones", {
              action: "create",
              title: tagged(ctx, "Guard milestone (close)"),
              description: `Seed ${ctx.runId}: ${JOURNEY}`,
              dueDate: new Date(Date.now() + 40 * DAY_MS).toISOString(),
              idempotencyKey: stepKey(ctx, `${JOURNEY}-milestone`),
            }),
            "create milestone"
          );
          const number = int(created.number, "milestone number");
          const nodeId = str(created.id, "milestone node id");
          ctx.manifest.record({
            domain: `journey:${JOURNEY}`,
            kind: "milestone",
            id: String(number),
            number,
            nodeId,
            cleanup: {
              tool: "manage_milestones",
              args: { action: "delete", milestoneId: String(number) },
            },
          });
          const open: number[] = [];
          for (const step of ["a", "b"]) {
            const issue = await createIssue(
              ctx,
              JOURNEY,
              `ms-${step}`,
              `Guard milestone item ${step.toUpperCase()}`,
              "Open work that closing the milestone would leave behind.",
              ["task"],
              { milestoneId: nodeId }
            );
            open.push(issue.number);
            issues.push(issue.number);
          }
          const milestoneId = String(number);
          const stateOf = async () =>
            dataOf(
              await act(ctx, "manage_milestones", { action: "get_metrics", milestoneId }),
              "get_metrics"
            );

          const refused = await expectRefusal(
            ctx,
            "manage_milestones",
            { action: "update", milestoneId, state: "closed" },
            "MILESTONE_HAS_OPEN_ITEMS"
          );
          j.equal(refused.state?.openCount, 2, "the refusal counts what would be left behind");
          const listed = arr(refused.state?.openIssues, "state.openIssues").map((i) =>
            rec(i, "open issue")
          );
          for (const n of open) {
            j.expect(
              listed.some((i) => i.number === n || String(i.number) === String(n)),
              `open issue #${n} is named`
            );
          }
          j.equal(
            String((await stateOf()).status).toLowerCase(),
            "open",
            "a refused close leaves the milestone open"
          );
          await expectSendable(ctx, j, refused.nextActions, "pm", "MILESTONE_HAS_OPEN_ITEMS", {
            execute: false,
          });

          const preview = refused.nextActions.find((n) => n.args.dryRun === true);
          j.expect(preview !== undefined, "the first recommendation previews the close");
          const previewed = dataOf(
            await act(ctx, "manage_milestones", preview?.args as Json),
            "preview"
          );
          j.equal(previewed.dryRun, true, "a preview says it is one");
          j.equal(previewed.wouldClose, true, "and that the close would go ahead");
          j.equal(previewed.openCount, 2, "with the same open items");
          j.equal(
            String((await stateOf()).status).toLowerCase(),
            "open",
            "a preview closes nothing"
          );

          const confirm = refused.nextActions.find((n) => n.args.confirm === true);
          j.expect(confirm !== undefined, "and one recommendation closes it anyway");
          const closed = dataOf(
            await act(ctx, "manage_milestones", confirm?.args as Json),
            "confirmed close"
          );
          j.equal(
            String(closed.state ?? closed.status).toLowerCase(),
            "closed",
            "confirm closes the milestone"
          );

          // No open work: no guard.
          const empty = dataOf(
            await act(ctx, "manage_milestones", {
              action: "create",
              title: tagged(ctx, "Guard milestone (empty)"),
              description: `Seed ${ctx.runId}: ${JOURNEY}`,
              dueDate: new Date(Date.now() + 41 * DAY_MS).toISOString(),
              idempotencyKey: stepKey(ctx, `${JOURNEY}-milestone-empty`),
            }),
            "create empty milestone"
          );
          const emptyNumber = int(empty.number, "empty milestone number");
          ctx.manifest.record({
            domain: `journey:${JOURNEY}`,
            kind: "milestone",
            id: String(emptyNumber),
            number: emptyNumber,
            cleanup: {
              tool: "manage_milestones",
              args: { action: "delete", milestoneId: String(emptyNumber) },
            },
          });
          const quiet = await act(ctx, "manage_milestones", {
            action: "update",
            milestoneId: String(emptyNumber),
            state: "closed",
          });
          j.equal(
            String(dataOf(quiet, "close").state ?? dataOf(quiet, "close").status).toLowerCase(),
            "closed",
            "a milestone with nothing open closes without a question"
          );
        }
      );

      await j.step(
        "adding to a sprint past its capacity still succeeds, with an overcommit caveat and calls to take work out; within capacity there is none",
        async () => {
          const history = await sprint(ctx, projectId, "Guard sprint (finished)", -30, -24);
          const target = await sprint(ctx, projectId, "Guard sprint (next)", 60, 66);

          // One closed item in a finished sprint is the team's velocity: capacity is 1.
          const done = await createIssue(
            ctx,
            JOURNEY,
            "velocity",
            "Guard velocity item",
            "Closed in a finished sprint.",
            ["task"]
          );
          issues.push(done.number);
          await addToProject(ctx, JOURNEY, [done]);
          await act(ctx, "manage_issues", {
            action: "update",
            issueId: String(done.number),
            status: "closed",
          });
          await act(ctx, "manage_sprints", {
            action: "add_issues",
            projectId,
            sprintId: history,
            issueIds: [String(done.number)],
          });
          const late = [];
          for (const step of ["a", "b", "c"]) {
            late.push(
              await createIssue(
                ctx,
                JOURNEY,
                `load-${step}`,
                `Guard sprint load ${step.toUpperCase()}`,
                "Work added to a sprint.",
                ["task"]
              )
            );
          }
          issues.push(...late.map((l) => l.number));
          await addToProject(ctx, JOURNEY, late);

          // The velocity must be in the snapshot the guard reads.
          await pollBrief(
            ctx,
            "the finished sprint holds its closed item",
            "sprint_health",
            { sprintId: history },
            (b) => {
              const h = rec(b.health, "health");
              return Number(h.scope) > 0 && Number(h.completed) > 0;
            }
          );
          const first = await act(ctx, "manage_sprints", {
            action: "add_issues",
            projectId,
            sprintId: target,
            issueIds: [String(late[0]?.number)],
          });
          j.expect(
            first.state?.caveats === undefined,
            `one item fits a capacity of one: no caveat, got ${JSON.stringify(first.state?.caveats)}`
          );
          const over = await act(ctx, "manage_sprints", {
            action: "add_issues",
            projectId,
            sprintId: target,
            issueIds: [String(late[1]?.number), String(late[2]?.number)],
          });
          j.equal(over.ok, true, "an overcommit is a warning, never a refusal");
          const caveats = arr(over.state?.caveats, "state.caveats").map(String);
          j.expect(
            caveats.some((c) => /overcommitted/i.test(c)),
            `the outcome says the sprint is overcommitted: ${JSON.stringify(caveats)}`
          );
          const load = rec(over.state?.load, "state.load");
          j.equal(load.isOvercommitted, true, "the load says so");
          j.expect(Number(load.committed) > Number(load.capacity), "committed exceeds capacity");
          j.equal(load.capacity, 1, "capacity is last sprint's velocity");
          const actions = over.nextActions.map((n) => String(n.args.action));
          j.expect(
            actions.includes("list_items"),
            "a call lists what the sprint holds, to take some out"
          );
          j.expect(actions.includes("get_metrics"), "a call checks the sprint's progress");
          await expectSendable(ctx, j, over.nextActions, "pm", "overcommit");
        }
      );

      await j.step(
        "a node id from another repository is REPO_NOT_ALLOWED before anything is written",
        async () => {
          const token = await githubToken();
          let foreignIssue: Json;
          try {
            foreignIssue = rec(
              await gh(token, "POST", `/repos/${ctx.owner}/${repo2}/issues`, {
                title: `Foreign node probe [${ctx.runId}]`,
                body: `Seed ${ctx.runId}: its node id is handed to a server that does not allow this repository.`,
              }),
              "foreign issue"
            );
          } catch (error) {
            if (
              error instanceof GitHubRestError &&
              (error.status === 404 || error.status === 403)
            ) {
              throw new Error(
                `The second scratch repository ${ctx.owner}/${repo2} is not reachable (${error.status}). ` +
                  `Create it once: \`gh repo create ${ctx.owner}/${repo2} --private --add-readme\` ` +
                  `(or point SEED_GITHUB_REPO_2 at another repository under ${ctx.owner}).`
              );
            }
            throw error;
          }
          const foreignNumber = int(foreignIssue.number, "foreign issue number");
          foreign.push(foreignNumber);
          const nodeId = str(foreignIssue.node_id, "foreign issue node id");

          const mine = await createIssue(
            ctx,
            JOURNEY,
            "allow",
            "Guard allow-list issue",
            "Receives a blocker from another repository.",
            ["task"]
          );
          issues.push(mine.number);
          const refused = await expectRefusal(
            ctx,
            "manage_issues",
            { action: "add_blocker", issueId: String(mine.number), blockingIssueId: nodeId },
            "REPO_NOT_ALLOWED"
          );
          j.expect(
            refused.message.includes(repo2) || /allow/i.test(refused.message),
            `the refusal names the repository or the allow-list: ${refused.message.slice(0, 200)}`
          );
          const deps = listPage(
            await entity(ctx, "manage_issues", {
              action: "list_dependencies",
              issueId: String(mine.number),
            }),
            "list_dependencies"
          );
          j.equal(deps.items.length, 0, "no blocking edge to the other repository was written");
          // The same node id, as the one being blocked, is refused the same way.
          await expectRefusal(
            ctx,
            "manage_issues",
            { action: "add_blocker", issueId: nodeId, blockingIssueId: String(mine.number) },
            "REPO_NOT_ALLOWED"
          );
        }
      );

      await j.step(
        "a native issue type is set on the personal scratch repo, no type: label is written, and an unknown type is refused before any write",
        async () => {
          const types = listPage(
            await entity(ctx, "manage_issues", { action: "list_issue_types" }),
            "list_issue_types"
          );
          j.expect(
            types.items.length >= 1,
            "the owner defines native issue types (a user-owned repository has Task, Bug and Feature)"
          );
          const names = types.items.map((t) => str(t.name, "type name"));
          const type = names.includes("Task") ? "Task" : (names[0] as string);
          const created = dataOf(
            await act(ctx, "manage_issues", {
              action: "create",
              title: tagged(ctx, "Guard: native issue type"),
              description: `Seed ${ctx.runId}: ${JOURNEY}`,
              labels: [need(ctx.shared, "labels.runTag")],
              type,
              idempotencyKey: stepKey(ctx, `${JOURNEY}-type`),
            }),
            "create typed issue"
          );
          const number = int(created.number, "typed issue number");
          issues.push(number);
          ctx.manifest.record({
            domain: `journey:${JOURNEY}`,
            kind: "issue",
            id: String(number),
            number,
            cleanup: {
              tool: "manage_issues",
              args: { action: "update", issueId: String(number), status: "closed" },
            },
          });
          j.equal(created.issueTypeName, type, "the native type is on the created issue");
          j.expect(
            !arr(created.labels, "labels").some((l) => /^type:/i.test(String(l))),
            `no type: label was written: ${JSON.stringify(created.labels)}`
          );
          const read = dataOf(
            await act(ctx, "manage_issues", { action: "get", issueId: String(number) }),
            "get"
          );
          j.equal(read.issueTypeName, type, "GitHub holds it as the issue's type");
          j.expect(
            !arr(read.labels, "labels").some((l) => /^type:/i.test(String(l))),
            "and still no type: label"
          );

          const probe = tagged(ctx, "Guard: unknown type");
          const refused = await expectRefusal(
            ctx,
            "manage_issues",
            {
              action: "create",
              title: probe,
              description: "never written",
              type: `NoSuchType${digits(ctx.runId)}`,
              idempotencyKey: stepKey(ctx, `${JOURNEY}-unknown-type`),
            },
            "UNKNOWN_ISSUE_TYPE"
          );
          const available = arr(refused.state?.available, "state.available").map(String);
          j.expect(
            available.includes(type),
            `the refusal lists the available types: ${JSON.stringify(available)}`
          );
          j.expect(
            refused.nextActions.some(
              (n) => n.tool === "manage_issues" && n.args.action === "list_issue_types"
            ),
            "and offers list_issue_types"
          );
          await expectSendable(ctx, j, refused.nextActions, "pm", "UNKNOWN_ISSUE_TYPE");
          const recent = arr(
            await gh(
              await githubToken(),
              "GET",
              `/repos/${ctx.owner}/${ctx.repo}/issues?state=all&per_page=30&sort=created&direction=desc`
            ),
            "recent issues"
          );
          j.expect(
            !recent.some((i) => rec(i, "issue").title === probe),
            "the refused create wrote nothing: no issue with that title exists"
          );
        }
      );
    } finally {
      await j.step("teardown: issues closed, the repository-2 probe closed", async () => {
        await teardown(ctx, [], [], issues);
        const token = await githubToken().catch(() => undefined);
        if (token === undefined) return;
        for (const n of foreign) {
          await gh(token, "PATCH", `/repos/${ctx.owner}/${repo2}/issues/${n}`, {
            state: "closed",
          }).catch(() => undefined);
        }
      });
    }
  },
});

/** A scratch sprint on the seed project; deleted with its project or by the manifest. */
async function sprint(
  ctx: SeedContext,
  projectId: string,
  title: string,
  startOffset: number,
  endOffset: number
): Promise<string> {
  const created = dataOf(
    await act(ctx, "manage_sprints", {
      action: "create",
      projectId,
      title: tagged(ctx, title),
      description: `Seed ${ctx.runId}: ${JOURNEY}`,
      startDate: isoDay(startOffset),
      endDate: isoDay(endOffset),
      idempotencyKey: stepKey(ctx, `${JOURNEY}-${title}`),
    }),
    `create sprint ${title}`
  );
  const id = str(created.id, `${title} id`);
  ctx.manifest.record({
    domain: `journey:${JOURNEY}`,
    kind: "sprint",
    id,
    cleanup: {
      tool: "manage_sprints",
      args: { action: "delete", projectId, sprintId: id, confirm: true },
    },
  });
  return id;
}
