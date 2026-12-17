import { expect, vi } from "vitest";
import type { ActionOutcome } from "../../../domain/contract";
import { MCPToolTestUtils } from "../utils/MCPToolTestUtils";
import { isRecord, type JsonObject } from "../utils/payload";

/**
 * End-to-end tests for the Agent Orchestration tools.
 *
 * These tests exercise the full agent lifecycle through the real MCP
 * interface against live GitHub:
 *
 *   1. Tool presence + schema compliance
 *   2. Project + agent field provisioning (setup_agent_fields)
 *   3. Registry: register / list / deregister
 *   4. Happy path: checkout → context → heartbeat → work product → review queue checkout → approve
 *   5. Budgets: set / status / record_usage / hard-stop checkout refusal
 *   6. Self-healing: reclaim_stale_tasks (crash recovery)
 *   7. PM coordination action discovery: swarm status / rebalance / converge
 *   8. Metrics: get_agent_metrics
 *   9. Product-level lifecycle scenarios, asserted on the resulting GitHub
 *      state (issue state, Project V2 claim fields, issue comments): the
 *      worker loop, the rejection path, crash recovery, the PM flow
 *      (assign_task / smart_assign / get_swarm_status), concurrent checkouts
 *      and the budget hard stop.
 *  10. PM convergence and workload scenarios, each in its own project:
 *      rebalance_workload (stale owner → idle capable agent),
 *      converge_project with a reviewer (lifecycle approve / reject) and
 *      without one (fallback path), converge_until_done (terminates and
 *      reports a converged project).
 *  11. Native blockers (add_blocker / list_dependencies / remove_blocker) and
 *      checkout_task {skipBlocked}, and checkout_task {view} (a view
 *      without a sort order falls back to the strategy; GitHub's API cannot
 *      set a view's sort, so the sort-order pick is covered by unit tests).
 * Tool mapping: All tests use compound tools with action-based routing:
 * - agent_work: register, checkout_task, release_task, complete_task, heartbeat, submit_work_product, ...
 * - agent_manage: list, deregister, get_activity, ...
 * - manage_project: create, add_item, setup_agent_fields, ...
 * - manage_issues: create, ...
 *
 * Contract: every action answers an ActionOutcome `{ok, code?, data, nextActions}`
 * (ADR-013); a business refusal is `ok: false` with a stable `code`, asserted
 * with `refused()`. The suite runs under the strict review gate (a task closes
 * only through `submit_for_review` + a different agent's `approve_task`). A
 * linked PR needs a git branch the product cannot create, so `requireLinkedPr`
 * is switched off after the PR_REQUIRED refusals are asserted and the team's
 * policy is restored in afterAll. The default project is the server's
 * `PROJECT_ID` (proved with a second server); with neither it, nor `projectId`,
 * a project-scoped call fails `PROJECT_REQUIRED`.
 *
 * They require real GitHub credentials (GITHUB_TOKEN / GITHUB_OWNER /
 * GITHUB_REPO) and skip gracefully when they are missing or fake. Run with:
 *
 *   npm run build && npm run test:e2e:tools:real:agent
 */

// Check for real credentials (not fake test tokens from setup.ts)
const hasRealCredentials = (): boolean => {
  const token = process.env.GITHUB_TOKEN;
  const owner = process.env.GITHUB_OWNER;
  const repo = process.env.GITHUB_REPO;

  if (!token || token === "test-token" || token === "") return false;
  if (!owner || owner === "test-owner") return false;
  if (!repo || repo === "test-repo") return false;
  return true;
};

/**
 * Pull the structured payload out of an MCP tool response.
 *
 * The server wraps results at two levels: the MCP layer adds a top-level
 * `structuredContent`, and granular executors return `{ content, structuredContent }`
 * which then gets re-wrapped. Service-backed compound actions (e.g.
 * manage_project/create) return the payload directly in the top-level
 * `structuredContent`. This helper unwraps recursively until it finds the
 * actual payload in either shape.
 */
function data<T extends object = JsonObject>(response: unknown): T {
  const unwrapped = unwrapPayload(response);
  // Contract v2 (ADR-013): an action answers `{ ok, code?, data, nextActions }`, a refusal included
  // (its `data` carries the explanation); the data is the payload.
  const payload =
    isRecord(unwrapped) && typeof unwrapped.ok === "boolean" && "data" in unwrapped
      ? unwrapped.data
      : unwrapped;
  if (typeof payload !== "object" || payload === null) {
    throw new Error(`Expected the tool payload to be JSON, got ${JSON.stringify(payload)}`);
  }
  return payload as T;
}

/** The ActionOutcome envelope of a tool response; fails when the response is not one. */
function outcomeOf(response: unknown): ActionOutcome {
  const unwrapped = unwrapPayload(response);
  if (!isRecord(unwrapped) || typeof unwrapped.ok !== "boolean") {
    throw new Error(`Expected an ActionOutcome, got ${JSON.stringify(unwrapped)}`);
  }
  return unwrapped as unknown as ActionOutcome;
}

/** The payload of an action that must have succeeded: `ok:false` fails with the code and the explanation. */
function ok<T extends object = JsonObject>(response: unknown): T {
  const outcome = outcomeOf(response);
  if (!outcome.ok) {
    throw new Error(`Action was refused (${outcome.code}): ${JSON.stringify(outcome)}`);
  }
  return data<T>(response);
}

/** An action that must have been refused with `code` (a typed business refusal, never a thrown error). */
function refused(response: unknown, code: string): ActionOutcome {
  const outcome = outcomeOf(response);
  expect(outcome.ok).toBe(false);
  expect(outcome.code).toBe(code);
  return outcome;
}

// The shapes of the tool payloads this suite reads. They describe only the
// members the assertions touch; `data<T>` checks the payload is a JSON
// object or array and the assertions check the members.
interface IssueRef {
  id: string;
  number: number;
}
interface ProjectRef {
  id: string;
  title?: string;
}
interface FieldSetup {
  created?: string[];
  existing?: string[];
}
interface AgentRecord {
  id: string;
  name?: string;
  role?: string;
  status?: string;
  currentTaskId?: string;
  metadata?: { heartbeatHistory?: unknown; progress?: unknown };
}
interface ActivityEntry {
  agent: { id: string; status?: string };
  currentTask?: { progress?: number; branch?: string };
  heartbeatSource?: string;
  lastHeartbeat?: string;
  heartbeatHistory?: unknown;
}
interface SwarmEntry {
  id: string;
  status: string;
  health: string;
  currentTask: { id: string; title?: string } | null;
}
interface Swarm {
  totalAgents: number;
  agents: { items: SwarmEntry[] };
  [state: string]: unknown;
}
interface TaskContext {
  issue: { number?: number; id?: string; title?: string };
  acceptanceCriteria?: string[];
  branchSuggestion?: string;
}
interface StaleDetail {
  agentId: string;
  taskId: string;
}
interface Reclaimed {
  reclaimed: number;
  details?: StaleDetail[];
}
interface ConvergeReport {
  approved: Array<{ issue: number }>;
  rejected: Array<{ issue: number; findings: string[] }>;
  decomposed?: Array<{ subtasks: Array<string | number> }>;
  [member: string]: unknown;
}
interface CheckoutResult {
  success: boolean;
  issueNumber?: number;
  issueTitle?: string;
  reworkFeedback?: { body: string; rejectedAt: string };
  [member: string]: unknown;
}
interface Dependency {
  blockingIssueNumber: number;
  state: string;
}
interface ViewSummary {
  id: string;
  sortBy?: unknown[];
}

function unwrapPayload(response: unknown): unknown {
  if (!isRecord(response)) return response;

  // Unwrap executor double-wrap: structuredContent: { content, structuredContent }
  if (response.structuredContent) {
    const inner = response.structuredContent;
    if (isRecord(inner) && inner.structuredContent !== undefined) {
      return unwrapPayload(inner);
    }
    return inner;
  }

  // Fall back to parsing the text blob if structuredContent is absent
  const first = Array.isArray(response.content) ? response.content[0] : undefined;
  if (isRecord(first) && typeof first.text === "string" && first.text) {
    try {
      return unwrapPayload(JSON.parse(first.text));
    } catch {
      // not JSON — return raw text
      return first.text;
    }
  }

  return response;
}

/**
 * Create an issue and add it to a project.
 *
 * The product-level scenarios below need a project whose pool contains only
 * the issues they create, so that `checkout_task` is deterministic.
 */
