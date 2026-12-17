import { isRecord, type Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defaultBranchName, GitHubRestError, gh, githubToken } from "../runtime/github";
import { defineJourney, type JourneyRunner } from "../runtime/journey";
import { pollUntil, tagged } from "../runtime/util";
import { need } from "../state";
import {
  act,
  dataOf,
  expectCode,
  listPage,
  type Outcome,
  outcome,
  rec,
  send,
  str,
} from "./support";

const JOURNEY = "ops-actions";

/**
 * Role: operator. The actions that touch GitHub surfaces the rest of the seed never exercises:
 * GitHub Actions (a `workflow_dispatch` workflow committed to the scratch repo, dispatched,
 * listed, read for logs, a second run cancelled), the event stream (subscribe, replay), project
 * automations (on a scratch project, since a delete cannot be undone), branch protection removal
 * (preview only: the default branch keeps its rules) and the agent fleet reads (activity,
 * metrics, convergence, Copilot).
 */
export const journey = defineJourney({
  name: JOURNEY,
  role: "admin",
  needsDomains: ["project", "agents"],
  tiers: ["full"],
  estimatePoints: 40,
  async run(ctx: SeedContext, j: JourneyRunner) {
    await workflowsSection(ctx, j);
    await eventsSection(ctx, j);
    await automationSection(ctx, j);
    await branchSection(ctx, j);
    await fleetSection(ctx, j);
  },
});

// ---------------------------------------------------------------------------
// GitHub Actions
// ---------------------------------------------------------------------------

const RUN_TIMEOUT_MS = 180_000;

function workflowYaml(runId: string): string {
  return [
    `name: seed-dispatch-${runId}`,
    "on:",
    "  workflow_dispatch:",
    "    inputs:",
    "      delay:",
    "        description: Seconds the job sleeps (a long one gives the seed a run to cancel)",
    "        required: false",
    '        default: "0"',
    "jobs:",
    "  wait:",
    "    runs-on: ubuntu-latest",
    "    timeout-minutes: 10",
    "    steps:",
    // `\${{ … }}` are GitHub Actions expressions written into the workflow file, not JS placeholders.
    `      - run: echo "seed \${{ github.run_id }} for run ${runId}"`,
    `      - run: sleep \${{ inputs.delay }}`,
    "",
  ].join("\n");
}

function runIdOf(item: Json): number {
  if (typeof item.id !== "number")
    throw new Error(`a run has no numeric id: ${JSON.stringify(item)}`);
  return item.id;
}

/** The newest run of `workflowId` that is not in `known`, polled until it appears. */
async function newRun(
  ctx: SeedContext,
  workflowId: number,
  known: ReadonlySet<number>
): Promise<Json> {
  const page = await pollUntil(
    "the dispatched run appears in list_runs",
    async () =>
      listPage(
        (await ctx.client.call("manage_workflows", { action: "list_runs", workflowId, limit: 20 }))
          .data,
        "list_runs"
      ),
    (p) => p.items.some((r) => !known.has(runIdOf(r))),
    { timeoutMs: 60_000, everyMs: 3_000, initialDelayMs: 3_000 }
  );
  const fresh = page.items.find((r) => !known.has(runIdOf(r)));
  if (!fresh) throw new Error("no new run");
  return fresh;
}

/**
 * Why a run that ended in `failure` never ran its steps: GitHub refuses to start jobs when the
 * account's Actions billing is blocked ("recent account payments have failed"). That is the
 * environment, not the fixture workflow, so say so instead of reporting a conclusion mismatch.
 */
async function startRefusal(ctx: SeedContext, runId: number): Promise<string | undefined> {
  const token = await githubToken();
  const base = `/repos/${ctx.owner}/${ctx.repo}`;
  const jobs = await gh(token, "GET", `${base}/actions/runs/${runId}/jobs`).catch(() => undefined);
  const job = isRecord(jobs) && Array.isArray(jobs.jobs) ? jobs.jobs[0] : undefined;
  if (!isRecord(job) || typeof job.id !== "number" || (job.steps as unknown[]).length > 0) return;
  const notes = await gh(token, "GET", `${base}/check-runs/${job.id}/annotations`).catch(
    () => undefined
  );
  const first = Array.isArray(notes) ? notes[0] : undefined;
  return isRecord(first) && typeof first.message === "string" ? first.message : undefined;
}

