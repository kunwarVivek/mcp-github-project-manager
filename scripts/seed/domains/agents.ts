import {
  act,
  dataOf,
  entity,
  listAll,
  type Outcome,
  outcome,
  rec,
  agentRecord as registryRecord,
  send,
  str,
} from "../journeys/support";
import { isRecord, type Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import { defineDomain } from "../runtime/dag";
import { openPullRequest } from "../runtime/github";
import { pollUntil, sleep, tagged } from "../runtime/util";
import { type AgentRef, maybe, need, put } from "../state";

/**
 * Agent fleet lifecycle on the seeded project: registration and budgets, the
 * happy path (checkout -> heartbeat -> work product -> review -> approve),
 * dependency-aware claiming, the rejection loop, stale reclaim and budget
 * exhaustion. Waves run strictly in order in one server process; every wave
 * leaves all agents idle so the next one starts from a known state.
 *
 * The registry is repo-wide and persistent: agents are looked up by their
 * run-tagged name before registering, and the stale sweep tolerates stale
 * agents of other runs.
 */

const BLOCKED_LABEL = "blocked-demo";

/**
 * The agents domain draws from this run's work-breakdown tasks only: they carry a priority label,
 * the slip fixtures (overdue / tight milestones) do not. Without the filter the pool hands out a
 * slip fixture, the wave completes and closes it, and the manager journeys that need it open fail.
 */
const POOL_LABELS = ["priority:high", "priority:medium", "priority:low"];
const REVIEW_FEEDBACK =
  "Add a regression test for duplicate refund requests (idempotency key) before resubmitting.";
const BUDGET_TOKENS = 200_000;
const EXHAUSTION_TOKENS = 1_000;
/** 0.02 min = 1.2 s: short enough for a seed, long enough to be a real age. */
const STALE_TIMEOUT_MINUTES = 0.02;

type Tool = "agent_work" | "agent_manage" | "manage_issues";

interface Claim {
  number: number;
  taskId: string;
  title: string;
  result: Json;
}

function expect(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** An action that must succeed: its `data`. A refusal (`ok:false`) fails the wave. */
async function call(
  ctx: SeedContext,
  tool: Tool,
  action: string,
  args: Record<string, unknown>
): Promise<Json> {
  return dataOf(await act(ctx, tool, { action, ...args }), `${tool}/${action}`);
}

// ---------------------------------------------------------------------------
// Registry reads
// ---------------------------------------------------------------------------

async function agentRecord(ctx: SeedContext, agentId: string): Promise<Json> {
  return rec(await registryRecord(ctx, agentId), `agent ${agentId} in registry`);
}

async function expectIdle(ctx: SeedContext, agent: AgentRef, step: string): Promise<void> {
  const record = await agentRecord(ctx, agent.agentId);
  expect(
    record.status === "idle" && record.currentTaskId === undefined,
    `${step}: ${agent.name} should be idle with no claim, registry says status=${String(record.status)} currentTaskId=${String(record.currentTaskId)}`
  );
}

async function expectStatus(
  ctx: SeedContext,
  agent: AgentRef,
  status: string,
  step: string
): Promise<Json> {
  const record = await agentRecord(ctx, agent.agentId);
  expect(
    record.status === status,
    `${step}: ${agent.name} should be ${status}, registry says ${String(record.status)}`
  );
  return record;
}

async function issueStatus(ctx: SeedContext, issueNumber: number): Promise<unknown> {
  const issue = await entity(ctx, "manage_issues", { action: "get", issueId: String(issueNumber) });
  return issue.status;
}

async function expectClosed(ctx: SeedContext, issueNumber: number, step: string): Promise<void> {
  await pollUntil(
    `${step}: issue #${issueNumber} closed`,
    () => issueStatus(ctx, issueNumber),
    (status) => status === "closed",
    { timeoutMs: 20_000, everyMs: 2_000 }
  );
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

async function registerAgent(
  ctx: SeedContext,
  slug: string,
  role: "pm" | "engineer" | "reviewer",
  capabilities: string[]
): Promise<AgentRef> {
  const name = `acme-${slug}-${ctx.runId}`;
  const { items: agents } = await listAll(ctx, "agent_manage", {
    action: "list",
    role,
    view: "detail",
    limit: 100,
  });
  const existing = agents.find((a) => a.name === name);

  let agentId: string;
  if (isRecord(existing)) {
    agentId = str(existing.id, `existing agent ${name} id`);
  } else {
    const created = await call(ctx, "agent_work", "register", {
      name,
      role,
      runtime: "claude-code",
      capabilities,
      metadata: { seedRunId: ctx.runId },
    });
    agentId = str(created.id, `register ${name} id`);
    ctx.manifest.record({
      domain: "agents",
      kind: "agent",
      id: agentId,
      cleanup: { tool: "agent_manage", args: { action: "deregister", agentId } },
    });
  }

  const budget = await call(ctx, "agent_manage", "set_budget", {
    agentId,
    totalTokens: BUDGET_TOKENS,
    warningFraction: 0.8,
    hardStop: true,
  });
  expect(
    budget.totalTokens === BUDGET_TOKENS && budget.isExhausted === false,
    `set_budget ${name}: expected ${BUDGET_TOKENS} tokens and not exhausted, got ${JSON.stringify(budget).slice(0, 300)}`
  );
  return { agentId, name, role };
}

// ---------------------------------------------------------------------------
// Task claiming
// ---------------------------------------------------------------------------

function claimOf(result: Outcome, who: string): Claim {
  const data = isRecord(result.data) ? result.data : {};
  expect(
    result.ok && typeof data.issueNumber === "number",
    `${who}: checkout should claim a task, got ok=${String(result.ok)} [${String(result.code)}]: ${result.message}`
  );
  const number = data.issueNumber as number;
  return {
    number,
    taskId: String(number),
    title: typeof data.issueTitle === "string" ? data.issueTitle : "",
    result: data,
  };
}

/** A checkout attempt: the outcome, whether the task was handed out or the pool refused. */
async function checkout(
  ctx: SeedContext,
  agent: AgentRef,
  projectId: string,
  extra: Record<string, unknown> = {}
): Promise<Outcome> {
  return outcome(
    await send(ctx, "agent_work", {
      action: "checkout_task",
      agentId: agent.agentId,
      projectId,
      ...(extra.reviewQueue === true || extra.issueNumber !== undefined
        ? {}
        : { labels: POOL_LABELS }),
      ...extra,
    })
  );
}

/**
 * Claim any claimable task that is not part of the blocked chain, so a wave
 * never consumes the chain the dependency wave needs. When the product offers
 * a chain member first, it is released and a non-chain task assigned directly.
 */
async function claimOutsideChain(
  ctx: SeedContext,
  agent: AgentRef,
  projectId: string,
  chain: number[],
  tasks: number[]
): Promise<Claim> {
  const claim = claimOf(
    await checkout(ctx, agent, projectId, { skipBlocked: true, strategy: "oldest_first" }),
    agent.name
  );
  if (!chain.includes(claim.number)) return claim;

  ctx.log(`checkout offered chain task #${claim.number}; swapping for a non-chain task`);
  await call(ctx, "agent_work", "release_task", {
    agentId: agent.agentId,
    taskId: claim.taskId,
    reason: "seed: keep the blocked chain for the dependency wave",
  });
  const replacement = tasks.find((n) => !chain.includes(n));
  expect(replacement !== undefined, "work.tasks holds no task outside the blocked chain");
  return claimOf(
    await act(ctx, "agent_manage", {
      action: "assign_task",
      agentId: agent.agentId,
      projectId,
      taskId: String(replacement),
    }),
    `${agent.name} assign_task #${replacement}`
  );
}

/** The refusal `code` of a call, with a message that matches every pattern (it names the fix). */
async function expectRefusal(
  attempt: () => Promise<Outcome>,
  code: string,
  mustMention: RegExp[],
  what: string
): Promise<string> {
  const result = await attempt();
  expect(!result.ok, `${what}: expected a refusal but the call succeeded`);
  expect(result.code === code, `${what}: expected refusal ${code}, got ${String(result.code)}`);
  for (const pattern of mustMention) {
    expect(
      pattern.test(result.message),
      `${what}: refusal should match ${pattern}, got: ${result.message}`
    );
  }
  return result.message;
}

// ---------------------------------------------------------------------------
// Waves
// ---------------------------------------------------------------------------

interface Fleet {
  pm: AgentRef;
  engA: AgentRef;
  engB: AgentRef;
  reviewer: AgentRef;
  projectId: string;
  completed: number[];
}

/** One PR per claimed task, created through the GitHub API; it closes the task's issue. */
const prs = new Map<number, { branch: string; prNumber: number }>();

async function prFor(
  ctx: SeedContext,
  claim: Claim
): Promise<{ branch: string; prNumber: number }> {
  const known = prs.get(claim.number);
  if (known) return known;
  const pr = await openPullRequest(ctx, "agents", claim.number, `task-${claim.number}`);
  prs.set(claim.number, pr);
  return pr;
}

async function submitWork(
  ctx: SeedContext,
  agent: AgentRef,
  claim: Claim,
  tests: { passed: number; failed: number; total: number },
  summary: string
): Promise<void> {
  const pr = await prFor(ctx, claim);
  const product = await call(ctx, "agent_work", "submit_work_product", {
    agentId: agent.agentId,
    taskId: claim.taskId,
    branch: pr.branch,
    prNumber: pr.prNumber,
    commitShas: [],
    filesChanged: ["src/refunds/initiate.ts", "src/refunds/initiate.test.ts"],
    testsPassed: tests.passed,
    testsFailed: tests.failed,
    testsTotal: tests.total,
    summary,
  });
  const results = rec(product.testResults, "work product testResults");
  expect(
    results.total === tests.total && results.failed === tests.failed,
    `work product should record ${tests.passed}/${tests.total} passing, got ${JSON.stringify(results)}`
  );
}

/**
 * The strict loop for one task: the author hands it over with a work product whose PR closes the
 * issue, a different agent claims it from the review queue and approves, and the issue closes.
 * (`complete_task` is refused REVIEW_REQUIRED while the policy requires review.)
 */
async function deliverAndApprove(
  ctx: SeedContext,
  fleet: Fleet,
  author: AgentRef,
  claim: Claim,
  tests: { passed: number; failed: number; total: number },
  summary: string
): Promise<void> {
  const { reviewer, projectId } = fleet;
  await call(ctx, "agent_work", "heartbeat", {
    agentId: author.agentId,
    status: "working",
    taskId: claim.taskId,
    progress: 90,
  });
  await submitWork(ctx, author, claim, tests, summary);
  await call(ctx, "agent_work", "submit_for_review", {
    agentId: author.agentId,
    taskId: claim.taskId,
    summary,
  });
  const reviewClaim = claimOf(
    await checkout(ctx, reviewer, projectId, { reviewQueue: true }),
    `${reviewer.name} review queue`
  );
  expect(
    reviewClaim.number === claim.number,
    `reviewer should receive the submitted task #${claim.number} from the review queue, got #${reviewClaim.number}`
  );
  await call(ctx, "agent_work", "approve_task", {
    reviewerId: reviewer.agentId,
    taskId: claim.taskId,
    summary: "Meets the acceptance criteria",
  });
  await expectClosed(ctx, claim.number, "approve_task");
  await expectIdle(ctx, author, "after approval");
  await expectIdle(ctx, reviewer, "after approval");
}

/** Wave 1: the happy path, engineer to approved-and-closed. */
async function waveHappyPath(ctx: SeedContext, fleet: Fleet, chain: number[], tasks: number[]) {
  const { engA, reviewer, projectId } = fleet;
  const claim = await claimOutsideChain(ctx, engA, projectId, chain, tasks);
  await expectStatus(ctx, engA, "working", "after checkout");

  const taskContext = await call(ctx, "agent_work", "get_task_context", {
    taskId: claim.taskId,
  });
  const contextIssue = rec(taskContext.issue, "task context issue");
  expect(
    contextIssue.title === claim.title,
    `task context should describe the claimed task "${claim.title}", got "${String(contextIssue.title)}"`
  );

  await call(ctx, "agent_work", "heartbeat", {
    agentId: engA.agentId,
    status: "working",
    taskId: claim.taskId,
    progress: 40,
    progressSummary: "Endpoint implemented, tests in progress",
  });

  await submitWork(
    ctx,
    engA,
    claim,
    { passed: 12, failed: 0, total: 12 },
    "Implemented refund initiation endpoint with idempotency and 12 passing tests"
  );
  await call(ctx, "agent_work", "submit_for_review", {
    agentId: engA.agentId,
    taskId: claim.taskId,
    summary: "Ready for review",
  });
  await expectStatus(ctx, engA, "needs_review", "after submit_for_review");

  const reviewClaim = claimOf(
    await checkout(ctx, reviewer, projectId, { reviewQueue: true }),
    `${reviewer.name} review queue`
  );
  expect(
    reviewClaim.number === claim.number,
    `reviewer should receive the submitted task #${claim.number} from the review queue, got #${reviewClaim.number}`
  );

  const validation = await call(ctx, "agent_work", "validate_work_product", {
    taskId: claim.taskId,
  });
  expect(
    validation.valid === true && validation.recommendation === "approve",
    `validate_work_product should recommend approval of clean work, got ${JSON.stringify(validation).slice(0, 400)}`
  );

  await call(ctx, "agent_work", "approve_task", {
    reviewerId: reviewer.agentId,
    taskId: claim.taskId,
    summary: "Meets the acceptance criteria",
  });
  await expectClosed(ctx, claim.number, "approve_task");
  await expectIdle(ctx, engA, "after approval");
  await expectIdle(ctx, reviewer, "after approval");
  fleet.completed.push(claim.number);

  const usage = await call(ctx, "agent_manage", "record_usage", {
    agentId: engA.agentId,
    tokensUsed: 90_000,
  });
  expect(
    typeof usage.usedTokens === "number" &&
      usage.usedTokens >= 90_000 &&
      usage.isExhausted === false,
    `record_usage should add 90000 tokens without exhausting a ${BUDGET_TOKENS} budget, got ${JSON.stringify(usage).slice(0, 300)}`
  );
}

/** Wave 2: a blocked task is never handed out; completing the root unblocks the next. */
async function waveBlockedChain(ctx: SeedContext, fleet: Fleet, chain: number[]) {
  const { engA, engB, projectId } = fleet;
  const [root, second, third] = chain;
  expect(
    root !== undefined && second !== undefined && third !== undefined,
    `work.blockedChain needs 3 issues, got ${JSON.stringify(chain)}`
  );
  const labelled = (maybe(ctx.shared, "labels.all") ?? []).includes(BLOCKED_LABEL);
  const scope = labelled ? { labels: [BLOCKED_LABEL] } : {};

  let head = claimOf(
    await checkout(ctx, engB, projectId, { skipBlocked: true, strategy: "oldest_first", ...scope }),
    `${engB.name} skipBlocked`
  );
  expect(
    head.number !== second && head.number !== third,
    `skipBlocked checkout handed out blocked task #${head.number} (chain ${chain.join(" -> ")})`
  );
  if (head.number !== root) {
    ctx.log(`pool offered #${head.number} before chain root #${root}; assigning the root directly`);
    await call(ctx, "agent_work", "release_task", {
      agentId: engB.agentId,
      taskId: head.taskId,
      reason: "seed: take the chain root",
    });
    head = claimOf(
      await act(ctx, "agent_manage", {
        action: "assign_task",
        agentId: engB.agentId,
        projectId,
        taskId: String(root),
      }),
      `${engB.name} assign_task chain root #${root}`
    );
  }

  if (labelled) {
    const none = await checkout(ctx, engA, projectId, {
      skipBlocked: true,
      strategy: "oldest_first",
      labels: [BLOCKED_LABEL],
    });
    expect(
      !none.ok && none.code === "NO_TASK_AVAILABLE",
      `with the root in progress every other chain task is blocked; ${engA.name} must be refused NO_TASK_AVAILABLE, got ok=${String(none.ok)} [${String(none.code)}] ${JSON.stringify(none.data).slice(0, 200)}`
    );
    await expectIdle(ctx, engA, "after a checkout that found nothing claimable");
  }

  await call(ctx, "agent_work", "heartbeat", {
    agentId: engB.agentId,
    status: "blocked",
    taskId: head.taskId,
    blockerDescription: "Waiting on the ledger schema review",
  });
  await expectStatus(ctx, engB, "blocked", "after reporting blocked");

  await deliverAndApprove(
    ctx,
    fleet,
    engB,
    head,
    { passed: 9, failed: 0, total: 9 },
    "Root of the blocked chain completed"
  );
  fleet.completed.push(head.number);

  // Dependency state is eventually consistent: a refused checkout claims
  // nothing, so polling it is safe.
  const next = await pollUntil(
    `${engA.name} claims the task unblocked by #${head.number}`,
    () => checkout(ctx, engA, projectId, { skipBlocked: true, strategy: "oldest_first", ...scope }),
    (result) => result.ok,
    { timeoutMs: 30_000, everyMs: 6_000 }
  );
  const nextClaim = claimOf(next, `${engA.name} after unblock`);
  expect(
    nextClaim.number !== third,
    `#${third} is still blocked by #${second}; it must not be handed out`
  );
  if (labelled) {
    expect(
      nextClaim.number === second,
      `completing #${root} should make #${second} claimable, got #${nextClaim.number}`
    );
  }
  await deliverAndApprove(
    ctx,
    fleet,
    engA,
    nextClaim,
    { passed: 8, failed: 0, total: 8 },
    "Second task of the chain completed"
  );
  fleet.completed.push(nextClaim.number);
}

/** Wave 3: a rejection carries its feedback to whoever reworks the task. */
async function waveRejection(ctx: SeedContext, fleet: Fleet) {
  const { engA, reviewer, projectId } = fleet;
  const claimArgs = { skipBlocked: true, strategy: "oldest_first" };
  const claim = claimOf(await checkout(ctx, engA, projectId, claimArgs), engA.name);

  await submitWork(
    ctx,
    engA,
    claim,
    { passed: 5, failed: 2, total: 7 },
    "First attempt at the refund task, two tests still failing"
  );
  await call(ctx, "agent_work", "submit_for_review", {
    agentId: engA.agentId,
    taskId: claim.taskId,
  });
  const reviewClaim = claimOf(
    await checkout(ctx, reviewer, projectId, { reviewQueue: true }),
    `${reviewer.name} review queue`
  );
  expect(
    reviewClaim.number === claim.number,
    `reviewer should receive #${claim.number} from the review queue, got #${reviewClaim.number}`
  );

  const validation = await call(ctx, "agent_work", "validate_work_product", {
    taskId: claim.taskId,
  });
  expect(
    validation.valid === false && validation.recommendation === "reject",
    `validate_work_product should recommend rejecting failing tests, got ${JSON.stringify(validation).slice(0, 400)}`
  );

  await call(ctx, "agent_work", "reject_task", {
    reviewerId: reviewer.agentId,
    taskId: claim.taskId,
    feedback: REVIEW_FEEDBACK,
  });
  await expectIdle(ctx, engA, "after rejection");
  await expectIdle(ctx, reviewer, "after rejection");
  expect(
    (await issueStatus(ctx, claim.number)) !== "closed",
    `rejected task #${claim.number} must stay open`
  );

  // The author takes the task back by number, as the reject_task next call says. It happens before
  // the split: once the parent has open sub-issues it is a container and nobody can claim it.
  const rework = claimOf(
    await checkout(ctx, engA, projectId, { ...claimArgs, issueNumber: claim.number }),
    `${engA.name} rework`
  );
  expect(
    rework.number === claim.number,
    `the rejected task #${claim.number} should be claimed again by its author, got #${rework.number}`
  );
  const feedback = rec(rework.result.reworkFeedback, "checkout reworkFeedback");
  expect(
    typeof feedback.body === "string" && feedback.body.includes(REVIEW_FEEDBACK),
    `checkout should hand the reviewer's feedback to the engineer, got ${JSON.stringify(feedback).slice(0, 300)}`
  );
  // PM splits the rejected task; the sub-issue's handoff context must carry
  // the parent's rejection feedback and prior work product.
  const decomposed = await call(ctx, "agent_manage", "decompose_task", {
    projectId,
    taskId: claim.taskId,
    subtasks: [
      {
        title: tagged(ctx, "Refund idempotency key handling"),
        description: "Reject duplicate refund requests that reuse an idempotency key.",
        acceptanceCriteria: "Duplicate request returns the original refund",
      },
      {
        title: tagged(ctx, "Refund failure-path tests"),
        description: "Cover gateway timeouts and partial failures with regression tests.",
        acceptanceCriteria: "Failure paths are covered by passing tests",
      },
    ],
  });
  const subtasks = Array.isArray(decomposed.created) ? decomposed.created : [];
  expect(
    subtasks.length === 2,
    `decompose_task should create 2 sub-issues, got ${JSON.stringify(decomposed).slice(0, 300)}`
  );
  const subNumbers: number[] = [];
  for (const sub of subtasks) {
    const s = rec(sub, "decomposed subtask");
    expect(typeof s.number === "number", `subtask without an issue number: ${JSON.stringify(s)}`);
    const number = s.number as number;
    subNumbers.push(number);
    ctx.manifest.record({
      domain: "agents",
      kind: "issue",
      id: String(number),
      number,
      cleanup: {
        tool: "manage_issues",
        args: { action: "update", issueId: String(number), status: "closed" },
      },
    });
  }
  const firstSub = subNumbers[0];
  expect(firstSub !== undefined, "no sub-issue number recorded");
  const handoff = await call(ctx, "agent_work", "get_handoff_context", {
    taskId: String(firstSub),
  });
  const parentContext = rec(handoff.parentContext, `handoff parentContext for #${firstSub}`);
  expect(
    handoff.isSubtask === true &&
      parentContext.issueNumber === claim.number &&
      typeof parentContext.rejectionFeedback === "string" &&
      parentContext.rejectionFeedback.includes(REVIEW_FEEDBACK),
    `handoff context for sub-issue #${firstSub} should expose parent #${claim.number}'s rejection feedback, got ${JSON.stringify(handoff).slice(0, 500)}`
  );
  const prior = rec(parentContext.priorWorkProduct, "handoff priorWorkProduct");
  expect(
    isRecord(prior.tests) && prior.tests.failed === 2,
    `handoff should include the failing prior work product, got ${JSON.stringify(prior).slice(0, 300)}`
  );

  // The feedback reached the engineer at checkout; the split task is then delivered and approved.
  await deliverAndApprove(
    ctx,
    fleet,
    engA,
    rework,
    { passed: 7, failed: 0, total: 7 },
    "Rework done: regression test for duplicate refunds added"
  );
  await expectIdle(ctx, engA, "after rework");
  fleet.completed.push(rework.number);
}

/** Wave 4a: a silent agent's claim is reclaimed and the task re-enters the pool. */
async function waveStale(ctx: SeedContext, fleet: Fleet) {
  const { engA, engB, projectId } = fleet;
  const claimArgs = { skipBlocked: true, strategy: "oldest_first" };
  const claim = claimOf(await checkout(ctx, engB, projectId, claimArgs), engB.name);
  await expectStatus(ctx, engB, "working", "stale candidate holds a claim");

  await sleep(4_000);

  // namePattern scopes both sweeps to this run's agents (their names end with the run id), so a
  // parallel lane's agents, or another run's, are never touched.
  const dry = await call(ctx, "agent_manage", "reclaim_stale", {
    staleAfterMinutes: STALE_TIMEOUT_MINUTES,
    namePattern: ctx.runId,
    dryRun: true,
  });
  const dryDetails = Array.isArray(dry.details) ? dry.details : [];
  const planned = dryDetails.find((d) => isRecord(d) && d.agentId === engB.agentId);
  const plannedRec = rec(planned, `dry run should list ${engB.name}'s stale claim`);
  expect(
    dry.dryRun === true && dry.reclaimed === 0,
    `a dry run must not reclaim anything, got ${JSON.stringify({ dryRun: dry.dryRun, reclaimed: dry.reclaimed })}`
  );
  expect(
    plannedRec.taskId === claim.taskId &&
      plannedRec.title === claim.title &&
      typeof plannedRec.heartbeatAgeMinutes === "number",
    `stale detail should name task #${claim.number} "${claim.title}" with its heartbeat age, got ${JSON.stringify(plannedRec)}`
  );
  await expectStatus(ctx, engB, "working", "after a dry run");

  // The sweep covers the whole repo-wide registry: a stale claim of an earlier run whose board
  // claim cannot be cleared makes it RECLAIM_PARTIAL. That is acceptable only when the failures
  // are not this run's agent.
  const realOutcome = outcome(
    await send(ctx, "agent_manage", {
      action: "reclaim_stale",
      staleAfterMinutes: STALE_TIMEOUT_MINUTES,
      namePattern: ctx.runId,
    })
  );
  if (!realOutcome.ok) {
    expect(
      realOutcome.code === "RECLAIM_PARTIAL" &&
        !realOutcome.failures.some((f) => f.target.startsWith(`${engB.agentId}/`)),
      `reclaim_stale failed for ${engB.name}: [${String(realOutcome.code)}] ${JSON.stringify(realOutcome.failures)}`
    );
  }
  const real = rec(realOutcome.data, "reclaim_stale data");
  const realDetails = Array.isArray(real.details) ? real.details : [];
  expect(
    realDetails.some((d) => isRecord(d) && d.agentId === engB.agentId && d.taskId === claim.taskId),
    `reclaim_stale should return #${claim.number} from ${engB.name}, got ${JSON.stringify(real).slice(0, 400)}`
  );
  const afterReclaim = await expectStatus(ctx, engB, "offline", "after reclaim");
  expect(
    afterReclaim.currentTaskId === undefined,
    `reclaimed agent must not keep its claim, registry says ${String(afterReclaim.currentTaskId)}`
  );
  const others = (typeof real.reclaimed === "number" ? real.reclaimed : 0) - 1;
  if (others > 0) ctx.log(`the sweep also reclaimed ${others} stale claim(s) from earlier runs`);

  // The reclaimed task is claimable again by a live engineer.
  const again = claimOf(
    await checkout(ctx, engA, projectId, claimArgs),
    `${engA.name} after reclaim`
  );
  expect(
    again.number === claim.number,
    `reclaimed task #${claim.number} should be first in the pool again, got #${again.number}`
  );
  await call(ctx, "agent_work", "release_task", {
    agentId: engA.agentId,
    taskId: again.taskId,
    reason: "seed: stale-reclaim check finished",
  });
  await expectIdle(ctx, engA, "after releasing the reclaimed task");
}

/** Wave 4b: an exhausted budget refuses checkout with a message naming the fix. */
async function waveBudget(ctx: SeedContext, fleet: Fleet) {
  const { reviewer, projectId } = fleet;
  await expectIdle(ctx, reviewer, "before exhausting its budget");

  await call(ctx, "agent_manage", "set_budget", {
    agentId: reviewer.agentId,
    totalTokens: EXHAUSTION_TOKENS,
    warningFraction: 0.8,
    hardStop: true,
  });
  const exhausted = await call(ctx, "agent_manage", "record_usage", {
    agentId: reviewer.agentId,
    tokensUsed: EXHAUSTION_TOKENS,
  });
  expect(
    exhausted.isExhausted === true,
    `${EXHAUSTION_TOKENS} tokens used of ${EXHAUSTION_TOKENS} should exhaust the budget, got ${JSON.stringify(exhausted).slice(0, 300)}`
  );

  await expectRefusal(
    () => checkout(ctx, reviewer, projectId, { reviewQueue: true }),
    "BUDGET_EXHAUSTED",
    [/budget/i, /set_budget/],
    "checkout with an exhausted budget"
  );
  const status = await call(ctx, "agent_manage", "get_budget", { agentId: reviewer.agentId });
  expect(
    status.isExhausted === true,
    `get_budget should report exhausted: ${JSON.stringify(status)}`
  );

  // The fix the refusal names must work.
  const restored = await call(ctx, "agent_manage", "set_budget", {
    agentId: reviewer.agentId,
    totalTokens: BUDGET_TOKENS,
    warningFraction: 0.8,
    hardStop: true,
  });
  expect(
    restored.isExhausted === false,
    `raising the budget should lift the exhaustion, got ${JSON.stringify(restored).slice(0, 300)}`
  );
}

export const domain = defineDomain({
  name: "agents",
  dependsOn: ["work-breakdown"],
  tiers: ["smoke", "full"],
  estimatePoints: { smoke: 100, full: 120 },
  async run(ctx) {
    const projectId = need(ctx.shared, "project.id");
    const chain = need(ctx.shared, "work.blockedChain");
    const tasks = need(ctx.shared, "work.tasks").map((t) => t.number);

    // Idempotent: the heartbeat and claim fields must exist on the project.
    await call(ctx, "agent_manage", "setup_fields", { projectId });

    const pm = await registerAgent(ctx, "pm", "pm", ["planning", "triage"]);
    const engA = await registerAgent(ctx, "eng-1", "engineer", ["typescript", "api", "payments"]);
    const engB = await registerAgent(ctx, "eng-2", "engineer", [
      "typescript",
      "ledger",
      "postgres",
    ]);
    const reviewer = await registerAgent(ctx, "reviewer", "reviewer", ["code-review", "security"]);
    put(ctx.shared, "agents.pm", pm);
    put(ctx.shared, "agents.engineerA", engA);
    put(ctx.shared, "agents.engineerB", engB);
    put(ctx.shared, "agents.reviewer", reviewer);

    const { items: listed } = await listAll(ctx, "agent_manage", { action: "list", limit: 100 });
    const registered = listed.filter(
      (a) => typeof a.name === "string" && a.name.endsWith(ctx.runId)
    );
    expect(
      registered.length === 4,
      `registry should list this run's 4 agents, found ${registered.length}`
    );

    const fleet: Fleet = { pm, engA, engB, reviewer, projectId, completed: [] };
    const publish = () => put(ctx.shared, "agents.completedTasks", fleet.completed);

    try {
      ctx.log("wave 1: happy path");
      await waveHappyPath(ctx, fleet, chain, tasks);
      publish();
      if (ctx.tier === "smoke") return;

      ctx.log("wave 2: blocked chain");
      await waveBlockedChain(ctx, fleet, chain);
      publish();

      ctx.log("wave 3: rejection loop");
      await waveRejection(ctx, fleet);
      publish();

      ctx.log("wave 4: stale reclaim and budget exhaustion");
      await waveStale(ctx, fleet);
      await waveBudget(ctx, fleet);
    } finally {
      publish();
    }
  },
});