async function createIssueInProject(
  client: MCPToolTestUtils,
  projectId: string,
  title: string,
  description: string
): Promise<{ id: string; number: number }> {
  const issue = data<IssueRef>(
    await client.callOutcomeData("manage_issues", {
      action: "create",
      title,
      description,
      labels: [],
      assignees: [],
    })
  );

  await client.callOutcomeData("manage_project", {
    action: "add_item",
    projectId,
    contentId: issue.id,
    contentType: "issue",
  });

  // GitHub lists a project's items eventually: right after addProjectV2ItemById
  // the item is not yet returned by `ProjectV2.items` (measured: 2-3 s), and
  // the PM actions (smart_assign, converge_*) enumerate a project through
  // exactly that listing. Wait until the item is visible so a scenario starts
  // from a pool every read path agrees on.
  vi.useRealTimers();
  try {
    // The lag is 2-3 s: sleep first, then poll sparsely (each poll is a
    // full GraphQL item listing and the hourly budget is shared).
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const deadline = Date.now() + 45000;
    while ((await client.getProjectItemFieldValues(projectId, issue.id)) === null) {
      if (Date.now() > deadline) {
        throw new Error(`Issue #${issue.number} never became listable in project ${projectId}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  } finally {
    vi.useFakeTimers();
  }
  return { id: issue.id, number: issue.number };
}

/** Register an agent through the MCP surface and return its id. */
async function registerAgent(
  client: MCPToolTestUtils,
  name: string,
  role: "engineer" | "reviewer" | "pm" | "qa" | "designer" | "devops" | "general",
  capabilities: string[] = []
): Promise<string> {
  const agent = ok<AgentRecord>(
    await client.callTool("agent_work", {
      action: "register",
      name,
      role,
      runtime: "claude-code",
      capabilities,
    })
  );
  return agent.id;
}

/**
 * Create a dedicated project with the agent fields provisioned.
 *
 * Each PM / blocker / view scenario owns its project so the claiming pool
 * holds exactly the issues the scenario creates and the assertions are
 * deterministic regardless of what other scenarios (or other runs) left in
 * the repository.
 */
async function createScenarioProject(client: MCPToolTestUtils, title: string): Promise<string> {
  const project = data<ProjectRef>(
    await client.callOutcomeData("manage_project", {
      action: "create",
      title,
      description: "E2E dedicated scenario project",
      owner: process.env.GITHUB_OWNER || "test-owner",
      visibility: "private",
    })
  );
  expect(project.id).toBeDefined();
  createdProjectIds.push(project.id);

  const fields = ok<FieldSetup>(
    await client.callTool("agent_manage", { action: "setup_fields", projectId: project.id })
  );
  const present = new Set([...(fields.created ?? []), ...(fields.existing ?? [])]);
  for (const fieldName of AGENT_FIELD_NAMES) {
    expect(present.has(fieldName)).toBe(true);
  }
  return project.id;
}

/** Close an issue through the MCP surface (scenario cleanup). */
async function closeIssue(client: MCPToolTestUtils, issueId: string): Promise<void> {
  await client.callOutcomeData("manage_issues", { action: "update", issueId, status: "closed" });
}

/** A checkout that must claim `issueNumber`; fails with the refusal code otherwise. */
async function claim(
  client: MCPToolTestUtils,
  args: Record<string, unknown>,
  issueNumber: number
): Promise<CheckoutResult> {
  const result = ok<CheckoutResult>(
    await client.callTool("agent_work", { action: "checkout_task", ...args })
  );
  expect(result.issueNumber).toBe(issueNumber);
  return result;
}

/** Submit a work product (and nothing else) for a task the agent holds. The policy gate for linked PRs is off for the run. */
async function submitWorkProduct(
  client: MCPToolTestUtils,
  agentId: string,
  issueNumber: number,
  testsFailed: number
): Promise<void> {
  const product = ok(
    await client.callTool("agent_work", {
      action: "submit_work_product",
      agentId,
      taskId: String(issueNumber),
      filesChanged: [`src/e2e-${issueNumber}.ts`],
      testsPassed: 1,
      testsFailed,
      testsTotal: 1 + testsFailed,
      summary: `Work product for #${issueNumber}`,
    })
  );
  expect(product.id).toBeDefined();
}

/** Hand a held task over for review (the agent holds it, a work product is recorded). */
async function submitForReview(
  client: MCPToolTestUtils,
  agentId: string,
  issueNumber: number
): Promise<void> {
  ok(
    await client.callTool("agent_work", {
      action: "submit_for_review",
      agentId,
      taskId: String(issueNumber),
      summary: "Ready for review",
    })
  );
}

/** Every registered agent, in full (the registry holds far fewer than 100 under the test's cleanup). */
async function listAgents(client: MCPToolTestUtils): Promise<AgentRecord[]> {
  return (await client.callListItems("agent_manage", {
    action: "list",
    view: "detail",
    limit: 100,
  })) as AgentRecord[];
}

/** The registry record of an agent, read through agent_manage list. */
async function registryEntry(
  client: MCPToolTestUtils,
  agentId: string
): Promise<AgentRecord | undefined> {
  return (await listAgents(client)).find((a) => a.id === agentId);
}

/** The activity row of an agent (`get_activity` in the detail view: heartbeat source, progress, branch). */
async function activityEntry(
  client: MCPToolTestUtils,
  agentId: string
): Promise<ActivityEntry | undefined> {
  const rows = (await client.callListItems("agent_manage", {
    action: "get_activity",
    includeOffline: true,
    view: "detail",
    limit: 100,
  })) as ActivityEntry[];
  return rows.find((row) => row.agent.id === agentId);
}

/** The team's work-loop policy as the server reports it. */
async function workLoopPolicy(
  client: MCPToolTestUtils
): Promise<{ requireReview: boolean; requireLinkedPr: boolean }> {
  const policy = data<{ team: { workLoop: { requireReview: boolean; requireLinkedPr: boolean } } }>(
    await client.callTool("system", { action: "policy" })
  );
  return policy.team.workLoop;
}

/** Set the team's work-loop gates; returns the policy now in force. */
async function setWorkLoop(
  client: MCPToolTestUtils,
  workLoop: { requireReview?: boolean; requireLinkedPr?: boolean }
): Promise<void> {
  const effective = ok<{
    team: { workLoop: { requireReview: boolean; requireLinkedPr: boolean } };
  }>(await client.callTool("system", { action: "update_policy", workLoop }));
  for (const [gate, value] of Object.entries(workLoop)) {
    expect(effective.team.workLoop[gate as "requireReview" | "requireLinkedPr"]).toBe(value);
  }
}

/**
 * Finish a held task the way a lone agent does when the team's review gate is off:
 * `complete_task` closes the issue and clears the claim. The gate is switched off
 * for this call only; the scenarios that test the review path leave it on.
 */
async function completeWithoutReview(
  client: MCPToolTestUtils,
  agentId: string,
  issueNumber: number,
  summary: string
): Promise<void> {
  await setWorkLoop(client, { requireReview: false });
  try {
    ok(
      await client.callTool("agent_work", {
        action: "complete_task",
        agentId,
        taskId: String(issueNumber),
        summary,
        closeIssue: true,
        autoCheckoutNext: false,
      })
    );
  } finally {
    await setWorkLoop(client, { requireReview: true });
  }
}

/** Every project this run created: deleted in afterAll. */
const createdProjectIds: string[] = [];

const AGENT_FIELD_NAMES = [
  "agent_claimed_by",
  "agent_claimed_at",
  "agent_started_at",
  "agent_status",
  "agent_work_branch",
  "agent_pr_number",
  "agent_heartbeat_at",
  "agent_progress",
];

// The MCP server exposes compound tools (progressive disclosure); the agent
// actions are reachable via agent_work (task lifecycle) + agent_manage
// (administration), and the project/issue primitives via manage_project /
// manage_issues.
const AGENT_COMPOUND_TOOLS = ["agent_work", "agent_manage"];
const AGENT_COMPOUND_ACTIONS: Record<string, string[]> = {
  agent_work: [
    "register",
    "checkout_task",
    "release_task",
    "complete_task",
    "heartbeat",
    "check_work_status",
    "get_task_context",
    "submit_work_product",
    "withdraw_submission",
    "submit_for_review",
    "approve_task",
    "reject_task",
  ],
  agent_manage: [
    "list",
    "deregister",
    "get_activity",
    "get_budget",
    "set_budget",
    "reclaim_stale",
    "record_usage",
    "get_metrics",
    "setup_fields",
    "get_swarm_status",
    "rebalance_workload",
    "converge_project",
    "converge_until_done",
    "assign_task",
    "smart_assign",
    "attention",
    "fleet_budget",
    "list_work_products",
    "release_claim",
  ],
};

/**
 * The live API is slow: a single tool call that creates a project, a field or
 * an agent can take 10-25 seconds. The global test timeout is 10s, which is
 * right for the unit suites and too short here - the failures were timeouts,
 * not broken behaviour. A scenario that drives a whole lifecycle makes a
 * dozen live calls, so the budget per test is two minutes.
 */
vi.setConfig({ testTimeout: 120000 });

/**
 * Test tiers. A full live run costs ~4,500 of the 5,000 GraphQL points/hour,
 * so the suite is tiered on E2E_TIER:
 *
 *   smoke  the product spine only (surface, setup_fields, register, checkout,
 *          heartbeat, submit_for_review, review-queue checkout, approve,
 *          closed issue + cleared claim, deregister).
 *   full   (default) everything.
 *
 * The smoke tests are self-sufficient: every `fullIt` test is skipped in the
 * smoke tier and no smoke test reads state that a `fullIt` test produces.
 */
const E2E_TIER = process.env.E2E_TIER ?? "full";
if (E2E_TIER !== "smoke" && E2E_TIER !== "full") {
  throw new Error(`E2E_TIER must be "smoke" or "full", got "${E2E_TIER}"`);
}
const fullIt = it.skipIf(E2E_TIER === "smoke");
const smokeOnlyIt = it.skipIf(E2E_TIER !== "smoke");

describe("Agent Orchestration Tools E2E", () => {
  let utils: MCPToolTestUtils | undefined;

  // Unique per run: Date.now() is frozen by setup.ts's fake timers in all
  // modes, so append a random suffix to stay unique across runs.
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let projectId = "";
  let engineerAgentId = "";
  let reviewerAgentId = "";
  let reclaimAgentId = "";
  const registeredAgentIds: string[] = [];

  // Happy-path lifecycle state
  let happyTaskId = "";
  let happyIssueNumber = 0;
  let happyIssueId = "";

  // Reclaim lifecycle state
  let reclaimTaskId = "";
  let reclaimIssueId = "";

  // The team's work-loop policy before the run (restored in afterAll) and the issues
  // outside any scenario project this run opened (closed in afterAll).
  let originalWorkLoop: { requireReview: boolean; requireLinkedPr: boolean } | undefined;
  const strayIssueIds: string[] = [];
  // The pool fixtures of the happy path, and the server whose PROJECT_ID names the project.
  let decoyIssueNumber = 0;
  let epicIssueNumber = 0;
  let defaultProjectUtils: MCPToolTestUtils | undefined;

  beforeAll(async () => {
    if (!hasRealCredentials()) {
      console.log("Skipping Agent Orchestration Tools E2E - missing real GitHub credentials");
      return;
    }

    // No default project: the suite proves PROJECT_REQUIRED, and names every project it uses.
    utils = new MCPToolTestUtils();
    await utils.startServer({ PROJECT_ID: "" });
  }, 30000);

  afterAll(async () => {
    // Best-effort cleanup: deregister every agent created by this run so the
    // shared agent registry (registry.json on the agent-registry branch) doesn't accumulate across test runs,
    // close the stray issues and put the team's work-loop policy back.
    if (utils) {
      for (const agentId of registeredAgentIds) {
        try {
          await utils.callTool("agent_manage", { action: "deregister", agentId });
        } catch {
          // ignore cleanup failures
        }
      }
      for (const issueId of strayIssueIds) {
        try {
          await closeIssue(utils, issueId);
        } catch {
          // ignore cleanup failures
        }
      }
      await defaultProjectUtils?.stopServer();
      for (const id of createdProjectIds) {
        try {
          await utils.callTool("manage_project", { action: "delete", projectId: id });
        } catch {
          // ignore cleanup failures
        }
      }
      if (originalWorkLoop) {
        try {
          await setWorkLoop(utils, originalWorkLoop);
        } catch (error) {
          console.error(
            `Could not restore the work-loop policy ${JSON.stringify(originalWorkLoop)}: ${String(error)}`
          );
        }
      }
      await utils.stopServer();
    }
  }, 90000);

  // ────────────────────────────────────────────────────────────────────────
  // 1. Tool presence + schema compliance
  // ────────────────────────────────────────────────────────────────────────

  it("should expose the agent compound tools and their actions over MCP", async () => {
    if (!utils) {
      console.log("Skipping: utils not initialized (missing credentials)");
      return;
    }

    const tools = await utils.listTools();

    // Compound tools are listed with full schema
    for (const toolName of AGENT_COMPOUND_TOOLS) {
      const tool = tools.find((t) => t.name === toolName);
      expect(tool).toBeDefined();
      expect(tool?.name).toBe(toolName);
      expect(tool?.description).toBeDefined();
      expect(tool?.inputSchema).toBeDefined();
    }

    // discover_tools catalogs every agent action
    const catalog = data(await utils.callTool("discover_tools", { domain: "agents" }));
    expect(catalog.actions).toBeDefined();
    for (const actions of Object.values(AGENT_COMPOUND_ACTIONS)) {
      for (const action of actions) {
        expect(catalog.actions).toContain(action);
      }
    }
  });

  it("should not list granular agent tool names and should point a legacy call at its compound action", async () => {
    if (!utils) {
      console.log("Skipping: utils not initialized (missing credentials)");
      return;
    }

    const tools = await utils.listTools();
    const names = tools.map((t) => t.name);
    for (const granular of ["register_agent", "checkout_task", "get_agent_metrics"]) {
      expect(names).not.toContain(granular);
    }

    // A legacy name is not executed; the error names the call that replaces it.
    await expect(utils.callToolRaw("register_agent", {})).rejects.toThrow(
      /agent_work.*"action": "register"/
    );
  });

  it("should reject invalid checkout strategy enums", async () => {
    if (!utils) {
      console.log("Skipping: utils not initialized (missing credentials)");
      return;
    }

    // MCP v2 reports a schema violation as a TOOL error result
    // (`{content, isError: true}`), not as a JSON-RPC error: a bad argument
    // is a tool failure the model can recover from, a protocol error is
    // reserved for protocol faults. The old expectation (a rejected promise)
    // belonged to the v1 era.
    const raw = await utils.callToolRaw("agent_work", {
      action: "checkout_task",
      agentId: "agent-x",
      strategy: "not_a_strategy",
    });

    expect(raw.isError).toBe(true);
    const block = raw.content[0];
    expect(block?.type === "text" ? block.text : "").toMatch(/strategy|validation|allowed values/i);
  });

  // ────────────────────────────────────────────────────────────────────────
  // 2. Project + agent field provisioning
  // ────────────────────────────────────────────────────────────────────────

  it("should create a project for the agent lifecycle", async () => {
    if (!utils) return;

    const result = data<ProjectRef>(
      await utils.callOutcomeData("manage_project", {
        action: "create",
        title: `E2E Agent Project ${runId}`,
        description: "E2E test project for agent orchestration",
        owner: process.env.GITHUB_OWNER || "test-owner",
        visibility: "private",
      })
    );
    expect(result.id).toBeDefined();
    expect(result.title).toContain("E2E Agent Project");
    projectId = result.id;
    createdProjectIds.push(projectId);
  });

  it("should provision agent fields idempotently (setup_fields)", async () => {
    if (!utils || !projectId) return;

    const result = ok<FieldSetup>(
      await utils.callTool("agent_manage", { action: "setup_fields", projectId })
    );
    const present = new Set([...(result.created ?? []), ...(result.existing ?? [])]);
    for (const fieldName of AGENT_FIELD_NAMES) {
      expect(present.has(fieldName)).toBe(true);
    }

    // Second call must be a no-op (idempotent)
    const again = ok<FieldSetup>(
      await utils.callTool("agent_manage", { action: "setup_fields", projectId })
    );
    expect(again.created ?? []).toHaveLength(0);
  });

  // ────────────────────────────────────────────────────────────────────────
  // 3. Registry
  // ────────────────────────────────────────────────────────────────────────

  it("should register an engineer agent", async () => {
    if (!utils) return;

    const agent = ok<AgentRecord>(
      await utils.callTool("agent_work", {
        action: "register",
        name: `e2e-engineer-${runId}`,
        role: "engineer",
        runtime: "claude-code",
        capabilities: ["typescript", "testing"],
        budgetTokens: 500000,
      })
    );
    expect(agent.id).toBeDefined();
    expect(agent.name).toContain("e2e-engineer");
    expect(agent.status).toBe("idle");

    engineerAgentId = agent.id;
    registeredAgentIds.push(engineerAgentId);
  });

  it("should register a reviewer agent", async () => {
    if (!utils) return;

    const agent = ok<AgentRecord>(
      await utils.callTool("agent_work", {
        action: "register",
        name: `e2e-reviewer-${runId}`,
        role: "reviewer",
        runtime: "claude-code",
      })
    );
    expect(agent.id).toBeDefined();
    expect(agent.role).toBe("reviewer");

    reviewerAgentId = agent.id;
    registeredAgentIds.push(reviewerAgentId);
  });

  fullIt("should list agents including the newly registered ones", async () => {
    if (!utils || !engineerAgentId || !reviewerAgentId) return;

    // A list is a ListResult: items + total + paging (ADR-013), summary rows by default.
    const page = data<{
      items: Array<{ id: string; role: string; status: string }>;
      total?: number;
      pageInfo: { hasMore: boolean };
      view: string;
    }>(await utils.callTool("agent_manage", { action: "list", limit: 100 }));
    expect(page.view).toBe("summary");
    expect(page.total ?? page.items.length).toBeGreaterThanOrEqual(2);

    const engineer = page.items.find((a) => a.id === engineerAgentId);
    const reviewer = page.items.find((a) => a.id === reviewerAgentId);
    expect(engineer).toMatchObject({ role: "engineer", status: "idle" });
    expect(reviewer).toMatchObject({ role: "reviewer", status: "idle" });

    // `role` narrows the list.
    const reviewers = await utils.callListItems("agent_manage", {
      action: "list",
      role: "reviewer",
      limit: 100,
    });
    expect(reviewers.map((a) => (a as { id: string }).id)).toContain(reviewerAgentId);
    expect(reviewers.map((a) => (a as { id: string }).id)).not.toContain(engineerAgentId);
  });

  // ────────────────────────────────────────────────────────────────────────
  // 4. Happy-path lifecycle (the strict review gate, the PROJECT_ID default,
  //    the claim pool)
  // ────────────────────────────────────────────────────────────────────────

  it("should create the issues of the claim pool: one outside the project, an epic with a child, and the task", async () => {
    if (!utils || !projectId) return;

    // The default gates: review required, a closing PR required. The suite switches the PR gate
    // off further down (a PR needs a git branch the product cannot create) and puts it back.
    originalWorkLoop = await workLoopPolicy(utils);
    await setWorkLoop(utils, { requireReview: true, requireLinkedPr: true });

    // Oldest first: a decoy that belongs to no project, then an epic, then the task. Under
    // `oldest_first` the pool would offer them in that order if it did not filter.
    const decoy = ok<IssueRef>(
      await utils.callTool("manage_issues", {
        action: "create",
        title: `E2E Pool Decoy (not in the project) ${runId}`,
        description:
          "An open issue that is not an item of the project: checkout must never claim it",
        labels: [],
        assignees: [],
      })
    );
    strayIssueIds.push(decoy.id);
    decoyIssueNumber = decoy.number;

    const epic = await createIssueInProject(
      utils,
      projectId,
      `E2E Pool Epic ${runId}`,
      "A parent issue with an open child: it is planning, not claimable work"
    );
    strayIssueIds.push(epic.id);
    epicIssueNumber = epic.number;

    const task = await createIssueInProject(
      utils,
      projectId,
      `E2E Agent Task ${runId}`,
      "Task for the agent lifecycle E2E test.\n\n## Acceptance Criteria\n- The lifecycle completes"
    );
    happyIssueNumber = task.number;
    happyIssueId = task.id;

    ok(
      await utils.callTool("manage_issues", {
        action: "add_sub_issue",
        parentIssueNumber: epic.number,
        subIssueNumber: task.number,
      })
    );
  });

  it("should refuse a checkout that names no project when the server has no PROJECT_ID", async () => {
    if (!utils || !engineerAgentId) return;

    // A project-less claim is never made from the whole repository: the call fails typed.
    const raw = await utils.callToolRaw("agent_work", {
      action: "checkout_task",
      agentId: engineerAgentId,
    });
    expect(raw.isError).toBe(true);
    const block = raw.content[0];
    const text = block?.type === "text" ? block.text : "";
    expect((raw._meta?.error as { code?: string } | undefined)?.code).toBe("PROJECT_REQUIRED");
    expect(text).toMatch(/PROJECT_ID/);
    expect(text).toMatch(/projectId/);
  });

  it("should claim only a project item, never an epic or an issue outside the project, using PROJECT_ID", async () => {
    if (!utils || !engineerAgentId || !projectId || !happyIssueNumber) return;

    // A server whose PROJECT_ID names the project: `projectId` is omitted from the call.
    defaultProjectUtils = new MCPToolTestUtils();
    await defaultProjectUtils.startServer({ PROJECT_ID: projectId });

    const result = await claim(
      defaultProjectUtils,
      { agentId: engineerAgentId, strategy: "oldest_first" },
      happyIssueNumber
    );
    expect(result.issueTitle).toContain("E2E Agent Task");
    happyTaskId = String(result.issueNumber);

    // The claim is on the board and in the registry: the child, not the epic, not the decoy.
    const claimed = await utils.getProjectItemFieldValues(projectId, happyIssueId);
    expect(claimed?.agent_claimed_by).toBe(engineerAgentId);
    expect(claimed?.agent_status).toBe("in_progress");
    expect((await registryEntry(utils, engineerAgentId))?.currentTaskId).toBe(happyTaskId);
    expect(decoyIssueNumber).not.toBe(result.issueNumber);
    expect(epicIssueNumber).not.toBe(result.issueNumber);
  });

  fullIt("should prevent a second agent from claiming the same task", async () => {
    if (!utils || !reviewerAgentId || !projectId || !happyTaskId) return;

    // The only other project item is the epic, and an epic is never offered: nothing is left.
    const refusal = refused(
      await utils.callTool("agent_work", {
        action: "checkout_task",
        agentId: reviewerAgentId,
        projectId,
        strategy: "highest_priority",
      }),
      "NO_TASK_AVAILABLE"
    );
    expect(refusal.nextActions.length).toBeGreaterThan(0);
  });

  fullIt("should get enriched task context", async () => {
    if (!utils || !happyIssueNumber) return;

    const context = ok<TaskContext>(
      await utils.callTool("agent_work", {
        action: "get_task_context",
        taskId: String(happyIssueNumber),
      })
    );
    expect(context.issue.number).toBe(happyIssueNumber);
    expect(context.acceptanceCriteria).toContain("The lifecycle completes");
    expect(context.branchSuggestion).toBeTruthy();
  });

  it("should refuse to complete a task straight away while the team requires a review, and to record work without a closing PR", async () => {
    if (!utils || !engineerAgentId || !happyTaskId) return;

    // complete_task is not a way round the review gate.
    const completion = refused(
      await utils.callTool("agent_work", {
        action: "complete_task",
        agentId: engineerAgentId,
        taskId: happyTaskId,
        summary: "Trying to close without a review",
        autoCheckoutNext: false,
      }),
      "REVIEW_REQUIRED"
    );
    expect(completion.nextActions.map((a) => (a.args as { action?: string }).action)).toContain(
      "submit_for_review"
    );
    expect((await utils.getIssue(happyIssueId))?.status).toBe("open");
    expect((await registryEntry(utils, engineerAgentId))?.currentTaskId).toBe(happyTaskId);

    // A work product without a PR that closes the issue is not accepted either.
    refused(
      await utils.callTool("agent_work", {
        action: "submit_work_product",
        agentId: engineerAgentId,
        taskId: happyTaskId,
        filesChanged: ["src/e2e.ts"],
        summary: "No PR yet",
      }),
      "PR_REQUIRED"
    );
    refused(
      await utils.callTool("agent_work", {
        action: "submit_for_review",
        agentId: engineerAgentId,
        taskId: happyTaskId,
        summary: "No work product yet",
      }),
      "PR_REQUIRED"
    );

    // A PR needs a git branch the product cannot create: the rest of the run works with the PR
    // gate off (the review gate stays on); afterAll restores the team's policy.
    await setWorkLoop(utils, { requireLinkedPr: false });
  });

  it("should process a heartbeat and expose the latest heartbeat", async () => {
    if (!utils || !engineerAgentId || !happyTaskId) return;

    ok(
      await utils.callTool("agent_work", {
        action: "heartbeat",
        agentId: engineerAgentId,
        status: "working",
        taskId: happyTaskId,
        progress: 50,
        progressSummary: "Halfway through the E2E task",
        currentBranch: `agent/${happyIssueNumber}-e2e-task`,
      })
    );

    const entry = await activityEntry(utils, engineerAgentId);
    expect(entry).toBeDefined();
    expect(entry?.currentTask).toBeDefined();
    expect(entry?.heartbeatSource).toBe("project_item");
    expect(entry?.lastHeartbeat).toBeDefined();
    expect(entry?.currentTask?.progress).toBe(50);
    expect(entry?.currentTask?.branch).toBe(`agent/${happyIssueNumber}-e2e-task`);
    expect(entry?.heartbeatHistory).toBeUndefined();

    // The heartbeat lives on the claimed project item, not in the registry.
    const registered = await registryEntry(utils, engineerAgentId);
    expect(registered?.metadata?.heartbeatHistory).toBeUndefined();
    expect(registered?.metadata?.progress).toBeUndefined();

    const fields = await utils.getProjectItemFieldValues(projectId, happyIssueId);
    expect(Number(fields?.agent_progress)).toBe(50);
    expect(String(fields?.agent_heartbeat_at)).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // And a live agent is classified by the one health rule everywhere.
    const budget = ok<{ health?: { state: string; holdsClaim: boolean } }>(
      await utils.callTool("agent_manage", { action: "get_budget", agentId: engineerAgentId })
    );
    expect(budget.health).toMatchObject({ state: "working", holdsClaim: true });
  });

  fullIt("should submit a work product", async () => {
    if (!utils || !engineerAgentId || !happyTaskId) return;

    const product = ok<{ id: string; agentId: string; taskId: string }>(
      await utils.callTool("agent_work", {
        action: "submit_work_product",
        agentId: engineerAgentId,
        taskId: happyTaskId,
        branch: `agent/${happyIssueNumber}-e2e-task`,
        commitShas: [],
        filesChanged: ["src/e2e.ts"],
        testsPassed: 4,
        testsFailed: 0,
        testsTotal: 4,
        summary: "Implemented the E2E agent lifecycle task",
      })
    );
    expect(product.id).toBeDefined();
    expect(product.agentId).toBe(engineerAgentId);
    expect(product.taskId).toBe(happyTaskId);

    // It reads back, newest first.
    const listed = (await utils.callListItems("agent_manage", {
      action: "list_work_products",
      taskId: happyTaskId,
    })) as Array<{ id: string }>;
    expect(listed.map((p) => p.id)).toContain(product.id);
  });

  it("should submit the task for review, claim it from the review queue, and approve it", async () => {
    if (!utils || !engineerAgentId || !reviewerAgentId || !happyTaskId || !projectId) return;

    ok(
      await utils.callTool("agent_work", {
        action: "submit_for_review",
        agentId: engineerAgentId,
        taskId: happyTaskId,
        summary: "Please review the E2E task",
      })
    );
    const inReview = await utils.getProjectItemFieldValues(projectId, happyIssueId);
    expect(inReview?.agent_status).toBe("review");
    expect(inReview?.agent_claimed_by).toBeUndefined();

    // The attention brief is bounded and shows the review queue.
    const brief = data<{
      swarm: {
        attention: { items: unknown[]; pageInfo: { hasMore: boolean } };
        reviewQueue: { depth: number; items: Array<{ number: number; taskId: string }> };
      };
    }>(await utils.callTool("agent_manage", { action: "attention", projectId, limit: 1 }));
    expect(brief.swarm.attention.items.length).toBeLessThanOrEqual(1);
    expect(brief.swarm.reviewQueue.items.map((i) => i.number)).toContain(happyIssueNumber);

    await claim(
      utils,
      { agentId: reviewerAgentId, projectId, reviewQueue: true },
      happyIssueNumber
    );

    // The submitter cannot approve its own work.
    refused(
      await utils.callTool("agent_work", {
        action: "approve_task",
        reviewerId: engineerAgentId,
        taskId: happyTaskId,
        summary: "Self review",
      }),
      "SELF_REVIEW"
    );

    ok(
      await utils.callTool("agent_work", {
        action: "approve_task",
        reviewerId: reviewerAgentId,
        taskId: happyTaskId,
        summary: "LGTM — E2E lifecycle verified",
      })
    );
  });

  it("should have released the engineer after approval", async () => {
    if (!utils || !engineerAgentId) return;

    const registered = await registryEntry(utils, engineerAgentId);
    expect(registered?.status).toBe("idle");
    expect(registered?.currentTaskId).toBeUndefined();
    const entry = await activityEntry(utils, engineerAgentId);
    expect(entry).toBeDefined();
    expect(entry?.currentTask).toBeUndefined();
    expect((await registryEntry(utils, reviewerAgentId))?.currentTaskId).toBeUndefined();
  });

  it("should leave the issue closed with the claim cleared in GitHub", async () => {
    if (!utils || !happyIssueId || !projectId) return;

    expect((await utils.getIssue(happyIssueId))?.status).toBe("closed");
    const fields = await utils.getProjectItemFieldValues(projectId, happyIssueId);
    expect(fields).not.toBeNull();
    expect(fields?.agent_status).toBe("completed");
    expect(fields?.agent_claimed_by).toBeUndefined();

    // The approval is on the issue; the decoy outside the project was never touched.
    const comments = await utils.listIssueComments(happyIssueNumber);
    expect(comments.some((c) => c.body.includes("## Agent Work Approved"))).toBe(true);
    expect((await utils.listIssueComments(decoyIssueNumber)).length).toBe(0);
  });

  // Smoke tier only: the full tier keeps these agents for the later scenarios
  // and deregisters them in afterAll.
  smokeOnlyIt("should deregister the worker and the reviewer", async () => {
    if (!utils || !engineerAgentId || !reviewerAgentId) return;

    for (const agentId of [engineerAgentId, reviewerAgentId]) {
      const result = ok<{ removed: Array<string | { id: string }>; dryRun: boolean }>(
        await utils.callTool("agent_manage", { action: "deregister", agentId })
      );
      expect(result.dryRun).toBe(false);
      expect(result.removed.map((r) => (typeof r === "string" ? r : r.id))).toContain(agentId);
    }
    const remaining = new Set((await listAgents(utils)).map((a) => a.id));
    expect(remaining.has(engineerAgentId)).toBe(false);
    expect(remaining.has(reviewerAgentId)).toBe(false);
    registeredAgentIds.splice(0, registeredAgentIds.length);
  });

  // ────────────────────────────────────────────────────────────────────────
  // 5. Budgets
  // ────────────────────────────────────────────────────────────────────────

  fullIt("should set, read, and record against an agent budget", async () => {
    if (!utils || !engineerAgentId) return;

    const set = ok<{ totalTokens: number }>(
      await utils.callTool("agent_manage", {
        action: "set_budget",
        agentId: engineerAgentId,
        totalTokens: 100000,
        warningFraction: 0.8,
        hardStop: true,
      })
    );
    expect(set.totalTokens).toBe(100000);

    const before = ok<{ usedTokens: number; totalTokens: number }>(
      await utils.callTool("agent_manage", { action: "get_budget", agentId: engineerAgentId })
    );
    expect(before.totalTokens).toBe(100000);
    expect(before.usedTokens).toBe(0);

    const recorded = ok<{ usedTokens: number; remainingTokens: number }>(
      await utils.callTool("agent_manage", {
        action: "record_usage",
        agentId: engineerAgentId,
        tokensUsed: 25000,
      })
    );
    expect(recorded.usedTokens).toBe(25000);
    expect(recorded.remainingTokens).toBe(75000);

    // The usage reads back.
    const after = ok<{ usedTokens: number }>(
      await utils.callTool("agent_manage", { action: "get_budget", agentId: engineerAgentId })
    );
    expect(after.usedTokens).toBe(25000);
  });

  fullIt("should refuse checkout when a hard-stop budget is exhausted", async () => {
    if (!utils || !projectId) return;

    const task = await createIssueInProject(
      utils,
      projectId,
      `E2E Budget Refusal Task ${runId}`,
      "Task that must not be checked out by an exhausted agent"
    );
    strayIssueIds.push(task.id);

    // A dedicated agent: budget usage is cumulative and shared with the
    // engineer agent used by the other tests, so exhaustion here has to be
    // produced by this test alone.
    const budgetAgentId = await registerAgent(utils, `e2e-budget-${runId}`, "engineer", [
      "typescript",
    ]);
    ok(
      await utils.callTool("agent_manage", {
        action: "set_budget",
        agentId: budgetAgentId,
        totalTokens: 1000,
        warningFraction: 0.8,
        hardStop: true,
      })
    );
    const exhausted = ok<{ isExhausted: boolean }>(
      await utils.callTool("agent_manage", {
        action: "record_usage",
        agentId: budgetAgentId,
        tokensUsed: 1200,
      })
    );
    expect(exhausted.isExhausted).toBe(true);

    const refusal = refused(
      await utils.callTool("agent_work", {
        action: "checkout_task",
        agentId: budgetAgentId,
        projectId,
        strategy: "oldest_first",
      }),
      "BUDGET_EXHAUSTED"
    );
    expect((refusal.data as { message: string }).message).toMatch(/budget|exhaust/i);

    // No claim was written for the refused checkout, and the agent is classified exhausted.
    const fields = await utils.getProjectItemFieldValues(projectId, task.id);
    expect(fields?.agent_claimed_by).toBeUndefined();
    const budget = ok<{ health?: { state: string } }>(
      await utils.callTool("agent_manage", { action: "get_budget", agentId: budgetAgentId })
    );
    expect(budget.health?.state).toBe("exhausted");

    // An exhausted agent is not removed from under its budget owner: deregister says why.
    refused(
      await utils.callTool("agent_manage", { action: "deregister", agentId: budgetAgentId }),
      "BUDGET_EXHAUSTED"
    );

    // Raise the budget and the agent can be removed (the registry is left as it was found).
    ok(
      await utils.callTool("agent_manage", {
        action: "set_budget",
        agentId: budgetAgentId,
        totalTokens: 1000000,
      })
    );
    ok(await utils.callTool("agent_manage", { action: "deregister", agentId: budgetAgentId }));
    expect(await registryEntry(utils, budgetAgentId)).toBeUndefined();
  });

  // ────────────────────────────────────────────────────────────────────────
  // 6. Self-healing: auto-reclaim
  // ────────────────────────────────────────────────────────────────────────

  fullIt("should register a reclaim-test agent and claim a second task", async () => {
    if (!utils || !projectId) return;

    const agent = ok<AgentRecord>(
      await utils.callTool("agent_work", {
        action: "register",
        name: `e2e-reclaim-${runId}`,
        role: "engineer",
        runtime: "cli",
      })
    );
    reclaimAgentId = agent.id;
    registeredAgentIds.push(reclaimAgentId);

    const task = await createIssueInProject(
      utils,
      projectId,
      `E2E Reclaim Task ${runId}`,
      "Task that the agent will crash on (no more heartbeats)"
    );
    strayIssueIds.push(task.id);
    reclaimIssueId = task.id;
    const checkout = await claim(
      utils,
      { agentId: reclaimAgentId, projectId, strategy: "oldest_first" },
      task.number
    );
    reclaimTaskId = String(checkout.issueNumber);
  });

  fullIt("should reclaim the crashed agent task and mark the agent offline", async () => {
    if (!utils || !reclaimAgentId || !reclaimTaskId) return;

    // Simulate a crash: stop heartbeating and wait past the reclaim threshold.
    // staleAfterMinutes=0.01 → 600ms; we wait 2.5s to guarantee staleness.
    // setup.ts runs the test process on fake timers, so swap to real timers
    // for the sleep (the server process uses its own real clock).
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    vi.useFakeTimers();

    // A preview frees nothing.
    const preview = ok<Reclaimed & { dryRun: boolean }>(
      await utils.callTool("agent_manage", {
        action: "reclaim_stale",
        staleAfterMinutes: 0.01,
        agentIds: [reclaimAgentId],
        dryRun: true,
      })
    );
    expect(preview.dryRun).toBe(true);
    expect(preview.reclaimed).toBe(0);
    expect((await registryEntry(utils, reclaimAgentId))?.currentTaskId).toBe(reclaimTaskId);

    const reclaimed = ok<Reclaimed>(
      await utils.callTool("agent_manage", {
        action: "reclaim_stale",
        staleAfterMinutes: 0.01,
        agentIds: [reclaimAgentId],
      })
    );
    expect(reclaimed.reclaimed).toBe(1);
    const hit = (reclaimed.details ?? []).find((d) => d.agentId === reclaimAgentId);
    expect(hit?.taskId).toBe(reclaimTaskId);

    // The agent is offline in the registry and the task is back in the pool.
    const registered = await registryEntry(utils, reclaimAgentId);
    expect(registered?.status).toBe("offline");
    expect(registered?.currentTaskId).toBeUndefined();
    const fields = await utils.getProjectItemFieldValues(projectId, reclaimIssueId);
    expect(fields?.agent_status).toBe("unclaimed");
    expect(fields?.agent_claimed_by).toBeUndefined();
  });

  // ────────────────────────────────────────────────────────────────────────
  // 7. Metrics
  // ────────────────────────────────────────────────────────────────────────

  fullIt("should return aggregate agent metrics", async () => {
    if (!utils) return;

    const metrics = ok<{
      totalAgents: number;
      agents: unknown[];
      totalTasksCompleted: number;
      overallBudgetUsagePercent: number;
    }>(await utils.callTool("agent_manage", { action: "get_metrics" }));

    expect(metrics.totalAgents).toBeGreaterThanOrEqual(3);
    expect(metrics.agents.length).toBe(metrics.totalAgents);
    expect(metrics.totalTasksCompleted).toBeGreaterThanOrEqual(1);
    // The engineer spent 25,000 of 100,000 tokens above: usage is a percentage.
    expect(metrics.overallBudgetUsagePercent).toBeGreaterThan(0);
    expect(metrics.overallBudgetUsagePercent).toBeLessThanOrEqual(100);
  });

  // ────────────────────────────────────────────────────────────────────────
  // 8. Product-level lifecycle scenarios
  //
  // The tests above exercise one tool at a time. The scenarios below drive
  // the platform the way a real swarm does — register, claim, work, submit,
  // review, approve/reject, crash, recover — and then assert the state that
  // actually ended up in GitHub: the issue (open/closed), the Project V2
  // claim fields (`agent_status`, `agent_claimed_by`) and the issue
  // comments. That state is the durable record a crashed agent (or a human)
  // has to resume from, so it is the only thing worth asserting on.
  //
  // They run against a DEDICATED project, so the pool a `checkout_task` call
  // sees is exactly the set of open, unclaimed items of that project, and
  // every scenario closes or claims the issues it creates before the next
  // one starts. The review gate is on (a task closes only through an approved
  // review); the PR gate is off for the run (see the happy path above).
  // ────────────────────────────────────────────────────────────────────────

  let productProjectId = "";
  let productWorkerId = "";
  let productReviewerId = "";
  let productPmId = "";
  let productWorkerTaskNumber = 0;

  fullIt(
    "should create a dedicated project for the product-level scenarios",
    async () => {
      if (!utils) return;

      const result = data<ProjectRef>(
        await utils.callOutcomeData("manage_project", {
          action: "create",
          title: `E2E Product Project ${runId}`,
          description: "E2E product-level agent lifecycle scenarios",
          owner: process.env.GITHUB_OWNER || "test-owner",
          visibility: "private",
        })
      );

      expect(result.id).toBeDefined();
      productProjectId = result.id;
      createdProjectIds.push(productProjectId);
    },
    60000
  );

  fullIt(
    "should provision the agent fields on the product project",
    async () => {
      if (!utils || !productProjectId) return;

      const result = ok<FieldSetup>(
        await utils.callTool("agent_manage", {
          action: "setup_fields",
          projectId: productProjectId,
        })
      );

      const present = new Set([...(result.created ?? []), ...(result.existing ?? [])]);
      for (const fieldName of AGENT_FIELD_NAMES) {
        expect(present.has(fieldName)).toBe(true);
      }
    },
    60000
  );

  fullIt(
    "should register the worker, the reviewer and the PM agent for the product scenarios",
    async () => {
      if (!utils) return;

      productWorkerId = await registerAgent(utils, `e2e-product-worker-${runId}`, "engineer", [
        "typescript",
      ]);
      productReviewerId = await registerAgent(utils, `e2e-product-reviewer-${runId}`, "reviewer");
      productPmId = await registerAgent(utils, `e2e-product-pm-${runId}`, "engineer", [
        "typescript",
      ]);

      expect(productWorkerId).toBeTruthy();
      expect(productReviewerId).toBeTruthy();
      expect(productPmId).toBeTruthy();

      registeredAgentIds.push(productWorkerId, productReviewerId, productPmId);
    },
    60000
  );

  // ── (a) The worker loop ────────────────────────────────────────────

  fullIt(
    "should run the worker loop: checkout, context, heartbeat, work product, review, approve",
    async () => {
      if (!utils || !productProjectId || !productWorkerId || !productReviewerId) return;

      const task = await createIssueInProject(
        utils,
        productProjectId,
        `E2E Product Worker Task ${runId}`,
        "Implement the product worker task.\n\n## Acceptance Criteria\n- The worker completes the task\n- The regression suite stays green"
      );

      // 1. The worker claims the only open task in the project.
      await claim(
        utils,
        { agentId: productWorkerId, projectId: productProjectId, strategy: "highest_priority" },
        task.number
      );
      productWorkerTaskNumber = task.number;

      // 2. The worker gets the enriched context of the task it claimed.
      const context = ok<TaskContext>(
        await utils.callTool("agent_work", {
          action: "get_task_context",
          taskId: String(task.number),
        })
      );
      expect(context.issue.number).toBe(task.number);
      expect(context.issue.title).toContain("E2E Product Worker Task");
      expect(context.acceptanceCriteria).toContain("The worker completes the task");
      expect(context.branchSuggestion).toBeTruthy();

      // 3. The worker reports liveness while it works.
      ok(
        await utils.callTool("agent_work", {
          action: "heartbeat",
          agentId: productWorkerId,
          status: "working",
          taskId: String(task.number),
          progress: 50,
          progressSummary: "Halfway through the product worker task",
        })
      );

      // 4. The worker submits the work product.
      const product = ok<{ id: string; agentId: string; taskId: string }>(
        await utils.callTool("agent_work", {
          action: "submit_work_product",
          agentId: productWorkerId,
          taskId: String(task.number),
          branch: `agent/${task.number}-product-worker`,
          commitShas: [],
          filesChanged: ["src/product-worker.ts"],
          testsPassed: 3,
          testsFailed: 0,
          testsTotal: 3,
          summary: "Implemented the product worker task end to end",
        })
      );
      expect(product.id).toBeDefined();
      expect(product.agentId).toBe(productWorkerId);
      expect(product.taskId).toBe(String(task.number));

      // 5. The worker hands the task over for review.
      await submitForReview(utils, productWorkerId, task.number);

      // 6. The reviewer claims it from the REVIEW QUEUE — not from the open pool.
      await claim(
        utils,
        { agentId: productReviewerId, projectId: productProjectId, reviewQueue: true },
        task.number
      );

      // 7. The reviewer approves it.
      const approved = ok<{ releasedAgentIds: string[] }>(
        await utils.callTool("agent_work", {
          action: "approve_task",
          reviewerId: productReviewerId,
          taskId: String(task.number),
          summary: "LGTM — product lifecycle verified",
        })
      );
      expect(approved.releasedAgentIds).toContain(productWorkerId);

      // ── The end state in GitHub ──────────────────────────────────────

      // The issue is closed.
      const issue = await utils.getIssue(task.id);
      expect(issue?.status).toBe("closed");

      // The claim is released and the task is marked completed in the project.
      const fields = await utils.getProjectItemFieldValues(productProjectId, task.id);
      expect(fields).not.toBeNull();
      expect(fields?.agent_status).toBe("completed");
      expect(fields?.agent_claimed_by).toBeUndefined();

      // Both agents are idle and hold no task.
      const worker = await registryEntry(utils, productWorkerId);
      const reviewer = await registryEntry(utils, productReviewerId);
      expect(worker?.status).toBe("idle");
      expect(worker?.currentTaskId).toBeUndefined();
      expect(reviewer?.status).toBe("idle");
      expect(reviewer?.currentTaskId).toBeUndefined();

      // The work product and the review trail are recorded as comments.
      const comments = await utils.listIssueComments(task.number);
      expect(comments.some((c) => c.body.includes("## Agent Work Product"))).toBe(true);
      expect(comments.some((c) => c.body.includes("agent-work-product"))).toBe(true);
      expect(comments.some((c) => c.body.includes("## Agent Work Submitted for Review"))).toBe(
        true
      );
      expect(comments.some((c) => c.body.includes("## Agent Work Approved"))).toBe(true);
    },
    180000
  );

  // ── (h) Work products ─────────────────────────────────────────────

  fullIt(
    "should ignore a malformed work-product comment and return the valid one",
    async () => {
      if (!utils || !productWorkerId || !productWorkerTaskNumber) return;

      // A comment that carries the work-product marker but is not valid JSON.
      // It is posted AFTER the real work product, so a parser that does not
      // skip it would return it as the latest product.
      await utils.callOutcomeData("manage_issues", {
        action: "create_comment",
        issueNumber: productWorkerTaskNumber,
        body: "<!-- agent-work-product: {this is not valid json -->",
      });

      const validation = ok<{
        valid: boolean;
        findings: string[];
        recommendation: string;
        workProduct: { agentId: string; files: string[] };
      }>(
        await utils.callTool("agent_work", {
          action: "validate_work_product",
          taskId: String(productWorkerTaskNumber),
        })
      );

      expect(validation.valid).toBe(true);
      expect(validation.findings).toEqual([]);
      expect(validation.workProduct.agentId).toBe(productWorkerId);
      expect(validation.workProduct.files).toContain("src/product-worker.ts");
      expect(validation.recommendation).toBe("approve");
    },
    60000
  );

  // ── (b) The rejection path ─────────────────────────────────────────

  fullIt(
    "should hold a rejected task for its author with the feedback, and let nobody else take it",
    async () => {
      if (!utils || !productProjectId || !productWorkerId || !productReviewerId || !productPmId) {
        return;
      }

      const task = await createIssueInProject(
        utils,
        productProjectId,
        `E2E Product Rejected Task ${runId}`,
        "Task that will be rejected during review.\n\n## Acceptance Criteria\n- The edge case is covered"
      );
      const pool = { projectId: productProjectId, strategy: "highest_priority" };

      await claim(utils, { agentId: productWorkerId, ...pool }, task.number);
      await submitWorkProduct(utils, productWorkerId, task.number, 0);
      await submitForReview(utils, productWorkerId, task.number);
      await claim(
        utils,
        { agentId: productReviewerId, projectId: productProjectId, reviewQueue: true },
        task.number
      );

      const feedback = "Please add a regression test for the empty-input edge case";
      const rejected = ok<{ releasedAgentIds: string[]; reservedUntil: string }>(
        await utils.callTool("agent_work", {
          action: "reject_task",
          reviewerId: productReviewerId,
          taskId: String(task.number),
          feedback,
        })
      );
      expect(rejected.releasedAgentIds).toContain(productWorkerId);
      expect(Date.parse(rejected.reservedUntil)).toBeGreaterThan(Date.now());

      // The issue is NOT closed — the work is still owed.
      expect((await utils.getIssue(task.id))?.status).toBe("open");

      // The claim is cleared and the task is back on the board.
      const fields = await utils.getProjectItemFieldValues(productProjectId, task.id);
      expect(fields?.agent_status).toBe("unclaimed");
      expect(fields?.agent_claimed_by).toBeUndefined();

      // The feedback is on the issue for the author to read.
      const comments = await utils.listIssueComments(task.number);
      const rejection = comments.find((c) => c.body.includes("## Agent Work Rejected"));
      expect(rejection?.body).toContain(feedback);

      // Both agents were released.
      expect((await registryEntry(utils, productWorkerId))?.currentTaskId).toBeUndefined();
      expect((await registryEntry(utils, productReviewerId))?.currentTaskId).toBeUndefined();

      // The task is held for its author: nobody else is offered it.
      refused(
        await utils.callTool("agent_work", {
          action: "checkout_task",
          agentId: productPmId,
          ...pool,
        }),
        "NO_TASK_AVAILABLE"
      );

      // The author takes it back by number; the feedback comes with the claim.
      const rework = await claim(
        utils,
        { agentId: productWorkerId, projectId: productProjectId, issueNumber: task.number },
        task.number
      );
      expect(rework.reworkFeedback?.body).toContain(feedback);
      expect((await registryEntry(utils, productWorkerId))?.currentTaskId).toBe(
        String(task.number)
      );

      // Rework done: the second submission is approved and the task closes.
      await submitWorkProduct(utils, productWorkerId, task.number, 0);
      await submitForReview(utils, productWorkerId, task.number);
      await claim(
        utils,
        { agentId: productReviewerId, projectId: productProjectId, reviewQueue: true },
        task.number
      );
      ok(
        await utils.callTool("agent_work", {
          action: "approve_task",
          reviewerId: productReviewerId,
          taskId: String(task.number),
          summary: "The regression test is there",
        })
      );
      expect((await utils.getIssue(task.id))?.status).toBe("closed");
    },
    240000
  );

  // ── (c) Crash recovery ─────────────────────────────────────────────

  fullIt(
    "should reclaim the task of an agent that stopped heart-beating and let another agent claim it",
    async () => {
      if (!utils || !productProjectId) return;

      const crashAgentId = await registerAgent(utils, `e2e-product-crash-${runId}`, "engineer", [
        "typescript",
      ]);
      const rescueAgentId = await registerAgent(utils, `e2e-product-rescue-${runId}`, "engineer", [
        "typescript",
      ]);
      registeredAgentIds.push(crashAgentId, rescueAgentId);

      const task = await createIssueInProject(
        utils,
        productProjectId,
        `E2E Product Crash Task ${runId}`,
        "Task whose owner crashes mid-flight."
      );
      await claim(
        utils,
        { agentId: crashAgentId, projectId: productProjectId, strategy: "highest_priority" },
        task.number
      );

      // The agent now "crashes": it never heart-beats again.
      vi.useRealTimers();
      await new Promise((resolve) => setTimeout(resolve, 2500));
      vi.useFakeTimers();

      const reclaimed = ok<Reclaimed>(
        await utils.callTool("agent_manage", {
          action: "reclaim_stale",
          staleAfterMinutes: 0.01,
          agentIds: [crashAgentId],
        })
      );
      expect(reclaimed.reclaimed).toBe(1);
      const hit = (reclaimed.details ?? []).find((d) => d.agentId === crashAgentId);
      expect(hit?.taskId).toBe(String(task.number));

      // The crashed agent is offline and no longer holds the task.
      const crashed = await registryEntry(utils, crashAgentId);
      expect(crashed?.status).toBe("offline");
      expect(crashed?.currentTaskId).toBeUndefined();

      // The task is back in the unclaimed pool, and the reclaim is on the issue.
      const fields = await utils.getProjectItemFieldValues(productProjectId, task.id);
      expect(fields?.agent_status).toBe("unclaimed");
      expect(fields?.agent_claimed_by).toBeUndefined();

      // Another agent can pick it up.
      await claim(
        utils,
        { agentId: rescueAgentId, projectId: productProjectId, strategy: "highest_priority" },
        task.number
      );

      // A lone agent finishes it with the review gate off: complete_task closes the issue.
      await completeWithoutReview(
        utils,
        rescueAgentId,
        task.number,
        "Finished the task the crashed agent abandoned"
      );
      expect((await utils.getIssue(task.id))?.status).toBe("closed");
      expect((await registryEntry(utils, rescueAgentId))?.currentTaskId).toBeUndefined();
    },
    180000
  );

  // ── (e) PM flow ────────────────────────────────────────────────────

  fullIt(
    "should let the PM assign a specific issue to a specific agent",
    async () => {
      if (!utils || !productProjectId || !productPmId || !productWorkerId) return;

      const task = await createIssueInProject(
        utils,
        productProjectId,
        `E2E Product PM Assigned Task ${runId}`,
        "Task the PM hands to a named agent."
      );

      const assigned = ok<{ issueNumber: number }>(
        await utils.callTool("agent_manage", {
          action: "assign_task",
          agentId: productPmId,
          projectId: productProjectId,
          taskId: String(task.number),
        })
      );
      expect(assigned.issueNumber).toBe(task.number);

      // The durable claim names the agent the PM picked.
      const fields = await utils.getProjectItemFieldValues(productProjectId, task.id);
      expect(fields?.agent_claimed_by).toBe(productPmId);
      expect(fields?.agent_status).toBe("in_progress");

      // The registry agrees.
      const pm = await registryEntry(utils, productPmId);
      expect(pm?.currentTaskId).toBe(String(task.number));
      expect(pm?.status).toBe("working");

      // A claimed task is not assignable to a second agent.
      refused(
        await utils.callTool("agent_manage", {
          action: "assign_task",
          agentId: productWorkerId,
          projectId: productProjectId,
          taskId: String(task.number),
        }),
        "TASK_NOT_CLAIMABLE"
      );
      expect((await registryEntry(utils, productWorkerId))?.currentTaskId).toBeUndefined();

      // Hand the task back so the next scenario starts from a clean pool.
      await completeWithoutReview(utils, productPmId, task.number, "PM-assigned task delivered");
    },
    120000
  );

  fullIt(
    "should let smart_assign distribute open work to an idle capable agent",
    async () => {
      if (!utils || !productProjectId || !productPmId) return;

      const task = await createIssueInProject(
        utils,
        productProjectId,
        `E2E Product Smart Assign typescript Task ${runId}`,
        "Open work for the capability-aware assignment."
      );

      const smart = ok<{
        totalAssigned: number;
        assignments?: Array<{ issueNumber: number; agentId: string }>;
      }>(
        await utils.callTool("agent_manage", {
          action: "smart_assign",
          projectId: productProjectId,
          agentIds: [productPmId],
        })
      );

      expect(smart.totalAssigned).toBeGreaterThanOrEqual(1);
      const assignment = (smart.assignments ?? []).find((a) => a.issueNumber === task.number);
      expect(assignment?.agentId).toBe(productPmId);

      // The assignment is durable in the project, not just in the response.
      const fields = await utils.getProjectItemFieldValues(productProjectId, task.id);
      expect(fields?.agent_claimed_by).toBe(productPmId);
      expect(fields?.agent_status).toBe("in_progress");

      // And the swarm dashboard reports the ownership: every agent is in exactly one health
      // state, and the PM is working on the task it was given.
      const swarm = ok<Swarm>(
        await utils.callTool("agent_manage", {
          action: "get_swarm_status",
          view: "detail",
          limit: 100,
        })
      );
      const entry = swarm.agents.items.find((a) => a.id === productPmId);
      expect(entry?.status).toBe("working");
      expect(entry?.health).toBe("working");
      expect(entry?.currentTask?.id).toBe(String(task.number));
      expect(entry?.currentTask?.title).toContain("E2E Product Smart Assign typescript Task");
      const states = ["exhausted", "stale", "blocked", "working", "idle", "offline"] as const;
      expect(states.reduce((sum, state) => sum + Number(swarm[state]), 0)).toBe(swarm.totalAgents);

      await completeWithoutReview(utils, productPmId, task.number, "Smart-assigned task delivered");
    },
    120000
  );

  // ── (f) Concurrency ────────────────────────────────────────────────

  fullIt(
    "should never let two agents own the same task when they check out at the same time",
    async () => {
      if (!utils || !productProjectId) return;

      const racerA = await registerAgent(utils, `e2e-product-race-a-${runId}`, "engineer", [
        "typescript",
      ]);
      const racerB = await registerAgent(utils, `e2e-product-race-b-${runId}`, "engineer", [
        "typescript",
      ]);
      const bystander = await registerAgent(utils, `e2e-product-race-c-${runId}`, "engineer", [
        "typescript",
      ]);
      registeredAgentIds.push(racerA, racerB, bystander);

      const task = await createIssueInProject(
        utils,
        productProjectId,
        `E2E Product Race Task ${runId}`,
        "Task two agents race for."
      );

      // Two agents claim the same task at the same time.
      const [resultA, resultB] = await Promise.all(
        [racerA, racerB].map((agentId) =>
          utils?.callTool("agent_work", {
            action: "checkout_task",
            agentId,
            projectId: productProjectId,
            strategy: "highest_priority",
          })
        )
      );
      const outcomes = [outcomeOf(resultA), outcomeOf(resultB)];
      const winners = outcomes.filter((o) => o.ok);

      // At least one of them must have won the task; a loser is refused with a typed code.
      expect(winners.length).toBeGreaterThanOrEqual(1);
      for (const loser of outcomes.filter((o) => !o.ok)) {
        expect(["CLAIM_CONFLICT", "NO_TASK_AVAILABLE"]).toContain(loser.code);
      }

      // The task has exactly ONE durable owner: `agent_claimed_by` is a
      // single-value field, so the project can never record two owners.
      const fields = await utils.getProjectItemFieldValues(productProjectId, task.id);
      const owner = fields?.agent_claimed_by;
      expect(typeof owner).toBe("string");
      expect([racerA, racerB]).toContain(owner);

      // The recorded owner is the racer that won the claim.
      const ownerOutcome = owner === racerA ? outcomes[0] : outcomes[1];
      expect(ownerOutcome.ok).toBe(true);

      // And the pool agrees: a third agent cannot take the same task.
      refused(
        await utils.callTool("agent_work", {
          action: "checkout_task",
          agentId: bystander,
          projectId: productProjectId,
          strategy: "highest_priority",
        }),
        "NO_TASK_AVAILABLE"
      );

      // Whichever racer won, the task is registered against the agent that
      // owns the durable claim. (The project claim is a non-atomic
      // read-modify-write on GitHub, so in the rare interleaving where both
      // checkouts verify their own write, the registry — whose own writes are
      // sha-CAS guarded — can briefly list two holders; the PROJECT always
      // holds exactly one.)
      const holders = (await listAgents(utils)).filter(
        (a) => a.currentTaskId === String(task.number)
      );
      expect(holders.length).toBeGreaterThanOrEqual(1);
      expect(holders.map((a) => a.id)).toContain(owner);

      // Release the task again so the next scenario starts from a clean pool.
      for (const holder of holders) {
        await utils.callTool("agent_work", {
          action: "release_task",
          agentId: holder.id,
          taskId: String(task.number),
        });
      }
      await closeIssue(utils, task.id);
    },
    120000
  );

  // ── (d) Budget hard stop ───────────────────────────────────────────

  fullIt(
    "should refuse to check out more work once the hard-stop budget is exhausted",
    async () => {
      if (!utils || !productProjectId) return;

      const budgetAgentId = await registerAgent(utils, `e2e-product-budget-${runId}`, "engineer", [
        "typescript",
      ]);

      const task = await createIssueInProject(
        utils,
        productProjectId,
        `E2E Product Budget Task ${runId}`,
        "Task an agent with an exhausted budget must not get."
      );

      const budget = ok<{ totalTokens: number }>(
        await utils.callTool("agent_manage", {
          action: "set_budget",
          agentId: budgetAgentId,
          totalTokens: 1000,
          warningFraction: 0.8,
          hardStop: true,
        })
      );
      expect(budget.totalTokens).toBe(1000);

      const exhausted = ok<{ isExhausted: boolean }>(
        await utils.callTool("agent_manage", {
          action: "record_usage",
          agentId: budgetAgentId,
          tokensUsed: 1200,
        })
      );
      expect(exhausted.isExhausted).toBe(true);

      const refusal = refused(
        await utils.callTool("agent_work", {
          action: "checkout_task",
          agentId: budgetAgentId,
          projectId: productProjectId,
          strategy: "highest_priority",
        }),
        "BUDGET_EXHAUSTED"
      );
      expect((refusal.data as { message: string }).message).toMatch(/budget|exhaust/i);

      // No claim was written for the refused checkout.
      const fields = await utils.getProjectItemFieldValues(productProjectId, task.id);
      expect(fields?.agent_claimed_by).toBeUndefined();
      expect(fields?.agent_status).not.toBe("in_progress");

      // Close the task and remove the agent (after raising its budget) so the repository is left tidy.
      await closeIssue(utils, task.id);
      ok(
        await utils.callTool("agent_manage", {
          action: "set_budget",
          agentId: budgetAgentId,
          totalTokens: 1000000,
        })
      );
      ok(await utils.callTool("agent_manage", { action: "deregister", agentId: budgetAgentId }));
    },
    120000
  );

  // ────────────────────────────────────────────────────────────────────────
  // PM convergence + workload scenarios (each in its own project)
  // ────────────────────────────────────────────────────────────────────────

  fullIt(
    "should rebalance_workload: reclaim the stale owner's task and hand it to an idle capable agent",
    async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }

      // Contract (executor): rebalance_workload = reclaim every task whose
      // owner stopped heart-beating for `staleAfterMinutes`, then redistribute
      // open project work to idle, capable agents through smart_assign.
      const rebalanceProjectId = await createScenarioProject(
        utils,
        `E2E Rebalance Project ${runId}`
      );
      const staleOwnerId = await registerAgent(utils, `e2e-rebalance-stale-${runId}`, "engineer", [
        "typescript",
      ]);
      const idleAgentId = await registerAgent(utils, `e2e-rebalance-idle-${runId}`, "engineer", [
        "typescript",
      ]);
      registeredAgentIds.push(staleOwnerId, idleAgentId);

      const task = await createIssueInProject(
        utils,
        rebalanceProjectId,
        `E2E Rebalance typescript Task ${runId}`,
        "Task whose owner stops heart-beating."
      );

      await claim(
        utils,
        { agentId: staleOwnerId, projectId: rebalanceProjectId, strategy: "oldest_first" },
        task.number
      );

      let fields = await utils.getProjectItemFieldValues(rebalanceProjectId, task.id);
      expect(fields?.agent_claimed_by).toBe(staleOwnerId);

      // The owner goes silent.
      vi.useRealTimers();
      await new Promise((resolve) => setTimeout(resolve, 2500));
      vi.useFakeTimers();

      const rebalanced = ok<{
        reclaimed: number;
        reclaimedTasks?: StaleDetail[];
        assigned: number;
        assignments: Array<{ agentId: string; issueNumber: number }>;
      }>(
        await utils.callTool("agent_manage", {
          action: "rebalance_workload",
          projectId: rebalanceProjectId,
          staleAfterMinutes: 0.01,
          agentIds: [idleAgentId],
        })
      );
      expect(rebalanced.reclaimed).toBeGreaterThanOrEqual(1);
      expect(
        (rebalanced.reclaimedTasks ?? []).some(
          (d: { agentId: string; taskId: string }) =>
            d.agentId === staleOwnerId && d.taskId === String(task.number)
        )
      ).toBe(true);
      expect(rebalanced.assigned).toBe(1);
      expect(rebalanced.assignments[0].agentId).toBe(idleAgentId);
      expect(rebalanced.assignments[0].issueNumber).toBe(task.number);

      // GitHub: the claim names the new owner; the issue is still open.
      fields = await utils.getProjectItemFieldValues(rebalanceProjectId, task.id);
      expect(fields?.agent_claimed_by).toBe(idleAgentId);
      expect(fields?.agent_status).toBe("in_progress");
      expect((await utils.getIssue(task.id))?.status).toBe("open");

      // Registry: both records agree with the claim.
      const previousOwner = await registryEntry(utils, staleOwnerId);
      expect(previousOwner?.status).toBe("offline");
      expect(previousOwner?.currentTaskId).toBeUndefined();
      const newOwner = await registryEntry(utils, idleAgentId);
      expect(newOwner?.status).toBe("working");
      expect(newOwner?.currentTaskId).toBe(String(task.number));

      // The reclaim is audited on the issue.
      const comments = await utils.listIssueComments(task.number);
      expect(comments.some((c) => c.body.includes("## Agent Task Auto-Reclaimed"))).toBe(true);

      await completeWithoutReview(utils, idleAgentId, task.number, "Finished the rebalanced task");
    },
    240000
  );

  fullIt(
    "should converge_project with a reviewer: approve a passing submission and reject a failing one through the review lifecycle",
    async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }

      const convergeProjectId = await createScenarioProject(
        utils,
        `E2E Converge Reviewer Project ${runId}`
      );
      const passingWorkerId = await registerAgent(utils, `e2e-converge-pass-${runId}`, "engineer");
      const failingWorkerId = await registerAgent(utils, `e2e-converge-fail-${runId}`, "engineer");
      const reviewerId = await registerAgent(utils, `e2e-converge-reviewer-${runId}`, "reviewer");
      registeredAgentIds.push(passingWorkerId, failingWorkerId, reviewerId);

      const passing = await createIssueInProject(
        utils,
        convergeProjectId,
        `E2E Converge Passing Task ${runId}`,
        "Task whose submission passes validation."
      );
      const failing = await createIssueInProject(
        utils,
        convergeProjectId,
        `E2E Converge Failing Task ${runId}`,
        "Task whose submission has a failing test."
      );

      // Each worker claims one task, submits a work product and hands it over
      // for review.
      for (const [agentId, issueNumber] of [
        [passingWorkerId, passing.number],
        [failingWorkerId, failing.number],
      ] as const) {
        await claim(
          utils,
          { agentId, projectId: convergeProjectId, strategy: "oldest_first" },
          issueNumber
        );
      }
      await submitWorkProduct(utils, passingWorkerId, passing.number, 0);
      await submitWorkProduct(utils, failingWorkerId, failing.number, 1);
      await submitForReview(utils, passingWorkerId, passing.number);
      await submitForReview(utils, failingWorkerId, failing.number);

      const report = ok<ConvergeReport>(
        await utils.callTool("agent_manage", {
          action: "converge_project",
          projectId: convergeProjectId,
          reviewerId,
        })
      );
      expect(report.approved.map((a: { issue: number }) => a.issue)).toEqual([passing.number]);
      expect(report.rejected.map((r: { issue: number }) => r.issue)).toEqual([failing.number]);
      expect(report.rejected[0].findings).toContain("1 test failing");

      // ── approve path: closed, claim cleared, owner released ──
      expect((await utils.getIssue(passing.id))?.status).toBe("closed");
      const approvedFields = await utils.getProjectItemFieldValues(convergeProjectId, passing.id);
      expect(approvedFields?.agent_status).toBe("completed");
      expect(approvedFields?.agent_claimed_by).toBeUndefined();
      expect(approvedFields?.agent_claimed_at).toBeUndefined();
      // The first claim time outlives the verdict: claim-to-close measures need it.
      expect(String(approvedFields?.agent_started_at)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      const passingWorker = await registryEntry(utils, passingWorkerId);
      expect(passingWorker?.status).toBe("idle");
      expect(passingWorker?.currentTaskId).toBeUndefined();
      const approvedComments = await utils.listIssueComments(passing.number);
      const approval = approvedComments.find((c) => c.body.includes("## Agent Work Approved"));
      expect(approval).toBeDefined();
      expect(approval?.body).toContain(reviewerId);
      expect(approvedComments.some((c) => c.body.includes("Auto-Approved by Convergence"))).toBe(
        false
      );

      // ── reject path: stays open, claim cleared, feedback on the issue ──
      expect((await utils.getIssue(failing.id))?.status).toBe("open");
      const rejectedFields = await utils.getProjectItemFieldValues(convergeProjectId, failing.id);
      expect(rejectedFields?.agent_status).toBe("unclaimed");
      expect(rejectedFields?.agent_claimed_by).toBeUndefined();
      const failingWorker = await registryEntry(utils, failingWorkerId);
      expect(failingWorker?.status).toBe("idle");
      expect(failingWorker?.currentTaskId).toBeUndefined();
      const rejectedComments = await utils.listIssueComments(failing.number);
      const rejection = rejectedComments.find((c) => c.body.includes("## Agent Work Rejected"));
      expect(rejection).toBeDefined();
      expect(rejection?.body).toContain("1 test failing");
      expect(rejectedComments.some((c) => c.body.includes("Auto-Rejected by Convergence"))).toBe(
        false
      );

      // The reviewer holds nothing afterwards.
      const reviewer = await registryEntry(utils, reviewerId);
      expect(reviewer?.currentTaskId).toBeUndefined();

      // Tidy up: the rejected task and the fix subtask convergence created.
      await closeIssue(utils, failing.id);
      for (const decomposed of report.decomposed ?? []) {
        for (const subtask of decomposed.subtasks) {
          await closeIssue(utils, String(subtask));
        }
      }
    },
    300000
  );

  fullIt(
    "should converge_project without a reviewer: release the owner, clear the claim, comment and settle the issue",
    async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }

      // Contract (executor): without reviewerId there is no lifecycle call.
      // The owner is released, the claim fields are cleared and agent_status
      // becomes completed (approve) / unclaimed (reject), and the fallback
      // writes an "Auto-Approved/Auto-Rejected by Convergence Loop" comment;
      // an approved issue is closed, a rejected one stays open.
      const fallbackProjectId = await createScenarioProject(
        utils,
        `E2E Converge Fallback Project ${runId}`
      );
      const passingWorkerId = await registerAgent(utils, `e2e-fallback-pass-${runId}`, "engineer");
      const failingWorkerId = await registerAgent(utils, `e2e-fallback-fail-${runId}`, "engineer");
      registeredAgentIds.push(passingWorkerId, failingWorkerId);

      const passing = await createIssueInProject(
        utils,
        fallbackProjectId,
        `E2E Fallback Passing Task ${runId}`,
        "Task whose submission passes validation."
      );
      const failing = await createIssueInProject(
        utils,
        fallbackProjectId,
        `E2E Fallback Failing Task ${runId}`,
        "Task whose submission has a failing test."
      );

      await claim(
        utils,
        { agentId: passingWorkerId, projectId: fallbackProjectId, strategy: "oldest_first" },
        passing.number
      );
      await claim(
        utils,
        { agentId: failingWorkerId, projectId: fallbackProjectId, strategy: "oldest_first" },
        failing.number
      );

      await submitWorkProduct(utils, passingWorkerId, passing.number, 0);
      await submitWorkProduct(utils, failingWorkerId, failing.number, 1);
      await submitForReview(utils, passingWorkerId, passing.number);
      await submitForReview(utils, failingWorkerId, failing.number);

      const report = ok<ConvergeReport>(
        await utils.callTool("agent_manage", {
          action: "converge_project",
          projectId: fallbackProjectId,
        })
      );
      expect(report.approved.map((a: { issue: number }) => a.issue)).toEqual([passing.number]);
      expect(report.rejected.map((r: { issue: number }) => r.issue)).toEqual([failing.number]);

      // Approved: closed, claim + status fields cleared, owner released.
      expect((await utils.getIssue(passing.id))?.status).toBe("closed");
      const approvedFields = await utils.getProjectItemFieldValues(fallbackProjectId, passing.id);
      expect(approvedFields?.agent_status).toBe("completed");
      expect(approvedFields?.agent_claimed_by).toBeUndefined();
      expect(approvedFields?.agent_claimed_at).toBeUndefined();
      // The first claim time outlives the verdict: claim-to-close measures need it.
      expect(String(approvedFields?.agent_started_at)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      const passingWorker = await registryEntry(utils, passingWorkerId);
      expect(passingWorker?.status).toBe("idle");
      expect(passingWorker?.currentTaskId).toBeUndefined();
      const approvedComments = await utils.listIssueComments(passing.number);
      expect(
        approvedComments.some((c) => c.body.includes("## Auto-Approved by Convergence Loop"))
      ).toBe(true);
      expect(approvedComments.some((c) => c.body.includes("## Agent Work Approved"))).toBe(false);

      // Rejected: stays open, claim cleared back to the pool, findings recorded.
      expect((await utils.getIssue(failing.id))?.status).toBe("open");
      const rejectedFields = await utils.getProjectItemFieldValues(fallbackProjectId, failing.id);
      expect(rejectedFields?.agent_status).toBe("unclaimed");
      expect(rejectedFields?.agent_claimed_by).toBeUndefined();
      expect(rejectedFields?.agent_claimed_at).toBeUndefined();
      const failingWorker = await registryEntry(utils, failingWorkerId);
      expect(failingWorker?.status).toBe("idle");
      expect(failingWorker?.currentTaskId).toBeUndefined();
      const rejectedComments = await utils.listIssueComments(failing.number);
      const autoRejection = rejectedComments.find((c) =>
        c.body.includes("## Auto-Rejected by Convergence Loop")
      );
      expect(autoRejection).toBeDefined();
      expect(autoRejection?.body).toContain("1 test failing");

      await closeIssue(utils, failing.id);
      for (const decomposed of report.decomposed ?? []) {
        for (const subtask of decomposed.subtasks) {
          await closeIssue(utils, String(subtask));
        }
      }
    },
    300000
  );

  fullIt(
    "should converge_until_done: report progress per iteration and terminate on a converged project",
    async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }

      const doneProjectId = await createScenarioProject(
        utils,
        `E2E Converge Done Project ${runId}`
      );
      const workerId = await registerAgent(utils, `e2e-done-worker-${runId}`, "engineer");
      const reviewerId = await registerAgent(utils, `e2e-done-reviewer-${runId}`, "reviewer");
      registeredAgentIds.push(workerId, reviewerId);

      const delivered = await createIssueInProject(
        utils,
        doneProjectId,
        `E2E Done Delivered Task ${runId}`,
        "Task with a passing work product."
      );
      const pending = await createIssueInProject(
        utils,
        doneProjectId,
        `E2E Done Pending Task ${runId}`,
        "Task nobody has worked on yet."
      );

      await claim(
        utils,
        { agentId: workerId, projectId: doneProjectId, strategy: "oldest_first" },
        delivered.number
      );
      await submitWorkProduct(utils, workerId, delivered.number, 0);
      await submitForReview(utils, workerId, delivered.number);

      // Iteration 1: not done; one passing task to settle, one to assign.
      const first = ok<{ done: boolean; progress: unknown; nextActions: string[] }>(
        await utils.callTool("agent_manage", {
          action: "converge_until_done",
          projectId: doneProjectId,
          iteration: 1,
          maxIterations: 5,
        })
      );
      expect(first.done).toBe(false);
      expect(first.progress).toMatchObject({
        total: 2,
        closed: 0,
        open: 2,
        withWorkProduct: 1,
        passing: 1,
        failing: 0,
        unclaimed: 1,
        inProgress: 0,
      });
      expect(first.nextActions.join("\n")).toMatch(/converge_project/);
      expect(first.nextActions.join("\n")).toMatch(/smart_assign/);

      // Execute the suggested action: settle the passing task.
      const report = ok<ConvergeReport>(
        await utils.callTool("agent_manage", {
          action: "converge_project",
          projectId: doneProjectId,
          reviewerId,
        })
      );
      expect(report.approved.map((a: { issue: number }) => a.issue)).toEqual([delivered.number]);
      expect((await utils.getIssue(delivered.id))?.status).toBe("closed");

      // Iteration 2: one task left, nobody started it.
      const second = ok(
        await utils.callTool("agent_manage", {
          action: "converge_until_done",
          projectId: doneProjectId,
          iteration: 2,
          maxIterations: 5,
        })
      );
      expect(second.done).toBe(false);
      expect(second.progress).toMatchObject({
        total: 2,
        closed: 1,
        open: 1,
        withWorkProduct: 0,
        unclaimed: 1,
      });

      // The remaining task is worked and closed by the (now idle) worker.
      await claim(
        utils,
        { agentId: workerId, projectId: doneProjectId, strategy: "oldest_first" },
        pending.number
      );
      await completeWithoutReview(utils, workerId, pending.number, "Finished the last task");

      // Iteration 3: converged.
      const third = ok(
        await utils.callTool("agent_manage", {
          action: "converge_until_done",
          projectId: doneProjectId,
          iteration: 3,
          maxIterations: 5,
        })
      );
      expect(third.done).toBe(true);
      expect(third.reason).toBe("All issues closed");
      expect(third.closedCount).toBe(2);

      // A runaway loop is cut off by maxIterations.
      const capped = ok(
        await utils.callTool("agent_manage", {
          action: "converge_until_done",
          projectId: doneProjectId,
          iteration: 3,
          maxIterations: 2,
        })
      );
      expect(capped.done).toBe(true);
      expect(capped.reason).toBe("Max iterations reached");
    },
    300000
  );

  // ────────────────────────────────────────────────────────────────────────
  // Native blockers + view pools
  // ────────────────────────────────────────────────────────────────────────

  fullIt(
    "should honour native blockers in checkout_task {skipBlocked} and round-trip add/list/remove_blocker",
    async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }

      const blockerProjectId = await createScenarioProject(utils, `E2E Blocker Project ${runId}`);
      const firstAgentId = await registerAgent(utils, `e2e-blocker-first-${runId}`, "engineer");
      const secondAgentId = await registerAgent(utils, `e2e-blocker-second-${runId}`, "engineer");
      registeredAgentIds.push(firstAgentId, secondAgentId);

      // B is created BEFORE A, so oldest_first would hand B out first if the
      // blocker were ignored.
      const blocked = await createIssueInProject(
        utils,
        blockerProjectId,
        `E2E Blocker Blocked Task B ${runId}`,
        "Blocked by A."
      );
      const blocker = await createIssueInProject(
        utils,
        blockerProjectId,
        `E2E Blocker Blocking Task A ${runId}`,
        "Blocks B."
      );

      const edge = data(
        await utils.callOutcomeData("manage_issues", {
          action: "add_blocker",
          issueId: blocked.id,
          blockingIssueId: blocker.id,
        })
      );
      expect(edge.blockingIssueNumber).toBe(blocker.number);

      const blockedBy = data<Dependency[]>(
        await utils.callListItems("manage_issues", {
          action: "list_dependencies",
          issueId: blocked.id,
          view: "detail",
        })
      );
      expect(blockedBy).toHaveLength(1);
      expect(blockedBy[0].blockingIssueNumber).toBe(blocker.number);
      expect(blockedBy[0].state).toMatch(/open/i);

      // While A is open, B is never handed out: the first agent gets A.
      await claim(
        utils,
        {
          agentId: firstAgentId,
          projectId: blockerProjectId,
          strategy: "oldest_first",
          skipBlocked: true,
        },
        blocker.number
      );

      // A is claimed, B is blocked: nothing is left for the second agent.
      refused(
        await utils.callTool("agent_work", {
          action: "checkout_task",
          agentId: secondAgentId,
          projectId: blockerProjectId,
          strategy: "oldest_first",
          skipBlocked: true,
        }),
        "NO_TASK_AVAILABLE"
      );
      const untouched = await utils.getProjectItemFieldValues(blockerProjectId, blocked.id);
      expect(untouched?.agent_claimed_by).toBeUndefined();
      expect(untouched?.agent_status).not.toBe("in_progress");

      // Closing A releases B.
      await completeWithoutReview(
        utils,
        firstAgentId,
        blocker.number,
        "Finished the blocking task"
      );
      expect((await utils.getIssue(blocker.id))?.status).toBe("closed");

      await claim(
        utils,
        {
          agentId: secondAgentId,
          projectId: blockerProjectId,
          strategy: "oldest_first",
          skipBlocked: true,
        },
        blocked.number
      );
      const claimed = await utils.getProjectItemFieldValues(blockerProjectId, blocked.id);
      expect(claimed?.agent_claimed_by).toBe(secondAgentId);

      await completeWithoutReview(
        utils,
        secondAgentId,
        blocked.number,
        "Finished the formerly blocked task"
      );

      // ── remove_blocker round trip ──
      // D blocks C and C is older: with the edge, skipBlocked skips C; after
      // remove_blocker, C is claimable again.
      const unblocked = await createIssueInProject(
        utils,
        blockerProjectId,
        `E2E Blocker Round Trip Task C ${runId}`,
        "Blocked by D until the edge is removed."
      );
      const roundTripBlocker = await createIssueInProject(
        utils,
        blockerProjectId,
        `E2E Blocker Round Trip Task D ${runId}`,
        "Blocks C until the edge is removed."
      );
      await utils.callOutcomeData("manage_issues", {
        action: "add_blocker",
        issueId: unblocked.id,
        blockingIssueId: roundTripBlocker.id,
      });
      const listed = data<Dependency[]>(
        await utils.callListItems("manage_issues", {
          action: "list_dependencies",
          issueId: unblocked.id,
          view: "detail",
        })
      );
      expect(listed.map((d: { blockingIssueNumber: number }) => d.blockingIssueNumber)).toEqual([
        roundTripBlocker.number,
      ]);

      await claim(
        utils,
        {
          agentId: firstAgentId,
          projectId: blockerProjectId,
          strategy: "oldest_first",
          skipBlocked: true,
        },
        roundTripBlocker.number
      );

      await utils.callOutcomeData("manage_issues", {
        action: "remove_blocker",
        issueId: unblocked.id,
        blockingIssueId: roundTripBlocker.id,
      });
      const afterRemoval = data(
        await utils.callListItems("manage_issues", {
          action: "list_dependencies",
          issueId: unblocked.id,
          view: "detail",
        })
      );
      expect(afterRemoval).toHaveLength(0);

      await claim(
        utils,
        {
          agentId: secondAgentId,
          projectId: blockerProjectId,
          strategy: "oldest_first",
          skipBlocked: true,
        },
        unblocked.number
      );

      for (const [agentId, issueNumber] of [
        [firstAgentId, roundTripBlocker.number],
        [secondAgentId, unblocked.number],
      ] as const) {
        await completeWithoutReview(utils, agentId, issueNumber, "Round trip task delivered");
      }
    },
    360000
  );

  fullIt(
    "should claim through checkout_task {view}: a created view is the pool, and a view without a sort order falls back to the strategy",
    async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }

      // manage_project exposes create_view / list_views. GitHub's
      // UpdateProjectV2ViewInput / CreateProjectV2ViewInput carry no sort
      // field (only name, layout, filter and visibleFieldIds), so a view
      // created through the API has an empty sort order. The claim path
      // honours a view's sort order when GitHub stores one (covered in
      // TaskCheckoutService unit tests); a view with no sort order must fall
      // back to the strategy rather than break or reorder the pool.
      const viewProjectId = await createScenarioProject(utils, `E2E View Project ${runId}`);
      const viewAgentId = await registerAgent(utils, `e2e-view-agent-${runId}`, "engineer");
      const otherAgentId = await registerAgent(utils, `e2e-view-other-${runId}`, "engineer");
      registeredAgentIds.push(viewAgentId, otherAgentId);

      const viewName = `E2E Pool View ${runId}`;
      const created = data(
        await utils.callOutcomeData("manage_project", {
          action: "create_view",
          projectId: viewProjectId,
          name: viewName,
          layout: "table",
        })
      );
      expect(created.id).toBeDefined();
      expect(created.name).toBe(viewName);

      const views = data<ViewSummary[]>(
        await utils.callListItems("manage_project", {
          action: "list_views",
          projectId: viewProjectId,
          name: viewName,
          view: "detail",
        })
      );
      expect(views).toHaveLength(1);
      expect(views[0].id).toBe(created.id);
      expect(views[0].sortBy ?? []).toHaveLength(0);

      const older = await createIssueInProject(
        utils,
        viewProjectId,
        `E2E View Older Task ${runId}`,
        "Created first."
      );
      const newer = await createIssueInProject(
        utils,
        viewProjectId,
        `E2E View Newer Task ${runId}`,
        "Created second."
      );

      await claim(
        utils,
        {
          agentId: viewAgentId,
          projectId: viewProjectId,
          strategy: "oldest_first",
          view: viewName,
        },
        older.number
      );

      // A view that does not exist behaves the same way.
      await claim(
        utils,
        {
          agentId: otherAgentId,
          projectId: viewProjectId,
          strategy: "oldest_first",
          view: `no-such-view-${runId}`,
        },
        newer.number
      );

      for (const [agentId, issueNumber] of [
        [viewAgentId, older.number],
        [otherAgentId, newer.number],
      ] as const) {
        await completeWithoutReview(utils, agentId, issueNumber, "View pool task delivered");
      }

      await utils.callOutcomeData("manage_project", {
        action: "delete_view",
        projectId: viewProjectId,
        viewId: created.id,
      });
    },
    300000
  );
});