async function waitCompleted(ctx: SeedContext, runId: number): Promise<Json> {
  const { data } = await pollUntil(
    `run ${runId} completes`,
    async () => ctx.client.call("manage_workflows", { action: "get_run", runId }),
    (r) => isRecord(r.data) && r.data.status === "completed",
    { timeoutMs: RUN_TIMEOUT_MS, everyMs: 5_000 }
  );
  return rec(data, "get_run");
}

function recordRun(ctx: SeedContext, runId: number): void {
  ctx.manifest.record({
    domain: `journey:${JOURNEY}`,
    kind: "workflow-run",
    id: String(runId),
    restCleanup: {
      method: "DELETE",
      path: `/repos/${ctx.owner}/${ctx.repo}/actions/runs/${runId}`,
    },
  });
}

async function workflowsSection(ctx: SeedContext, j: JourneyRunner): Promise<void> {
  const file = `seed-dispatch-${ctx.runId}.yml`;
  const path = `.github/workflows/${file}`;
  const repoPath = `/repos/${ctx.owner}/${ctx.repo}`;
  let branch = "";
  let workflowId = 0;
  const seen = new Set<number>();
  let doneRun = 0;
  let longRun = 0;

  await j.step(
    "a workflow_dispatch workflow is committed to the scratch repository's default branch",
    async () => {
      branch = await defaultBranchName(ctx);
      const token = await githubToken();
      ctx.manifest.intend({ domain: `journey:${JOURNEY}`, kind: "workflow-file", tag: file });
      let created: unknown;
      try {
        created = await gh(token, "PUT", `${repoPath}/contents/${path}`, {
          message: `seed(${ctx.runId}): workflow_dispatch fixture`,
          content: Buffer.from(workflowYaml(ctx.runId)).toString("base64"),
          branch,
        });
      } catch (error) {
        ctx.manifest.abandon({ domain: `journey:${JOURNEY}`, kind: "workflow-file", tag: file });
        if (error instanceof GitHubRestError) {
          throw new Error(
            `could not commit ${path} (the token needs the workflow scope): ${error.message}`
          );
        }
        throw error;
      }
      const sha = str(rec(rec(created, "commit result").content, "content").sha, "file sha");
      ctx.manifest.record({
        domain: `journey:${JOURNEY}`,
        kind: "workflow-file",
        id: path,
        tag: file,
        restCleanup: {
          method: "DELETE",
          path: `${repoPath}/contents/${path}`,
          body: { message: `seed(${ctx.runId}): remove workflow fixture`, sha, branch },
        },
      });
    },
    { critical: true }
  );

  await j.step(
    "list_workflows shows the committed workflow, active, by its file path",
    async () => {
      const page = await pollUntil(
        "GitHub registers the new workflow",
        async () =>
          listPage(
            (await ctx.client.call("manage_workflows", { action: "list_workflows", limit: 100 }))
              .data,
            "list_workflows"
          ),
        (p) => p.items.some((w) => w.path === path),
        { timeoutMs: 90_000, everyMs: 4_000 }
      );
      const found = page.items.find((w) => w.path === path);
      if (!found) throw new Error("workflow missing");
      j.equal(found.state, "active", "a freshly committed workflow is active");
      workflowId = Number(found.id);
      j.expect(Number.isInteger(workflowId) && workflowId > 0, "the workflow has a numeric id");
    },
    { critical: true }
  );

  await j.step(
    "trigger_dispatch on a workflow that does not exist is a typed refusal, not a crash",
    async () => {
      const reply = await send(ctx, "manage_workflows", {
        action: "trigger_dispatch",
        workflowId: `seed-missing-${ctx.runId}.yml`,
        ref: branch,
      });
      const refusal = outcome(reply);
      j.expect(!refusal.ok, "dispatching a missing workflow must be refused");
      j.expect(
        ["NOT_FOUND", "NOT_DISPATCHABLE"].includes(refusal.code ?? ""),
        `expected NOT_FOUND or NOT_DISPATCHABLE, got [${refusal.code}] ${refusal.message.slice(0, 200)}`
      );
    }
  );

  await j.step(
    "trigger_dispatch starts a run and recommends list_runs; list_runs finds it on the branch",
    async () => {
      const result = await act(ctx, "manage_workflows", {
        action: "trigger_dispatch",
        workflowId,
        ref: branch,
        inputs: { delay: "0" },
      });
      const next = result.nextActions.find((n) => n.args.action === "list_runs");
      j.expect(
        next !== undefined && next.tool === "manage_workflows" && next.effect === "read",
        "trigger_dispatch must recommend a read list_runs call to find the run"
      );
      const fresh = await newRun(ctx, workflowId, seen);
      doneRun = runIdOf(fresh);
      seen.add(doneRun);
      recordRun(ctx, doneRun);
      j.equal(fresh.event, "workflow_dispatch", "the run was started by a dispatch");
      j.equal(fresh.branch, branch, "the run is on the branch it was dispatched to");
      const onBranch = listPage(
        (
          await ctx.client.call("manage_workflows", {
            action: "list_runs",
            workflowId,
            branch,
            limit: 20,
          })
        ).data,
        "list_runs by branch"
      );
      j.expect(
        onBranch.items.some((r) => r.id === doneRun),
        "list_runs filtered by the branch must include the run"
      );
      const none = listPage(
        (
          await ctx.client.call("manage_workflows", {
            action: "list_runs",
            workflowId,
            branch: `seed-no-such-branch-${ctx.runId}`,
            limit: 20,
          })
        ).data,
        "list_runs other branch"
      );
      j.equal(none.items.length, 0, "list_runs on a branch with no runs is empty");
    }
  );

  await j.step(
    "get_run reads the run to completion; get_run_logs then answers a download URL",
    async () => {
      const run = await waitCompleted(ctx, doneRun);
      j.equal(run.id, doneRun, "get_run returns the run asked for");
      j.equal(run.workflowId, workflowId, "the run belongs to the workflow");
      if (run.conclusion === "failure") {
        const refused = await startRefusal(ctx, doneRun);
        if (refused) {
          throw new Error(
            `GitHub did not start the job (environment, not the fixture workflow): ${refused}`
          );
        }
      }
      j.equal(run.conclusion, "success", "an echo-and-sleep-0 job succeeds");
      const logs = await pollUntil(
        "the run's logs are available",
        async () =>
          outcome(await send(ctx, "manage_workflows", { action: "get_run_logs", runId: doneRun })),
        (o: Outcome) => o.ok || o.code !== "LOGS_UNAVAILABLE",
        { timeoutMs: 45_000, everyMs: 3_000 }
      );
      j.expect(logs.ok, `get_run_logs failed [${logs.code}]: ${logs.message.slice(0, 200)}`);
      j.expect(
        /^https:\/\//.test(str(dataOf(logs, "get_run_logs").url, "log url")),
        "the log archive URL is https"
      );
    }
  );

  await j.step(
    "cancel_run: dryRun leaves the run going, the real call cancels it, a second cancel is refused",
    async () => {
      await act(ctx, "manage_workflows", {
        action: "trigger_dispatch",
        workflowId,
        ref: branch,
        inputs: { delay: "300" },
      });
      const fresh = await newRun(ctx, workflowId, seen);
      longRun = runIdOf(fresh);
      seen.add(longRun);
      recordRun(ctx, longRun);

      const preview = dataOf(
        await act(ctx, "manage_workflows", { action: "cancel_run", runId: longRun, dryRun: true }),
        "cancel_run dryRun"
      );
      j.equal(preview.dryRun, true, "the answer says it was a preview");
      j.equal(preview.cancelled, false, "a preview cancels nothing");
      j.equal(preview.wouldCancel, true, "an unfinished run would be cancelled");
      const still = dataOf(
        outcomeOf(await send(ctx, "manage_workflows", { action: "get_run", runId: longRun })),
        "get_run"
      );
      j.expect(still.status !== "completed", "the previewed run is still running");

      const real = dataOf(
        await act(ctx, "manage_workflows", { action: "cancel_run", runId: longRun }),
        "cancel_run"
      );
      j.equal(real.cancelled, true, "the run is cancelled");
      const finished = await waitCompleted(ctx, longRun);
      j.equal(finished.conclusion, "cancelled", "the cancelled run concludes cancelled");

      const again = expectCode(
        await send(ctx, "manage_workflows", { action: "cancel_run", runId: longRun }),
        "RUN_NOT_CANCELLABLE"
      );
      j.expect(
        /complete|cancel/i.test(again.message),
        "the refusal says why the run is not cancellable"
      );
    }
  );
}

/** A read reply that is not an outcome envelope (`get_run` answers the run itself): wrap it. */
function outcomeOf(reply: {
  tool: string;
  action: string;
  isError: boolean;
  body: unknown;
  message: string;
  code?: string;
}): Outcome {
  if (reply.isError) throw new Error(`${reply.tool}/${reply.action} failed: ${reply.message}`);
  return {
    tool: reply.tool,
    action: reply.action,
    ok: true,
    data: reply.body,
    failures: [],
    nextActions: [],
    message: "",
  };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

async function eventsSection(ctx: SeedContext, j: JourneyRunner): Promise<void> {
  await j.step(
    "manage_events subscribe registers an internal subscription and returns its id",
    async () => {
      const clientId = `seed-${ctx.runId}`;
      const result = dataOf(
        await act(ctx, "manage_events", {
          action: "subscribe",
          clientId,
          transport: "internal",
          filters: [{ kind: "mutation.completed" }],
        }),
        "subscribe"
      );
      str(result.subscriptionId, "subscriptionId");
      j.equal(result.clientId, clientId, "the subscription belongs to the client that asked");
      j.equal(result.transport, "internal", "the transport asked for is the one registered");
    }
  );

  await j.step(
    "manage_events replay returns only events inside the window, newest first",
    async () => {
      const since = new Date(Date.now() - 1_000).toISOString();
      const probe = `events-replay-${ctx.runId}`;
      await act(ctx, "manage_labels", {
        action: "create",
        name: probe,
        color: "ededed",
        description: "Seed events replay probe",
      });
      ctx.manifest.record({ domain: `journey:${JOURNEY}`, kind: "label", id: probe });

      const replayed = await pollUntil(
        "the label creation is replayed",
        async () =>
          listPage(
            (
              await ctx.client.call("manage_events", {
                action: "replay",
                fromTimestamp: since,
                kind: "mutation.completed",
                view: "detail",
                limit: 100,
              })
            ).data,
            "replay"
          ),
        (p) =>
          p.items.some((e) => {
            const data = isRecord(e.data) ? e.data : {};
            const resource = isRecord(data.resource) ? data.resource : {};
            return resource.tool === "manage_labels" && resource.action === "create";
          }),
        { timeoutMs: 20_000, everyMs: 1_000 }
      );
      const times = replayed.items.map((e) => Date.parse(str(e.time, "event time")));
      j.expect(
        times.every((t) => t >= Date.parse(since)),
        "replay must not return an event older than fromTimestamp"
      );
      j.expect(
        times.every((t, i) => i === 0 || times[i - 1] >= t),
        "replay lists events newest first"
      );

      const before = listPage(
        (
          await ctx.client.call("manage_events", {
            action: "replay",
            fromTimestamp: new Date(Date.parse(since) - 6 * 3_600_000).toISOString(),
            toTimestamp: since,
            limit: 100,
          })
        ).data,
        "replay before the window"
      );
      j.expect(
        before.items.every((e) => Date.parse(str(e.time, "event time")) <= Date.parse(since)),
        "replay with toTimestamp must not return an event after it"
      );
    }
  );
}

// ---------------------------------------------------------------------------
// Project automations (scratch project: a delete cannot be undone)
// ---------------------------------------------------------------------------

async function automationSection(ctx: SeedContext, j: JourneyRunner): Promise<void> {
  let projectId = "";
  let workflow: Json | undefined;

  await j.step(
    "manage_automation list_workflows lists the automations GitHub gives a new project",
    async () => {
      const title = tagged(ctx, "Seed automation scratch");
      ctx.manifest.intend({ domain: `journey:${JOURNEY}`, kind: "project", tag: title });
      const created = dataOf(
        await act(ctx, "manage_project", { action: "create", title }),
        "create"
      );
      projectId = str(created.id, "project id");
      ctx.manifest.record({
        domain: `journey:${JOURNEY}`,
        kind: "project",
        id: projectId,
        tag: title,
        cleanup: { tool: "manage_project", args: { action: "delete", projectId } },
      });
      const page = listPage(
        (await ctx.client.call("manage_automation", { action: "list_workflows", projectId })).data,
        "automation list"
      );
      j.expect(page.items.length > 0, "a new GitHub project ships with built-in automations");
      workflow = page.items[0];
      for (const w of page.items) {
        str(w.id, "automation id");
        j.expect(typeof w.enabled === "boolean", "an automation says whether it is enabled");
      }
    },
    { critical: true }
  );

  await j.step(
    "get_workflow reads one automation; delete_workflow previews, then deletes only on the real call",
    async () => {
      if (!workflow) throw new Error("no automation");
      const workflowId = str(workflow.id, "automation id");
      const got = (
        await ctx.client.call("manage_automation", { action: "get_workflow", workflowId })
      ).data;
      const detail = rec(got, "get_workflow");
      j.equal(detail.id, workflowId, "get_workflow returns the automation asked for");
      j.equal(detail.projectId, projectId, "the automation belongs to the project");

      const preview = await act(ctx, "manage_automation", {
        action: "delete_workflow",
        workflowId,
        dryRun: true,
      });
      j.equal(dataOf(preview, "preview").deleted, false, "a preview deletes nothing");
      j.expect(
        preview.nextActions.some(
          (n) =>
            n.tool === "manage_automation" &&
            n.args.action === "delete_workflow" &&
            n.args.dryRun === false &&
            n.effect === "destructive"
        ),
        "the preview recommends the real delete, marked destructive"
      );
      const stillThere = listPage(
        (await ctx.client.call("manage_automation", { action: "list_workflows", projectId })).data,
        "automation list after preview"
      );
      j.expect(
        stillThere.items.some((w) => w.id === workflowId),
        "the previewed automation survives"
      );

      const real = await act(ctx, "manage_automation", { action: "delete_workflow", workflowId });
      j.equal(dataOf(real, "delete").deleted, true, "the real call deletes");
      const after = listPage(
        (await ctx.client.call("manage_automation", { action: "list_workflows", projectId })).data,
        "automation list after delete"
      );
      j.expect(
        after.items.every((w) => w.id !== workflowId),
        "the deleted automation is gone from the list"
      );
    }
  );
}

// ---------------------------------------------------------------------------
// Branch protection (preview only)
// ---------------------------------------------------------------------------

async function branchSection(ctx: SeedContext, j: JourneyRunner): Promise<void> {
  await j.step(
    "delete_protection dryRun reports the rules it would remove and removes nothing (or is refused with a typed code)",
    async () => {
      const branch = await defaultBranchName(ctx);
      const reply = await send(ctx, "manage_branches", {
        action: "delete_protection",
        branch,
        dryRun: true,
      });
      const result = outcome(reply);
      if (!result.ok) {
        j.expect(
          ["PLAN_REQUIRED", "NOT_FOUND", "NOT_PROTECTED"].includes(result.code ?? ""),
          `delete_protection dryRun must succeed or be refused PLAN_REQUIRED|NOT_FOUND|NOT_PROTECTED, got [${result.code}] ${result.message.slice(0, 200)}`
        );
        return;
      }
      const preview = dataOf(result, "delete_protection dryRun");
      j.equal(preview.dryRun, true, "the answer says it was a preview");
      j.equal(preview.deleted, false, "a preview removes nothing");
    }
  );
}

// ---------------------------------------------------------------------------
// Agent fleet reads
// ---------------------------------------------------------------------------

async function fleetSection(ctx: SeedContext, j: JourneyRunner): Promise<void> {
  const projectId = need(ctx.shared, "project.id");
  const engineer = need(ctx.shared, "agents.engineerA");
  const task = need(ctx.shared, "work.tasks")[0];

  await j.step("get_activity lists the registered agents with their staleness", async () => {
    const page = listPage(
      (
        await ctx.client.call("agent_manage", {
          action: "get_activity",
          includeOffline: true,
          limit: 100,
        })
      ).data,
      "get_activity"
    );
    const mine = page.items.find((a) => a.id === engineer.agentId);
    j.expect(mine !== undefined, `get_activity must list the registered agent ${engineer.agentId}`);
    j.equal(typeof mine.isStale, "boolean", "an activity entry says whether the agent is stale");
    j.equal(typeof mine.completedToday, "number", "an activity entry counts today's completions");
  });

  await j.step(
    "get_metrics counts the fleet and agrees with get_activity on who is registered",
    async () => {
      const metrics = dataOf(
        await act(ctx, "agent_manage", { action: "get_metrics" }),
        "get_metrics"
      );
      j.expect(
        typeof metrics.totalAgents === "number" && metrics.totalAgents >= 4,
        `the seed registered four agents, metrics.totalAgents is ${JSON.stringify(metrics.totalAgents)}`
      );
      j.expect(
        Array.isArray(metrics.agents) &&
          metrics.agents.some(
            (a) => isRecord(a) && (a.agentId === engineer.agentId || a.id === engineer.agentId)
          ),
        "metrics list the registered engineer"
      );
      j.expect(
        typeof metrics.activeAgents === "number" &&
          metrics.activeAgents <= (metrics.totalAgents as number),
        "active agents cannot exceed registered agents"
      );
    }
  );

  await j.step(
    "converge_until_done plans an iteration and stops at the iteration cap",
    async () => {
      const plan = await act(ctx, "agent_manage", {
        action: "converge_until_done",
        projectId,
        iteration: 1,
        maxIterations: 3,
      });
      const body = dataOf(plan, "converge_until_done");
      j.expect(typeof body.done === "boolean", "a convergence plan says whether it is done");
      if (body.done === false) {
        j.expect(
          plan.nextActions.some(
            (n) =>
              n.tool === "agent_manage" &&
              n.args.action === "converge_until_done" &&
              n.args.iteration === 2
          ),
          "an unfinished plan recommends the next iteration"
        );
      }
      const capped = dataOf(
        await act(ctx, "agent_manage", {
          action: "converge_until_done",
          projectId,
          iteration: 4,
          maxIterations: 3,
        }),
        "converge cap"
      );
      j.equal(capped.done, true, "past the iteration cap the loop is done");
      j.expect(/max/i.test(String(capped.reason)), "the cap is named as the reason");
    }
  );

  await j.step(
    "Copilot: status and delegation answer, or are refused COPILOT_DISABLED when the integration is off",
    async () => {
      for (const args of [
        { action: "copilot_status", taskId: String(task.number) },
        { action: "delegate_to_copilot", taskId: String(task.number), dryRun: true },
      ]) {
        const result = outcome(await send(ctx, "agent_manage", args));
        if (result.ok) continue;
        j.equal(
          result.code,
          "COPILOT_DISABLED",
          `${args.action} is refused only because the integration is off (${result.message.slice(0, 200)})`
        );
        j.expect(
          /COPILOT_AGENT_ENABLED/.test(result.message),
          "the refusal names the setting that turns Copilot on"
        );
      }
    }
  );
}
