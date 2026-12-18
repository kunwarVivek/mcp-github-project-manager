import { afterEach, beforeEach, describe, expect, it, type Mock, type Mocked, vi } from "vitest";
import {
  type Agent,
  WORK_PRODUCT_MARKER,
  type WorkProduct,
} from "../../../domain/agent-orchestration-types";
import type { CalibrationRecord, CalibrationStore } from "../../../domain/calibration";
import { deliveringAgent } from "../../../domain/insights/delivery";
import {
  defaultOpsPolicyDocument,
  type OpsPolicyProvider,
  type StalePolicy,
  type WorkLoopPolicy,
} from "../../../domain/policy";
import type { AgentStore } from "../../../infrastructure/agent/AgentStore";
import { clearItemHeartbeatTargets } from "../../../infrastructure/agent/ItemHeartbeatStore";
import type { GitHubRepositoryFactory } from "../../../infrastructure/github/GitHubRepositoryFactory";
import { clearProvisionedAgentProjects } from "../../../services/agent/AgentFieldProvisioner";
import { clearPoolPageGuesses } from "../../../services/agent/ClaimPool";
import { PROCESS_INSTANCE_ID } from "../../../services/agent/ProcessInstance";
import { TaskCheckoutService } from "../../../services/agent/TaskCheckoutService";
import { CalibrationLedger } from "../../../services/ai/CalibrationLedger";
import { InMemoryAgentStore } from "../../helpers/InMemoryAgentStore";
import { asFactory } from "../../helpers/mockTypes";

vi.mock("../../../infrastructure/github/GitHubRepositoryFactory", () => {
  const mockFactory = vi.fn().mockImplementation(function () {
    return {
      createIssueRepository: vi.fn(),
      createMilestoneRepository: vi.fn(),
      createProjectRepository: vi.fn(),
      createSprintRepository: vi.fn(),
      createProjectWorkflowRepository: vi.fn(),
      createSubIssueRepository: vi.fn(),
      createStatusUpdateRepository: vi.fn(),
    };
  });
  return { GitHubRepositoryFactory: mockFactory };
});

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

interface ProjectItemFixture {
  id?: string;
  projectId: string;
  claimedBy?: string;
  status?: string;
  /** Extra field values (e.g. the field a view sorts by). */
  fields?: Array<{ name: string; value: string }>;
}

interface IssueFixture {
  id?: string;
  number: number;
  title?: string;
  body?: string;
  createdAt?: string;
  labels?: string[];
  milestone?: { title: string; dueOn?: string | null } | null;
  claimedBy?: string;
  status?: string;
  projectItems?: ProjectItemFixture[];
  /** Native "blocked by" edges (issue numbers). */
  blockedBy?: number[];
}
interface ProjectFieldValueFixture {
  field: { name: string };
  text?: string;
  name?: string;
  number?: number;
}

interface ProjectItemNodeFixture {
  id: string;
  project: { id: string };
  fieldValues: { nodes: ProjectFieldValueFixture[] };
}

interface IssueNodeFixture {
  id: string;
  number: number;
  title: string;
  body: string;
  state: "OPEN";
  createdAt: string;
  labels: { nodes: Array<{ name: string }> };
  milestone: { title: string; dueOn?: string | null } | null;
  blockedBy?: { nodes: Array<{ number: number }> };
  projectItems: { nodes: ProjectItemNodeFixture[] };
}
type GraphqlVars = Record<string, string | number | undefined>;

function projectItemFieldValues(claimedBy?: string, status?: string): ProjectFieldValueFixture[] {
  return [
    ...(claimedBy ? [{ field: { name: "agent_claimed_by" }, text: claimedBy }] : []),
    ...(status ? [{ field: { name: "agent_status" }, name: status }] : []),
  ];
}

function makeIssue(overrides: IssueFixture): IssueNodeFixture {
  const {
    id = `issue-${overrides.number}`,
    number,
    title = `Task ${number}`,
    body = "",
    createdAt = "2026-01-01T00:00:00Z",
    labels = [],
    milestone = null,
    claimedBy,
    status,
    projectItems,
    blockedBy,
  } = overrides;

  const nodes = (projectItems ?? [{ projectId: "project-1", claimedBy, status }]).map((item) => ({
    id: item.id ?? `item-${number}`,
    project: { id: item.projectId },
    fieldValues: {
      nodes: [
        ...projectItemFieldValues(item.claimedBy, item.status),
        ...(item.fields ?? []).map((f) => ({ field: { name: f.name }, text: f.value })),
      ],
    },
  }));

  return {
    id,
    number,
    title,
    body,
    state: "OPEN",
    createdAt,
    labels: { nodes: labels.map((name) => ({ name })) },
    milestone,
    ...(blockedBy ? { blockedBy: { nodes: blockedBy.map((number) => ({ number })) } } : {}),
    projectItems: { nodes },
  };
}

function makeAgent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    name: `agent-${id}`,
    role: "engineer",
    runtime: "claude-code",
    capabilities: ["typescript"],
    status: "idle",
    registeredAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

/** Ids the stateful hot-field mutation mock recognises for fields created on demand. */
const CREATED_FIELD_IDS: Record<string, string> = {
  agent_heartbeat_at: "f-heartbeat-at",
  agent_progress: "f-progress",
};

const LIST_FIELDS_RESPONSE = {
  node: {
    fields: {
      nodes: [
        { id: "f-claimed-by", name: "agent_claimed_by", dataType: "TEXT" },
        { id: "f-claimed-at", name: "agent_claimed_at", dataType: "TEXT" },
        { id: "f-started-at", name: "agent_started_at", dataType: "TEXT" },
        {
          id: "f-status",
          name: "agent_status",
          dataType: "SINGLE_SELECT",
          options: [
            { id: "opt-unclaimed", name: "unclaimed" },
            { id: "opt-in-progress", name: "in_progress" },
            { id: "opt-review", name: "review" },
            { id: "opt-completed", name: "completed" },
            { id: "opt-blocked", name: "blocked" },
          ],
        },
        { id: "f-heartbeat-at", name: "agent_heartbeat_at", dataType: "TEXT" },
        { id: "f-progress", name: "agent_progress", dataType: "NUMBER" },
        { id: "f-work-branch", name: "agent_work_branch", dataType: "TEXT" },
        { id: "f-pr-number", name: "agent_pr_number", dataType: "NUMBER" },
        { id: "f-status-entered-at", name: "Status Entered At", dataType: "TEXT" },
      ],
    },
  },
};

const gatesOff: OpsPolicyProvider = {
  get: async () => ({
    ...defaultOpsPolicyDocument(new Date()),
    workLoop: { requireReview: false, requireLinkedPr: false, reviewerRoleRequired: false },
  }),
};

describe("TaskCheckoutService", () => {
  let service: TaskCheckoutService;
  let mockFactory: Mocked<GitHubRepositoryFactory>;
  let mockAgentStore: InMemoryAgentStore;
  /** The registry holds exactly this agent record (checkout reads the registry once). */
  const seedAgent = (agent: Agent): void => {
    mockAgentStore.agents.set(agent.id, agent);
  };
  let octokit: {
    rest: {
      issues: { createComment: Mock; update: Mock; get: Mock };
      pulls: { get: Mock; listReviews: Mock };
    };
  };
  let issuesFixture: IssueNodeFixture[];
  let graphqlMock: Mock;
  // Simulated project field persistence written by mutations.
  let persistedClaims: Map<string, string>;
  let clearedClaims: Set<string>;
  let persistedStatuses: Map<string, string>;
  let persistedHeartbeats: Map<string, { at?: string; progress?: number; branch?: string }>;
  let fieldsResponse: typeof LIST_FIELDS_RESPONSE;
  let createFieldMock: Mock<(projectId: string, data: { name: string }) => Promise<{ id: string }>>;
  let poolPageSize = 50;

  function removeFields(...names: string[]): void {
    fieldsResponse = {
      node: {
        fields: {
          nodes: fieldsResponse.node.fields.nodes.filter((field) => !names.includes(field.name)),
        },
      },
    };
  }

  function createdFieldNames(): string[] {
    return createFieldMock.mock.calls.map(([, data]) => data.name);
  }

  function applyPersistedFields(issue: IssueNodeFixture): IssueNodeFixture {
    return {
      ...issue,
      projectItems: {
        nodes: issue.projectItems.nodes.map((item) => {
          const fieldValues = item.fieldValues.nodes.filter((fv) => {
            if (fv.field?.name === "agent_claimed_by" && clearedClaims.has(item.id)) return false;
            if (fv.field?.name === "agent_status" && persistedStatuses.has(item.id)) return false;
            return true;
          });

          const persisted = persistedClaims.get(item.id);
          if (persisted) {
            const existing = fieldValues.findIndex((fv) => fv.field?.name === "agent_claimed_by");
            const claimed = { field: { name: "agent_claimed_by" }, text: persisted };
            if (existing >= 0) fieldValues[existing] = claimed;
            else fieldValues.push(claimed);
          }

          const status = persistedStatuses.get(item.id);
          if (status) {
            fieldValues.push({ field: { name: "agent_status" }, name: status });
          }

          const hot = persistedHeartbeats.get(item.id);
          if (hot?.at) fieldValues.push({ field: { name: "agent_heartbeat_at" }, text: hot.at });
          if (hot?.progress !== undefined) {
            fieldValues.push({ field: { name: "agent_progress" }, number: hot.progress });
          }
          if (hot?.branch)
            fieldValues.push({ field: { name: "agent_work_branch" }, text: hot.branch });

          return { ...item, fieldValues: { nodes: fieldValues } };
        }),
      },
    };
  }

  function statusNameForOption(optionId: string): string | undefined {
    const statusByOptionId: Record<string, string> = {
      "opt-unclaimed": "unclaimed",
      "opt-in-progress": "in_progress",
      "opt-review": "review",
      "opt-completed": "completed",
    };
    return statusByOptionId[optionId];
  }

  function configureGraphqlMock() {
    graphqlMock.mockImplementation(async (query: string, vars: GraphqlVars) => {
      // Field writes: single mutations (`$fieldId`/`$value`) and batched documents
      // (`$f0`/`$v0`, ...) both reduce to an ordered list of set/clear operations.
      if (typeof vars.itemId === "string") {
        const itemId = vars.itemId;
        for (const op of query.matchAll(
          /(update|clear)ProjectV2ItemFieldValue\(input: \{[^}]*?fieldId: \$(\w+)/g
        )) {
          const clearing = op[1] === "clear";
          const fieldId = vars[op[2] as string];
          const value = op[2] === "fieldId" ? vars.value : vars[`v${(op[2] as string).slice(1)}`];
          if (clearing) {
            if (fieldId === "f-heartbeat-at") persistedHeartbeats.delete(itemId);
            if (fieldId === "f-claimed-by") {
              persistedClaims.delete(itemId);
              clearedClaims.add(itemId);
            }
            continue;
          }
          if (fieldId === "f-claimed-by" && typeof value === "string") {
            persistedClaims.set(itemId, value);
            clearedClaims.delete(itemId);
          }
          if (fieldId === "f-status") {
            const status = typeof value === "string" ? statusNameForOption(value) : undefined;
            if (status) persistedStatuses.set(itemId, status);
          }
          const hot = persistedHeartbeats.get(itemId) ?? {};
          if (fieldId === "f-heartbeat-at") hot.at = String(value);
          else if (fieldId === "f-progress") hot.progress = Number(value);
          else if (fieldId === "f-work-branch") hot.branch = String(value);
          else continue;
          persistedHeartbeats.set(itemId, hot);
        }
      }

      // Batched heartbeat read (reclaim, metrics)
      if (query.includes("i0: issue(")) {
        const repository: Record<string, unknown> = {};
        for (const match of query.matchAll(/(i\d+): issue\(number: (\d+)\)/g)) {
          const issue = issuesFixture.find((candidate) => candidate.number === Number(match[2]));
          repository[match[1]] = issue
            ? { projectItems: applyPersistedFields(issue).projectItems }
            : null;
        }
        return { repository };
      }

      // Project pool (checkout): the project's items, paged by poolPageSize
      if (/items\(first: \d+/.test(query) && typeof vars.projectId === "string") {
        const projectItems = issuesFixture.flatMap((issue) => {
          const applied = applyPersistedFields(issue);
          const item = applied.projectItems.nodes.find((n) => n.project.id === vars.projectId);
          return item ? [{ issue: applied, item }] : [];
        });
        const start = vars.cursor ? Number(vars.cursor) : 0;
        const slice = projectItems.slice(start, start + poolPageSize);
        const end = start + slice.length;
        return {
          node: {
            items: {
              nodes: slice.map(({ issue, item }) => ({
                id: item.id,
                isArchived: false,
                content: {
                  id: issue.id,
                  number: issue.number,
                  title: issue.title,
                  body: issue.body,
                  state: issue.state,
                  createdAt: issue.createdAt,
                  repository: { nameWithOwner: "test-owner/test-repo" },
                  labels: issue.labels,
                  milestone: issue.milestone,
                  ...(issue.blockedBy ? { blockedBy: issue.blockedBy } : {}),
                  projectItems: { totalCount: issue.projectItems.nodes.length },
                },
                fieldValues: item.fieldValues,
              })),
              pageInfo: { hasNextPage: end < projectItems.length, endCursor: String(end) },
            },
          },
        };
      }

      // Project fields lookup
      if (vars.projectId && vars.itemId === undefined && vars.number === undefined) {
        return fieldsResponse;
      }
      // Open issues list
      if (
        vars.owner &&
        vars.repo &&
        vars.cursor === undefined &&
        vars.itemId === undefined &&
        vars.number === undefined
      ) {
        return {
          repository: {
            issues: {
              nodes: issuesFixture.map(applyPersistedFields),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        };
      }
      // Fresh item read (atomic claim verification)
      if (typeof vars.itemId === "string") {
        const issue = issuesFixture
          .map(applyPersistedFields)
          .find((candidateIssue) =>
            candidateIssue.projectItems.nodes.some((item) => item.id === vars.itemId)
          );
        const item = issue?.projectItems.nodes.find(
          (candidateItem) => candidateItem.id === vars.itemId
        );
        return {
          node: item
            ? {
                project: { id: item.project.id },
                fieldValues: { nodes: item.fieldValues.nodes },
              }
            : null,
        };
      }
      // Issue project items lookup (heartbeat target resolution, clearClaimFields)
      if (vars.number != null) {
        const issue = issuesFixture.find((candidateIssue) => candidateIssue.number === vars.number);
        return {
          repository: {
            issue: issue ? { projectItems: applyPersistedFields(issue).projectItems } : null,
          },
        };
      }
      return { node: { fields: { nodes: [] } } };
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    issuesFixture = [];
    persistedClaims = new Map();
    clearedClaims = new Set();
    persistedStatuses = new Map();
    persistedHeartbeats = new Map();
    fieldsResponse = structuredClone(LIST_FIELDS_RESPONSE);
    clearItemHeartbeatTargets();
    clearProvisionedAgentProjects();
    clearPoolPageGuesses();
    createFieldMock = vi.fn(async (_projectId: string, data: { name: string }) => {
      await Promise.resolve();
      const id = CREATED_FIELD_IDS[data.name] ?? `f-${data.name}`;
      fieldsResponse.node.fields.nodes.push({
        id,
        name: data.name,
        dataType: data.name === "agent_progress" ? "NUMBER" : "TEXT",
      });
      return { id };
    });

    octokit = {
      rest: {
        issues: {
          createComment: vi.fn(async () => ({ data: {} })),
          update: vi.fn(async () => ({ data: {} })),
          get: vi.fn(async () => ({ data: { state: "open" } })),
        },
        pulls: {
          get: vi.fn(),
          listReviews: vi.fn(),
        },
      },
    };

    graphqlMock = vi.fn();

    mockFactory = {
      getConfig: vi.fn(() => ({ owner: "test-owner", repo: "test-repo" })),
      getOctokit: vi.fn(() => octokit),
      graphql: graphqlMock,
      createProjectRepository: vi.fn(() => ({
        listViews: vi.fn(async () => [] as unknown[]),
        createField: createFieldMock,
      })),
    } as unknown as Mocked<GitHubRepositoryFactory>;

    mockAgentStore = new InMemoryAgentStore();

    // The lifecycle tests below cover the loop mechanics with the work-loop gates off;
    // TaskCheckoutService.workloop.test.ts covers the gates themselves.
    service = new TaskCheckoutService(
      asFactory(mockFactory),
      mockAgentStore as unknown as AgentStore,
      undefined,
      undefined,
      undefined,
      undefined,
      gatesOff
    );

    configureGraphqlMock();
  });

  describe("checkoutTask — strategy selection", () => {
    it("claims the highest-priority task by default", async () => {
      issuesFixture = [
        makeIssue({ number: 1, title: "Low", labels: ["priority:low"] }),
        makeIssue({ number: 2, title: "High", labels: ["priority:high"] }),
      ];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", { projectId: "project-1" });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(2);
      expect(result.selectionRationale).toContain("priority");
    });

    it("honors oldest_first strategy", async () => {
      issuesFixture = [
        makeIssue({ number: 1, createdAt: "2026-03-01T00:00:00Z" }),
        makeIssue({ number: 2, createdAt: "2026-01-01T00:00:00Z" }),
      ];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", {
        projectId: "project-1",
        strategy: "oldest_first",
      });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(2);
    });

    it("honors skills_match strategy", async () => {
      issuesFixture = [
        makeIssue({ number: 1, labels: ["ruby"] }),
        makeIssue({ number: 2, labels: ["typescript"] }),
      ];
      seedAgent(makeAgent("agent-1", { capabilities: ["typescript"] }));

      const result = await service.checkoutTask("agent-1", {
        projectId: "project-1",
        strategy: "skills_match",
      });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(2);
    });

    it("honors milestone_deadline strategy (earliest due date first)", async () => {
      issuesFixture = [
        makeIssue({ number: 1, milestone: { title: "M1", dueOn: "2026-06-01T00:00:00Z" } }),
        makeIssue({ number: 2, milestone: { title: "M2", dueOn: "2026-04-01T00:00:00Z" } }),
        makeIssue({ number: 3, milestone: null }),
      ];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", {
        projectId: "project-1",
        strategy: "milestone_deadline",
      });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(2);
    });

    it("skips claimed and non-unclaimed issues", async () => {
      issuesFixture = [
        makeIssue({ number: 1, claimedBy: "agent-other" }),
        makeIssue({ number: 2, status: "in_progress" }),
        makeIssue({ number: 3 }),
      ];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", { projectId: "project-1" });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(3);
    });

    it("filters by label and projectId", async () => {
      issuesFixture = [
        makeIssue({ number: 1, labels: ["backend"] }),
        makeIssue({ number: 2, labels: ["frontend"] }),
      ];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", {
        projectId: "project-1",
        strategy: "highest_priority",
        labels: ["frontend"],
      });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(2);
    });

    it("uses the matching project item when projectId is provided", async () => {
      issuesFixture = [
        makeIssue({
          number: 1,
          projectItems: [
            { id: "item-1-alpha", projectId: "project-alpha" },
            { id: "item-1-beta", projectId: "project-beta" },
          ],
        }),
      ];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", { projectId: "project-beta" });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(1);
      expect(persistedClaims.get("item-1-beta")).toBe("agent-1");
      expect(persistedClaims.has("item-1-alpha")).toBe(false);
    });

    it("claims the first task in the order of the named view", async () => {
      // The view sorts its pool by "Priority" (descending), so the task with
      // the higher value is handed out first — even though the other one is
      // older.
      (mockFactory.createProjectRepository as unknown as Mock).mockReturnValue({
        listViews: vi.fn(async () => [
          {
            id: "view-1",
            name: "Sprint",
            layout: "board",
            sortBy: [{ field: "Priority", direction: "DESC" }],
          },
        ]),
      });
      issuesFixture = [
        makeIssue({
          number: 1,
          projectItems: [
            { id: "item-1", projectId: "project-1", fields: [{ name: "Priority", value: "1" }] },
          ],
        }),
        makeIssue({
          number: 2,
          projectItems: [
            { id: "item-2", projectId: "project-1", fields: [{ name: "Priority", value: "9" }] },
          ],
        }),
      ];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", {
        projectId: "project-1",
        view: "Sprint",
      });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(2);
    });

    it("skips a task that is already claimed on another board", async () => {
      // The same issue is tracked on two boards. It is being worked on one of
      // them, so it must not be handed out on the other.
      issuesFixture = [
        makeIssue({
          number: 1,
          projectItems: [
            { id: "item-1-alpha", projectId: "project-alpha", claimedBy: "agent-other" },
            { id: "item-1-beta", projectId: "project-beta" },
          ],
        }),
      ];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", { projectId: "project-beta" });

      expect(result.success).toBe(false);
      expect(persistedClaims.has("item-1-beta")).toBe(false);
      expect(persistedClaims.has("item-1-alpha")).toBe(false);
    });

    it("fails direct assignment when issue is not in the requested project", async () => {
      issuesFixture = [makeIssue({ number: 7 })];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", {
        issueNumber: 7,
        projectId: "project-other",
      });

      expect(result.success).toBe(false);
      expect(result.message).toContain("not in project project-other");
      expect(mockAgentStore.writes).toHaveLength(0);
      expect(persistedClaims.size).toBe(0);
    });

    it("returns failure when no tasks are available", async () => {
      seedAgent(makeAgent("agent-1"));
      const result = await service.checkoutTask("agent-1", { projectId: "project-1" });
      expect(result.success).toBe(false);
      expect(result.message).toContain("No unclaimed tasks");
    });

    it("rejects agents that already hold a task", async () => {
      seedAgent(makeAgent("agent-1", { currentTaskId: "99" }));
      const result = await service.checkoutTask("agent-1", { projectId: "project-1" });
      expect(result.success).toBe(false);
      expect(result.message).toContain("already has a task");
    });
  });

  describe("checkoutTask — dependency awareness", () => {
    it("skips issues blocked by an open issue when skipBlocked is set", async () => {
      issuesFixture = [makeIssue({ number: 1, body: "Blocked by #2" }), makeIssue({ number: 2 })];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", {
        projectId: "project-1",
        skipBlocked: true,
      });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(2);
    });

    it("skips issues with a blocked label when skipBlocked is set", async () => {
      issuesFixture = [makeIssue({ number: 1, labels: ["blocked"] }), makeIssue({ number: 2 })];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", {
        projectId: "project-1",
        skipBlocked: true,
      });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(2);
    });

    it("does not filter blocked issues when skipBlocked is false", async () => {
      issuesFixture = [makeIssue({ number: 1, body: "Blocked by #2" }), makeIssue({ number: 2 })];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", {
        projectId: "project-1",
        strategy: "oldest_first",
        skipBlocked: false,
      });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(1);
    });

    it("skips blocked issues by default, without asking", async () => {
      issuesFixture = [makeIssue({ number: 1, body: "Blocked by #2" }), makeIssue({ number: 2 })];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", {
        projectId: "project-1",
        strategy: "oldest_first",
      });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(2);
    });

    it("skips a task whose open native blocker lies outside the pool read so far", async () => {
      const blocked = makeIssue({ number: 1 });
      blocked.blockedBy = { nodes: [{ number: 999, state: "OPEN" } as { number: number }] };
      const closedBlocker = makeIssue({ number: 2 });
      closedBlocker.blockedBy = { nodes: [{ number: 998, state: "CLOSED" } as { number: number }] };
      issuesFixture = [blocked, closedBlocker];
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", {
        projectId: "project-1",
        strategy: "oldest_first",
      });

      expect(result.issueNumber).toBe(2);
    });

    it("skips issues whose native blocker edge points at an open issue", async () => {
      // The native "blocked by" edge is authoritative — no label, no body
      // reference.
      issuesFixture = [makeIssue({ number: 1, blockedBy: [2] }), makeIssue({ number: 2 })];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", {
        projectId: "project-1",
        skipBlocked: true,
      });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(2);
    });

    it("honors every blocker reference in supported phrases", async () => {
      issuesFixture = [
        makeIssue({ number: 1, body: "Depends on #99 and #2" }),
        makeIssue({ number: 2 }),
      ];
      seedAgent(makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", {
        projectId: "project-1",
        skipBlocked: true,
      });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(2);
    });
  });

  describe("checkoutTask — project-scoped pool", () => {
    const poolQueries = (): unknown[][] =>
      graphqlMock.mock.calls.filter(([query]) => /items\(first: \d+/.test(String(query)));
    const repoWideQueries = (): unknown[][] =>
      graphqlMock.mock.calls.filter(([query]) => String(query).includes("issues(first: 100"));

    afterEach(() => {
      poolPageSize = 50;
    });

    it("reads the named project's items and never the repo-wide issue list", async () => {
      issuesFixture = [makeIssue({ number: 1 })];
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", { projectId: "project-1" });

      expect(result.success).toBe(true);
      expect(poolQueries()).toHaveLength(1);
      expect((poolQueries()[0][1] as GraphqlVars).projectId).toBe("project-1");
      expect(repoWideQueries()).toHaveLength(0);
    });

    it("reaches a claimable task that sits beyond the first page", async () => {
      poolPageSize = 2;
      issuesFixture = [
        ...[1, 2, 3, 4].map((n) =>
          makeIssue({ number: n, claimedBy: "agent-other", status: "in_progress" })
        ),
        makeIssue({ number: 5 }),
      ];
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", { projectId: "project-1" });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(5);
      expect(poolQueries()).toHaveLength(3);
    });

    it("stops paging once enough claimable tasks were seen", async () => {
      issuesFixture = Array.from({ length: 120 }, (_, i) => makeIssue({ number: i + 1 }));
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", { projectId: "project-1" });

      expect(result.success).toBe(true);
      expect(poolQueries()).toHaveLength(1);
    });

    it("ignores items of other projects when a project is named", async () => {
      issuesFixture = [
        makeIssue({ number: 1, projectItems: [{ projectId: "project-other" }] }),
        makeIssue({ number: 2 }),
      ];
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", { projectId: "project-1" });

      expect(result.issueNumber).toBe(2);
    });

    it("refuses an unknown view before any pool query", async () => {
      issuesFixture = [makeIssue({ number: 1 })];
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1"));

      const unknown = await service.checkoutTask("agent-1", {
        view: "Nope",
        projectId: "project-1",
      });

      expect(unknown.success).toBe(false);
      expect(unknown.message).toContain("not found");
      expect(poolQueries()).toHaveLength(0);
    });

    it("only claims from the requested milestone", async () => {
      issuesFixture = [
        makeIssue({ number: 1, milestone: { title: "v1" } }),
        makeIssue({ number: 2, milestone: { title: "v2" } }),
      ];
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", {
        projectId: "project-1",
        milestone: "v2",
      });

      expect(result.issueNumber).toBe(2);
    });

    it("tells a holder which task it already holds", async () => {
      mockAgentStore.agents.set(
        "agent-1",
        makeAgent("agent-1", { currentTaskId: "42", currentTaskTitle: "Fix login" })
      );

      const result = await service.checkoutTask("agent-1", { projectId: "project-1" });

      expect(result.success).toBe(false);
      expect(result.issueNumber).toBe(42);
      expect(result.issueTitle).toBe("Fix login");
    });

    it("hands the newest rejection feedback, however many comments precede it, to the rework claimant", async () => {
      const comment = (n: number, body: string) => ({
        body,
        created_at: `2026-01-${String((n % 28) + 1).padStart(2, "0")}T00:00:00Z`,
      });
      const firstPage = Array.from({ length: 100 }, (_, i) =>
        comment(i, i === 3 ? "## Agent Work Rejected\n**Feedback:** OLD" : `chatter ${i}`)
      );
      const secondPage = [comment(1, "## Agent Work Rejected\n**Feedback:** NEWEST")];
      const listComments = vi.fn(async ({ page }: { page: number }) => ({
        data: page === 1 ? firstPage : secondPage,
      }));
      Object.assign(octokit.rest.issues, { listComments });
      issuesFixture = [makeIssue({ number: 7 })];
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", { projectId: "project-1" });

      expect(result.reworkFeedback?.body).toContain("NEWEST");
      expect(result.reworkFeedback?.body).not.toContain("OLD");
    });
  });

  describe("agent work loop", () => {
    const minutesAgo = (minutes: number): string =>
      new Date(Date.now() - minutes * 60_000).toISOString();
    const submitted = (): void => {
      mockAgentStore.agents.set(
        "agent-1",
        makeAgent("agent-1", { currentTaskId: "42", status: "needs_review" })
      );
      mockAgentStore.agents.set("reviewer-1", makeAgent("reviewer-1", { role: "reviewer" }));
    };

    it("release returns the real outcome and records the reason on the issue", async () => {
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1", { currentTaskId: "42" }));
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];

      const result = await service.releaseTask("agent-1", "42", "Missing API credentials");

      expect(result.success).toBe(true);
      expect(octokit.rest.issues.createComment).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.stringContaining("Missing API credentials") })
      );
      const refused = await service.releaseTask("agent-1", "issue-42");
      expect(refused.success).toBe(false);
      expect(refused.message).toContain("issue number");
    });

    it("a release by an agent that does not hold the task fails", async () => {
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1", { currentTaskId: "7" }));

      const result = await service.releaseTask("agent-1", "42");

      expect(result.success).toBe(false);
    });

    it("complete does not report success, and the agent keeps the task, when the issue cannot be closed", async () => {
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1", { currentTaskId: "42" }));
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];
      octokit.rest.issues.update.mockRejectedValue(new Error("403 forbidden"));

      const result = await service.completeTask("agent-1", "42", "done");

      expect(result.success).toBe(false);
      expect(result.message).toContain("403 forbidden");
      expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBe("42");
    });

    it("complete says why no next task was checked out", async () => {
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1", { currentTaskId: "42" }));
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];

      const result = await service.completeTask("agent-1", "42", "done");

      expect(result.success).toBe(true);
      expect(result.nextTask).toBeUndefined();
      expect(result.nextTaskUnavailable).toContain("No unclaimed tasks");
    });

    it("complete leaves a comment that names the agent in the form the scorecards read to credit it", async () => {
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1", { currentTaskId: "42" }));
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];

      await service.completeTask("agent-1", "42", "done");

      const comments = octokit.rest.issues.createComment.mock.calls.map(([params]) => params.body);
      expect(deliveringAgent(comments)).toBe("agent-1");
    });

    describe("complete with actualPoints", () => {
      const memoryStore = (): CalibrationStore & { rows: CalibrationRecord[] } => {
        const rows: CalibrationRecord[] = [];
        return {
          rows,
          read: async () => [...rows],
          append: async (record) => {
            rows.push(record);
            return [...rows];
          },
        };
      };
      const withCalibration = (store: CalibrationStore) =>
        new TaskCheckoutService(
          asFactory(mockFactory),
          mockAgentStore as unknown as AgentStore,
          undefined,
          undefined,
          undefined,
          undefined,
          gatesOff,
          new CalibrationLedger(store)
        );
      const claimed = (estimate?: number): void => {
        mockAgentStore.agents.set("agent-1", makeAgent("agent-1", { currentTaskId: "42" }));
        const issue = makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" });
        if (estimate !== undefined) {
          issue.projectItems.nodes[0]?.fieldValues.nodes.push({
            field: { name: "Estimate" },
            number: estimate,
          });
        }
        issuesFixture = [issue];
      };

      it("records the actual against the task's Estimate", async () => {
        const store = memoryStore();
        claimed(5);

        const result = await withCalibration(store).completeTask("agent-1", "42", "done", {
          actualPoints: 8,
          autoCheckoutNext: false,
        });

        expect(result.success).toBe(true);
        expect(result.warnings).toBeUndefined();
        expect(store.rows).toEqual([
          expect.objectContaining({
            projectId: "project-1",
            taskId: "42",
            estimatedPoints: 5,
            actualPoints: 8,
          }),
        ]);
      });

      it("completes with a warning, recording nothing, when the task has no Estimate", async () => {
        const store = memoryStore();
        claimed();

        const result = await withCalibration(store).completeTask("agent-1", "42", "done", {
          actualPoints: 8,
          autoCheckoutNext: false,
        });

        expect(result.success).toBe(true);
        expect(result.warnings?.join(" ")).toContain("no Estimate");
        expect(store.rows).toEqual([]);
      });

      it("a store failure does not undo the completion", async () => {
        claimed(5);
        const failing: CalibrationStore = {
          read: async () => [],
          append: async () => {
            throw new Error("409 contended");
          },
        };

        const result = await withCalibration(failing).completeTask("agent-1", "42", "done", {
          actualPoints: 3,
          autoCheckoutNext: false,
        });

        expect(result.success).toBe(true);
        expect(result.warnings?.join(" ")).toContain("409 contended");
      });

      it("records nothing when actualPoints is not given", async () => {
        const store = memoryStore();
        claimed(5);

        await withCalibration(store).completeTask("agent-1", "42", "done", {
          autoCheckoutNext: false,
        });

        expect(store.rows).toEqual([]);
      });
    });

    it("approve refuses a task that is not awaiting review and closes nothing", async () => {
      mockAgentStore.agents.set(
        "agent-1",
        makeAgent("agent-1", { currentTaskId: "42", status: "working" })
      );
      mockAgentStore.agents.set("reviewer-1", makeAgent("reviewer-1", { role: "reviewer" }));
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];

      const result = await service.approveTask("reviewer-1", "42");

      expect(result.success).toBe(false);
      expect(result.message).toContain("not awaiting review");
      expect(octokit.rest.issues.update).not.toHaveBeenCalled();
    });

    it("an agent cannot approve or reject the work it submitted itself", async () => {
      submitted();
      issuesFixture = [makeIssue({ number: 42, status: "review" })];

      const approve = await service.approveTask("agent-1", "42");
      const reject = await service.rejectTask("agent-1", "42", "nope");

      expect(approve.success).toBe(false);
      expect(reject.success).toBe(false);
      expect(approve.message).toContain("own work");
      expect(octokit.rest.issues.update).not.toHaveBeenCalled();
    });

    it("a verdict is recorded once: a second approve finds the task no longer in review", async () => {
      submitted();
      issuesFixture = [makeIssue({ number: 42, status: "review" })];

      const first = await service.approveTask("reviewer-1", "42", "LGTM");
      const second = await service.approveTask("reviewer-1", "42", "LGTM again");
      const reject = await service.rejectTask("reviewer-1", "42", "too late");

      expect(first.success).toBe(true);
      expect(second.success).toBe(false);
      expect(reject.success).toBe(false);
      expect(octokit.rest.issues.update).toHaveBeenCalledTimes(1);
    });

    it("approve reports failure, and releases nobody, when the issue cannot be closed", async () => {
      submitted();
      issuesFixture = [makeIssue({ number: 42, status: "review" })];
      octokit.rest.issues.update.mockRejectedValue(new Error("boom"));

      const result = await service.approveTask("reviewer-1", "42");

      expect(result.success).toBe(false);
      expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBe("42");
    });

    it("reject fails, and releases nobody, when the feedback cannot be recorded", async () => {
      submitted();
      issuesFixture = [makeIssue({ number: 42, status: "review" })];
      octokit.rest.issues.createComment.mockRejectedValue(new Error("comment failed"));

      const result = await service.rejectTask("reviewer-1", "42", "Add tests");

      expect(result.success).toBe(false);
      expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBe("42");
    });

    it("reclaim never takes back a task that is in review", async () => {
      mockAgentStore.agents.set(
        "agent-1",
        makeAgent("agent-1", {
          currentTaskId: "42",
          status: "needs_review",
          lastHeartbeat: minutesAgo(300),
        })
      );
      issuesFixture = [makeIssue({ number: 42, status: "review" })];

      const result = await service.reclaimStaleTasks(30);

      expect(result.reclaimed).toBe(0);
      expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBe("42");
    });

    it("reclaim never takes the claim away from an external worker such as Copilot", async () => {
      mockAgentStore.agents.set(
        "copilot-42",
        makeAgent("copilot-42", {
          currentTaskId: "42",
          status: "working",
          lastHeartbeat: minutesAgo(300),
          metadata: { external: "copilot", issueNumber: 42 },
        })
      );
      issuesFixture = [makeIssue({ number: 42, claimedBy: "copilot-42", status: "in_progress" })];

      const result = await service.reclaimStaleTasks(30);

      expect(result.reclaimed).toBe(0);
      expect(mockAgentStore.agents.get("copilot-42")?.currentTaskId).toBe("42");
    });

    it("reclaim dryRun lists what would be reclaimed and changes nothing", async () => {
      mockAgentStore.agents.set(
        "agent-1",
        makeAgent("agent-1", {
          currentTaskId: "42",
          currentTaskTitle: "Fix login",
          status: "working",
          lastHeartbeat: minutesAgo(90),
        })
      );
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];
      persistedHeartbeats.set("item-42", { at: minutesAgo(90), progress: 60 });

      const result = await service.reclaimStaleTasks(30, { dryRun: true });

      expect(result.dryRun).toBe(true);
      expect(result.reclaimed).toBe(0);
      expect(result.details).toEqual([
        expect.objectContaining({
          agentId: "agent-1",
          taskId: "42",
          title: "Fix login",
          lastProgress: 60,
        }),
      ]);
      expect(result.details[0].heartbeatAgeMinutes).toBeGreaterThanOrEqual(89);
      expect(mockAgentStore.writes).toHaveLength(0);
      expect(octokit.rest.issues.createComment).not.toHaveBeenCalled();
      expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBe("42");
    });

    it("a heartbeat after submit is acknowledged and keeps the agent in needs_review", async () => {
      submitted();
      issuesFixture = [makeIssue({ number: 42, status: "review" })];

      const result = await service.processHeartbeat({
        agentId: "agent-1",
        status: "working",
        timestamp: new Date().toISOString(),
      });

      expect(result.success).toBe(true);
      expect(mockAgentStore.agents.get("agent-1")?.status).toBe("needs_review");
    });

    it("a heartbeat does not clear budget_exhausted and tells the agent to release", async () => {
      mockAgentStore.agents.set(
        "agent-1",
        makeAgent("agent-1", {
          currentTaskId: "42",
          status: "budget_exhausted",
          lastHeartbeat: minutesAgo(1),
        })
      );
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];

      const result = await service.processHeartbeat({
        agentId: "agent-1",
        status: "working",
        timestamp: new Date().toISOString(),
      });

      expect(result.success).toBe(true);
      expect(result.notice).toContain("release_task");
      expect(mockAgentStore.agents.get("agent-1")?.status).toBe("budget_exhausted");
    });

    it("a taskless beat repairs a record left working or blocked with no task (8s6.64)", async () => {
      for (const status of ["working", "blocked"] as const) {
        mockAgentStore.agents.set("agent-1", makeAgent("agent-1", { status }));

        const result = await service.processHeartbeat({
          agentId: "agent-1",
          status: "working",
          timestamp: new Date().toISOString(),
        });

        expect(result.success).toBe(true);
        expect(mockAgentStore.agents.get("agent-1")?.status).toBe("idle");
      }
    });

    it("a heartbeat naming a task the agent does not hold is refused and invents no claim", async () => {
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1", { status: "idle" }));

      const result = await service.processHeartbeat({
        agentId: "agent-1",
        status: "working",
        taskId: "issue-42",
        timestamp: new Date().toISOString(),
      });

      expect(result.success).toBe(false);
      expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBeUndefined();
    });
  });

  describe("work-loop policy: review gate, linked PR, rework hand-back", () => {
    const minutesAgo = (minutes: number): string =>
      new Date(Date.now() - minutes * 60_000).toISOString();

    function serviceWith(policy: {
      workLoop?: Partial<WorkLoopPolicy>;
      stale?: StalePolicy;
    }): TaskCheckoutService {
      return new TaskCheckoutService(
        asFactory(mockFactory),
        mockAgentStore as unknown as AgentStore,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          get: async () => {
            const base = defaultOpsPolicyDocument(new Date());
            return {
              ...base,
              workLoop: { ...base.workLoop, ...policy.workLoop },
              stale: policy.stale ?? base.stale,
            };
          },
        }
      );
    }

    /** The pull request GitHub returns; null = none. */
    let pullRequest: { body: string; linked: number[] } | null;
    /** Work-product comments on issue 42, as WorkProductStore wrote them. */
    let issueComments: Array<{ body: string; created_at: string }>;

    function workProductComment(over: Partial<WorkProduct>): { body: string; created_at: string } {
      const product: WorkProduct = {
        id: "wp-1",
        agentId: "agent-1",
        taskId: "42",
        commitShas: [],
        filesChanged: [],
        summary: "done",
        submittedAt: "2026-02-01T00:00:00Z",
        ...over,
      };
      return {
        body: `## Agent Work Product\n\n${WORK_PRODUCT_MARKER} ${JSON.stringify(product)} -->\n`,
        created_at: product.submittedAt,
      };
    }

    beforeEach(() => {
      pullRequest = { body: "Closes #42", linked: [] };
      issueComments = [];
      Object.assign(octokit.rest.issues, {
        listComments: vi.fn(async () => ({ data: issueComments })),
      });
      const base = graphqlMock.getMockImplementation() as (q: string, v: GraphqlVars) => unknown;
      graphqlMock.mockImplementation(async (query: string, vars: GraphqlVars) =>
        query.includes("pullRequest(number")
          ? {
              repository: {
                pullRequest: pullRequest && {
                  number: vars.number,
                  url: "https://github.com/o/r/pull/9",
                  body: pullRequest.body,
                  closingIssuesReferences: {
                    nodes: pullRequest.linked.map((number) => ({ number })),
                  },
                },
              },
            }
          : base(query, vars)
      );
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];
      mockAgentStore.agents.set(
        "agent-1",
        makeAgent("agent-1", { currentTaskId: "42", status: "working" })
      );
      mockAgentStore.agents.set("reviewer-1", makeAgent("reviewer-1", { role: "reviewer" }));
    });

    describe("submit_for_review undo", () => {
      it("puts the agent's record back when the board clear fails and the end had dropped no claim (8s6.62)", async () => {
        issueComments = [workProductComment({ prNumber: 9 })];
        // The registry holds no claim for the task (a replay found it already gone), only the pointer.
        const base = graphqlMock.getMockImplementation() as (q: string, v: GraphqlVars) => unknown;
        graphqlMock.mockImplementation(async (query: string, vars: GraphqlVars) => {
          if (query.includes("updateProjectV2ItemFieldValue")) throw new Error("board down");
          return base(query, vars);
        });

        await expect(serviceWith({}).submitForReview("agent-1", "42", "ready")).rejects.toThrow();

        expect(mockAgentStore.agents.get("agent-1")).toMatchObject({
          status: "working",
          currentTaskId: "42",
        });
        expect(mockAgentStore.agents.get("agent-1")?.reviewSubmittedAt).toBeUndefined();
      });
    });

    describe("review hand-over timestamp", () => {
      it("submit_for_review stamps claimed-at with the hand-over time instead of clearing it, so a later comment cannot reset the review wait", async () => {
        issueComments = [workProductComment({ prNumber: 9 })];
        const before = Date.now();
        const submitted = await serviceWith({}).submitForReview("agent-1", "42", "ready");
        expect(submitted.success).toBe(true);

        const writes = graphqlMock.mock.calls
          .map(([query, vars]) => ({ query: String(query), vars: vars as Record<string, string> }))
          .filter((c) => c.query.includes("ProjectV2ItemFieldValue"));
        const stampedIndex = Object.entries(writes.at(-1)?.vars ?? {}).find(
          ([, v]) => v === "f-claimed-at"
        )?.[0];
        expect(stampedIndex, "claimed-at was written").toBeDefined();
        const i = (stampedIndex as string).slice(1);
        const last = writes.at(-1);
        expect(last?.query).toMatch(new RegExp(`w${i}: updateProjectV2ItemFieldValue`));
        expect(Date.parse(last?.vars[`v${i}`] as string)).toBeGreaterThanOrEqual(before);
      });
    });

    describe("Status Entered At", () => {
      /** Every field write of the run as `fieldId -> value`, one map per mutation document. */
      const fieldWrites = (): Array<Record<string, string>> =>
        graphqlMock.mock.calls.flatMap(([query, vars]) => {
          if (!String(query).includes("updateProjectV2ItemFieldValue")) return [];
          const v = vars as Record<string, string>;
          return [
            Object.fromEntries(
              Object.keys(v)
                .filter((k) => /^f\d+$/.test(k))
                .map((k) => [v[k], v[`v${k.slice(1)}`]])
            ),
          ];
        });

      it("a hand-over for review writes the stamp in the same call as the status", async () => {
        issueComments = [workProductComment({ prNumber: 9 })];
        const before = Date.now();

        expect((await serviceWith({}).submitForReview("agent-1", "42", "ready")).success).toBe(
          true
        );

        const write = fieldWrites().find((w) => "f-status" in w);
        expect(write?.["f-status"]).toBe("opt-review");
        expect(Date.parse(write?.["f-status-entered-at"] as string)).toBeGreaterThanOrEqual(before);
      });

      it("a checkout writes the stamp together with in_progress", async () => {
        issuesFixture = [...issuesFixture, makeIssue({ number: 50 })];
        mockAgentStore.agents.set("agent-2", makeAgent("agent-2"));
        const before = Date.now();

        const result = await serviceWith({}).checkoutTask("agent-2", { projectId: "project-1" });

        expect(result.issueNumber).toBe(50);
        const write = fieldWrites().find((w) => w["f-status"] === "opt-in-progress");
        expect(Date.parse(write?.["f-status-entered-at"] as string)).toBeGreaterThanOrEqual(before);
      });

      it("a blocked heartbeat stamps the transition with the beat's own time", async () => {
        const timestamp = new Date().toISOString();

        await serviceWith({}).processHeartbeat({
          agentId: "agent-1",
          status: "blocked",
          taskId: "42",
          timestamp,
        });

        const write = fieldWrites().find((w) => w["f-status"] === "opt-blocked");
        expect(write?.["f-status-entered-at"]).toBe(timestamp);
      });

      it("a project without the field still transitions", async () => {
        removeFields("Status Entered At");
        issueComments = [workProductComment({ prNumber: 9 })];

        expect((await serviceWith({}).submitForReview("agent-1", "42", "ready")).success).toBe(
          true
        );

        expect(fieldWrites().find((w) => "f-status" in w)?.["f-status"]).toBe("opt-review");
      });
    });

    describe("agent instance on heartbeat", () => {
      const beat = () =>
        serviceWith({}).processHeartbeat({
          agentId: "agent-1",
          status: "working",
          taskId: "42",
          timestamp: new Date().toISOString(),
        });

      it("a record registered by another process is this process's once it beats for it", async () => {
        mockAgentStore.agents.set(
          "agent-1",
          makeAgent("agent-1", {
            currentTaskId: "42",
            status: "working",
            instanceId: "old-process",
          })
        );

        await beat();

        expect(mockAgentStore.agents.get("agent-1")?.instanceId).toBe(PROCESS_INSTANCE_ID);
      });

      it("a record without an instance costs no registry write", async () => {
        const writesBefore = mockAgentStore.writes.length;

        await beat();

        expect(mockAgentStore.writes.length).toBe(writesBefore);
      });
    });

    describe("withdraw_submission", () => {
      const submit = async (): Promise<void> => {
        issueComments = [workProductComment({ prNumber: 9 })];
        expect((await serviceWith({}).submitForReview("agent-1", "42", "ready")).success).toBe(
          true
        );
      };

      it("returns the task to its submitter in progress, claim restored on the registry and the board", async () => {
        await submit();
        expect(mockAgentStore.agents.get("agent-1")?.reviewSubmittedAt).toBeDefined();
        expect(persistedClaims.has("item-42")).toBe(false);

        const result = await serviceWith({}).withdrawSubmission("42", "agent-1");

        expect(result.success).toBe(true);
        expect(mockAgentStore.agents.get("agent-1")).toMatchObject({
          status: "working",
          currentTaskId: "42",
        });
        expect(mockAgentStore.agents.get("agent-1")?.reviewSubmittedAt).toBeUndefined();
        expect(mockAgentStore.claims.get(42)).toMatchObject({ agentId: "agent-1", kind: "work" });
        expect(persistedClaims.get("item-42")).toBe("agent-1");
        const write = graphqlMock.mock.calls
          .map(([, vars]) => vars as Record<string, string>)
          .filter((v) => Object.values(v).includes("opt-in-progress"))
          .at(-1);
        expect(write && Object.values(write)).toContain("f-status-entered-at");
      });

      it("is refused for any agent but the one that submitted, and leaves the submission as it was", async () => {
        await submit();

        const result = await serviceWith({}).withdrawSubmission("42", "reviewer-1");

        expect(result).toMatchObject({ success: false, code: "NOT_TASK_OWNER" });
        expect(mockAgentStore.agents.get("agent-1")?.status).toBe("needs_review");
      });

      it("has nothing to withdraw when the task was never submitted", async () => {
        const result = await serviceWith({}).withdrawSubmission("42", "agent-1");

        expect(result).toMatchObject({ success: false, code: "NOT_IN_REVIEW" });
      });

      it("is refused once a reviewer holds the task", async () => {
        await submit();
        const checkedOut = await serviceWith({}).checkoutTask("reviewer-1", {
          projectId: "project-1",
          reviewQueue: true,
        });
        expect(checkedOut.success).toBe(true);

        const result = await serviceWith({}).withdrawSubmission("42", "agent-1");

        expect(result).toMatchObject({ success: false, code: "CLAIM_HELD" });
        expect(mockAgentStore.agents.get("agent-1")?.status).toBe("needs_review");
        expect(persistedClaims.get("item-42")).toBe("reviewer-1");
      });
    });

    describe("a submission that can never be reviewed", () => {
      const submitted = (over: Partial<Agent> = {}): void => {
        mockAgentStore.agents.set(
          "agent-1",
          makeAgent("agent-1", {
            currentTaskId: "42",
            status: "needs_review",
            reviewSubmittedAt: minutesAgo(600),
            lastHeartbeat: minutesAgo(600),
            ...over,
          })
        );
      };
      const ended = (): void => {
        expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBeUndefined();
        expect(mockAgentStore.agents.get("agent-1")?.status).toBe("idle");
        expect(mockAgentStore.claims.get(42)).toBeUndefined();
      };

      it("withdraw ends the submission when its issue is closed, with a warning, and touches no board item", async () => {
        submitted();
        issuesFixture = [makeIssue({ number: 42, status: "review" })];
        octokit.rest.issues.get.mockResolvedValue({ data: { state: "closed" } });
        graphqlMock.mockClear();

        const result = await serviceWith({}).withdrawSubmission("42", "agent-1");

        expect(result).toMatchObject({ success: true });
        expect((result as { warnings?: string[] }).warnings?.[0]).toContain("closed");
        ended();
        expect(persistedClaims.size).toBe(0);
        expect(
          graphqlMock.mock.calls.some(([query]) =>
            /(update|clear)ProjectV2Item/.test(String(query))
          )
        ).toBe(false);
      });

      it("withdraw ends the submission when the issue is on no project board", async () => {
        submitted();
        issuesFixture = [];

        const result = await serviceWith({}).withdrawSubmission("42", "agent-1");

        expect(result).toMatchObject({ success: true });
        expect((result as { warnings?: string[] }).warnings?.[0]).toContain("no project board");
        ended();
      });

      it("withdraw still refuses to end a submission another agent has already settled", async () => {
        submitted();
        issuesFixture = [];
        const read = mockAgentStore.agents.get("agent-1") as Agent;
        mockAgentStore.agents.set("agent-1", { ...read, status: "idle", currentTaskId: undefined });
        vi.spyOn(mockAgentStore, "getAgent").mockResolvedValueOnce(read);

        const result = await serviceWith({}).withdrawSubmission("42", "agent-1");

        expect(result).toMatchObject({ success: false, code: "NOT_IN_REVIEW" });
      });

      it("reclaim_stale frees a submitter whose issue is off every board and counts it apart", async () => {
        submitted();
        issuesFixture = [];

        const result = await serviceWith({}).reclaimStaleTasks();

        expect(result).toMatchObject({ reclaimed: 0, deadSubmissionsFreed: 1 });
        ended();
      });

      it("reclaim_stale frees a submitter whose issue is closed and left the review column", async () => {
        submitted();
        issuesFixture = [makeIssue({ number: 42, status: "done" })];
        octokit.rest.issues.get.mockResolvedValue({ data: { state: "closed" } });

        const result = await serviceWith({}).reclaimStaleTasks();

        expect(result.deadSubmissionsFreed).toBe(1);
        ended();
      });

      it("a dry run counts the dead submission and writes nothing", async () => {
        submitted();
        issuesFixture = [];

        const result = await serviceWith({}).reclaimStaleTasks(undefined, { dryRun: true });

        expect(result.deadSubmissionsFreed).toBe(1);
        expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBe("42");
      });

      it("a task still in review on a live board item is never freed, however silent its submitter", async () => {
        submitted();
        issuesFixture = [makeIssue({ number: 42, status: "review" })];

        const result = await serviceWith({}).reclaimStaleTasks();

        expect(result).toMatchObject({ reclaimed: 0, deadSubmissionsFreed: 0 });
        expect(mockAgentStore.agents.get("agent-1")).toMatchObject({
          currentTaskId: "42",
          status: "needs_review",
        });
      });

      it("a closed issue whose board item is still in review is kept: approve_task settles it", async () => {
        submitted();
        issuesFixture = [makeIssue({ number: 42, status: "review" })];
        octokit.rest.issues.get.mockResolvedValue({ data: { state: "closed" } });

        const result = await serviceWith({}).reclaimStaleTasks();

        expect(result.deadSubmissionsFreed).toBe(0);
        expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBe("42");
      });

      it("a reviewer's claim on the dead issue stays with the reviewer", async () => {
        submitted();
        issuesFixture = [];
        mockAgentStore.agents.set(
          "reviewer-1",
          makeAgent("reviewer-1", { role: "reviewer", currentTaskId: "42", status: "working" })
        );
        mockAgentStore.claims.set(42, {
          issueNumber: 42,
          agentId: "reviewer-1",
          claimedAt: minutesAgo(5),
          kind: "review",
        });

        await serviceWith({}).reclaimStaleTasks();

        expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBeUndefined();
        expect(mockAgentStore.claims.get(42)?.agentId).toBe("reviewer-1");
      });
    });

    describe("reviewer role gate", () => {
      beforeEach(() => {
        mockAgentStore.agents.set(
          "agent-1",
          makeAgent("agent-1", { currentTaskId: "42", status: "needs_review" })
        );
        mockAgentStore.agents.set("peer-1", makeAgent("peer-1"));
        issuesFixture = [makeIssue({ number: 42, status: "review" })];
      });

      it("with reviewerRoleRequired on, approve and reject by a non-reviewer are refused and change nothing", async () => {
        const gated = serviceWith({ workLoop: { reviewerRoleRequired: true } });

        const approved = await gated.approveTask("peer-1", "42", "LGTM");
        const rejected = await gated.rejectTask("peer-1", "42", "no");

        expect(approved).toMatchObject({ success: false, code: "NOT_A_REVIEWER" });
        expect(rejected).toMatchObject({ success: false, code: "NOT_A_REVIEWER" });
        expect(octokit.rest.issues.update).not.toHaveBeenCalled();
        expect(mockAgentStore.agents.get("agent-1")?.status).toBe("needs_review");
      });

      it("with reviewerRoleRequired on, an agent with the reviewer role still approves", async () => {
        const result = await serviceWith({
          workLoop: { reviewerRoleRequired: true, requireLinkedPr: false },
        }).approveTask("reviewer-1", "42", "LGTM");

        expect(result.success).toBe(true);
      });

      it("by default any agent other than the submitter reviews", async () => {
        const result = await serviceWith({ workLoop: { requireLinkedPr: false } }).approveTask(
          "peer-1",
          "42",
          "LGTM"
        );

        expect(result).toMatchObject({ success: true });
      });
    });

    describe("complete_task needs an approved review", () => {
      it("refuses REVIEW_REQUIRED by default, closes nothing, and the agent keeps the task", async () => {
        const result = await serviceWith({}).completeTask("agent-1", "42", "done");

        expect(result).toMatchObject({ success: false, code: "REVIEW_REQUIRED" });
        expect(result.message).toContain("submit_for_review");
        expect(octokit.rest.issues.update).not.toHaveBeenCalled();
        expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBe("42");
      });

      it("keeps the old behaviour when the policy turns the review off", async () => {
        const result = await serviceWith({ workLoop: { requireReview: false } }).completeTask(
          "agent-1",
          "42",
          "done",
          { autoCheckoutNext: false }
        );

        expect(result.success).toBe(true);
        expect(octokit.rest.issues.update).toHaveBeenCalledWith(
          expect.objectContaining({ state: "closed" })
        );
      });

      it("completes a task whose PR was merged on GitHub (the Copilot bridge) without a review", async () => {
        const result = await serviceWith({}).completeTask("agent-1", "42", "merged", {
          autoCheckoutNext: false,
          reviewedByMerge: true,
        });

        expect(result.success).toBe(true);
      });

      it("the whole loop: submit with a linked PR, a different agent approves, the issue closes and the author is freed", async () => {
        issueComments = [workProductComment({ prNumber: 9 })];
        const loop = serviceWith({});

        const submitted = await loop.submitForReview("agent-1", "42", "ready");
        expect(submitted.success).toBe(true);

        issuesFixture = [makeIssue({ number: 42, status: "review" })];
        const merge = vi.fn();
        Object.assign(octokit.rest.pulls, { merge });
        const approved = await loop.approveTask("reviewer-1", "42", "LGTM");

        expect(approved).toMatchObject({ success: true, releasedAgentIds: ["agent-1"] });
        expect(octokit.rest.issues.update).toHaveBeenCalledWith(
          expect.objectContaining({ state: "closed" })
        );
        // Approving closes the issue; merging the PR stays with its own process.
        expect(merge).not.toHaveBeenCalled();
        expect(mockAgentStore.agents.get("agent-1")).toMatchObject({ status: "idle" });
        expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBeUndefined();
      });

      it("rework needs a new review: after a rejection the author cannot complete the task either", async () => {
        issueComments = [workProductComment({ prNumber: 9 })];
        const loop = serviceWith({});
        await loop.submitForReview("agent-1", "42", "ready");
        issuesFixture = [makeIssue({ number: 42, status: "review" })];
        await loop.rejectTask("reviewer-1", "42", "Add tests");

        issuesFixture = [makeIssue({ number: 42, status: "unclaimed" })];
        const reclaimed = await loop.checkoutTask("agent-1", {
          projectId: "project-1",
          issueNumber: 42,
        });
        expect(reclaimed.success).toBe(true);

        const result = await loop.completeTask("agent-1", "42", "fixed it");

        expect(result).toMatchObject({ success: false, code: "REVIEW_REQUIRED" });
      });
    });

    describe("submit_for_review needs a PR that closes the issue", () => {
      it("refuses PR_REQUIRED when no work product names a PR, and the task stays claimed", async () => {
        const result = await serviceWith({}).submitForReview("agent-1", "42", "ready");

        expect(result).toMatchObject({ success: false, code: "PR_REQUIRED" });
        expect(result.message).toContain("submit_work_product");
        expect(mockAgentStore.agents.get("agent-1")?.status).toBe("working");
        expect(octokit.rest.issues.createComment).not.toHaveBeenCalled();
      });

      it("refuses PR_NOT_LINKED when the PR does not reference the issue", async () => {
        issueComments = [workProductComment({ prNumber: 9 })];
        pullRequest = { body: "Unrelated change", linked: [7] };

        const result = await serviceWith({}).submitForReview("agent-1", "42", "ready");

        expect(result).toMatchObject({ success: false, code: "PR_NOT_LINKED" });
        expect(mockAgentStore.agents.get("agent-1")?.status).toBe("working");
      });

      it("judges the newest work product: an older PR does not cover a newer one without a PR", async () => {
        issueComments = [
          workProductComment({ id: "wp-1", prNumber: 9, submittedAt: "2026-02-01T00:00:00Z" }),
          workProductComment({ id: "wp-2", submittedAt: "2026-02-02T00:00:00Z" }),
        ];

        const result = await serviceWith({}).submitForReview("agent-1", "42", "ready");

        expect(result).toMatchObject({ success: false, code: "PR_REQUIRED" });
      });

      it("ignores a work product another agent recorded", async () => {
        issueComments = [workProductComment({ agentId: "someone-else", prNumber: 9 })];

        const result = await serviceWith({}).submitForReview("agent-1", "42", "ready");

        expect(result).toMatchObject({ success: false, code: "PR_REQUIRED" });
      });

      it("submits when the PR closes the issue", async () => {
        issueComments = [workProductComment({ prNumber: 9 })];

        const result = await serviceWith({}).submitForReview("agent-1", "42", "ready");

        expect(result.success).toBe(true);
        expect(mockAgentStore.agents.get("agent-1")?.status).toBe("needs_review");
      });

      it("keeps the old behaviour (no PR needed) when the policy turns the PR requirement off", async () => {
        const result = await serviceWith({ workLoop: { requireLinkedPr: false } }).submitForReview(
          "agent-1",
          "42",
          "ready"
        );

        expect(result.success).toBe(true);
      });

      it("refuses an agent that does not hold the task", async () => {
        const result = await serviceWith({}).submitForReview("reviewer-1", "42", "ready");

        expect(result).toMatchObject({ success: false, code: "NOT_TASK_OWNER" });
      });
    });

    describe("a rejection is deterministic", () => {
      const inReview = (): void => {
        mockAgentStore.agents.set(
          "agent-1",
          makeAgent("agent-1", { currentTaskId: "42", status: "needs_review" })
        );
        issuesFixture = [makeIssue({ number: 42, status: "review" })];
      };

      it.each(["", "   "])("refuses feedback %j and changes nothing", async (feedback) => {
        inReview();

        const result = await serviceWith({}).rejectTask("reviewer-1", "42", feedback);

        expect(result).toMatchObject({ success: false, code: "FEEDBACK_REQUIRED" });
        expect(octokit.rest.issues.createComment).not.toHaveBeenCalled();
        expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBe("42");
      });

      it("holds the rejected task for its author: a competing worker is offered something else, or nothing", async () => {
        inReview();
        const loop = serviceWith({});
        const rejected = await loop.rejectTask("reviewer-1", "42", "Add tests");
        expect(rejected.reservedUntil).toBeDefined();

        mockAgentStore.agents.set("rival", makeAgent("rival"));
        issuesFixture = [
          makeIssue({ number: 42, status: "unclaimed" }),
          makeIssue({ number: 43, status: "unclaimed", createdAt: "2026-03-01T00:00:00Z" }),
        ];
        const rival = await loop.checkoutTask("rival", { projectId: "project-1" });
        expect(rival).toMatchObject({ success: true, issueNumber: 43 });

        mockAgentStore.agents.set("rival-2", makeAgent("rival-2"));
        issuesFixture = [makeIssue({ number: 42, status: "unclaimed" })];
        const nothingLeft = await loop.checkoutTask("rival-2", { projectId: "project-1" });
        expect(nothingLeft).toMatchObject({ success: false, code: "NO_TASK_AVAILABLE" });
      });

      it("the author claims exactly that task back, and the feedback comes with it", async () => {
        inReview();
        const loop = serviceWith({});
        await loop.rejectTask("reviewer-1", "42", "Add tests");
        issueComments = [
          {
            body: "## Agent Work Rejected\n**Feedback:** Add tests",
            created_at: "2026-02-03T00:00:00Z",
          },
        ];
        issuesFixture = [
          makeIssue({ number: 7, status: "unclaimed", createdAt: "2025-01-01T00:00:00Z" }),
          makeIssue({ number: 42, status: "unclaimed" }),
        ];

        const result = await loop.checkoutTask("agent-1", {
          projectId: "project-1",
          issueNumber: 42,
        });

        expect(result).toMatchObject({ success: true, issueNumber: 42 });
        expect(result.reworkFeedback?.body).toContain("Add tests");
        expect(mockAgentStore.agents.get("agent-1")?.reworkReservation).toBeUndefined();
      });

      it("offers the task to everyone again once the hold has run out", async () => {
        inReview();
        const loop = serviceWith({});
        await loop.rejectTask("reviewer-1", "42", "Add tests");
        const author = mockAgentStore.agents.get("agent-1") as Agent;
        mockAgentStore.agents.set("agent-1", {
          ...author,
          reworkReservation: { taskId: "42", until: minutesAgo(1) },
        });
        mockAgentStore.agents.set("rival", makeAgent("rival"));
        issuesFixture = [makeIssue({ number: 42, status: "unclaimed" })];

        const rival = await loop.checkoutTask("rival", { projectId: "project-1" });

        expect(rival).toMatchObject({ success: true, issueNumber: 42 });
      });

      it("releases the hold to the pool once its silent author is past the stale limit", async () => {
        inReview();
        const loop = serviceWith({});
        await loop.rejectTask("reviewer-1", "42", "Add tests");
        const author = mockAgentStore.agents.get("agent-1") as Agent;
        mockAgentStore.agents.set("agent-1", { ...author, lastHeartbeat: minutesAgo(45) });
        mockAgentStore.agents.set("rival", makeAgent("rival"));
        issuesFixture = [makeIssue({ number: 42, status: "unclaimed" })];

        const rival = await loop.checkoutTask("rival", { projectId: "project-1" });

        expect(rival).toMatchObject({ success: true, issueNumber: 42 });
      });

      it("keeps the hold for an author that is still beating", async () => {
        inReview();
        const loop = serviceWith({});
        await loop.rejectTask("reviewer-1", "42", "Add tests");
        const author = mockAgentStore.agents.get("agent-1") as Agent;
        mockAgentStore.agents.set("agent-1", { ...author, lastHeartbeat: minutesAgo(5) });
        mockAgentStore.agents.set("rival", makeAgent("rival"));
        issuesFixture = [makeIssue({ number: 42, status: "unclaimed" })];

        const rival = await loop.checkoutTask("rival", { projectId: "project-1" });

        expect(rival).toMatchObject({ success: false, code: "NO_TASK_AVAILABLE" });
      });

      it("never reclaims a task still awaiting its verdict, however silent the submitter", async () => {
        mockAgentStore.agents.set(
          "agent-1",
          makeAgent("agent-1", {
            currentTaskId: "42",
            status: "needs_review",
            lastHeartbeat: minutesAgo(600),
          })
        );
        issuesFixture = [makeIssue({ number: 42, status: "review" })];

        const result = await serviceWith({}).reclaimStaleTasks();

        expect(result.reclaimed).toBe(0);
        expect(mockAgentStore.agents.get("agent-1")).toMatchObject({
          currentTaskId: "42",
          status: "needs_review",
        });
      });

      it("a submitter's beat while it waits is its liveness; status and task are untouched", async () => {
        const submittedAt = minutesAgo(50);
        mockAgentStore.agents.set(
          "agent-1",
          makeAgent("agent-1", {
            currentTaskId: "42",
            status: "needs_review",
            reviewSubmittedAt: submittedAt,
            lastHeartbeat: minutesAgo(45),
          })
        );
        issuesFixture = [makeIssue({ number: 42, status: "review" })];
        graphqlMock.mockClear();
        const at = new Date().toISOString();

        const result = await serviceWith({}).processHeartbeat({
          agentId: "agent-1",
          status: "working",
          timestamp: at,
        });

        expect(result.success).toBe(true);
        expect(mockAgentStore.agents.get("agent-1")).toMatchObject({
          status: "needs_review",
          currentTaskId: "42",
          lastHeartbeat: at,
          reviewSubmittedAt: submittedAt,
        });
        expect(graphqlMock).not.toHaveBeenCalled();
      });

      it("a beat that lands after the verdict does not resurrect the submission", async () => {
        mockAgentStore.agents.set(
          "agent-1",
          makeAgent("agent-1", {
            currentTaskId: "42",
            status: "needs_review",
            lastHeartbeat: minutesAgo(45),
          })
        );
        issuesFixture = [makeIssue({ number: 42, status: "review" })];
        const read = mockAgentStore.agents.get("agent-1") as Agent;
        // The verdict lands between the beat's registry read and its write.
        mockAgentStore.agents.set("agent-1", { ...read, status: "idle", currentTaskId: undefined });
        vi.spyOn(mockAgentStore, "listAgents").mockResolvedValueOnce([read]);

        await serviceWith({}).processHeartbeat({
          agentId: "agent-1",
          status: "working",
          timestamp: new Date().toISOString(),
        });

        expect(mockAgentStore.agents.get("agent-1")).toMatchObject({ status: "idle" });
        expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBeUndefined();
      });

      it("does not hold the task for the reviewer that held it through the review queue", async () => {
        inReview();
        mockAgentStore.agents.set(
          "reviewer-1",
          makeAgent("reviewer-1", { role: "reviewer", currentTaskId: "42", status: "working" })
        );

        await serviceWith({}).rejectTask("reviewer-1", "42", "Add tests");

        expect(mockAgentStore.agents.get("reviewer-1")?.reworkReservation).toBeUndefined();
      });
    });

    describe("an exhausted budget survives the verdict and the reclaim", () => {
      /** A submitter that ran out of budget while its work waited for review (counters, not status). */
      const exhaustedSubmitter = (): void => {
        mockAgentStore.agents.set(
          "agent-1",
          makeAgent("agent-1", {
            currentTaskId: "42",
            status: "needs_review",
            budget: {
              totalTokens: 100,
              meteredTokens: 100,
              reportedTokens: 0,
              usedTokens: 100,
              warningFraction: 0.8,
              hardStop: true,
            },
          })
        );
        issuesFixture = [makeIssue({ number: 42, status: "review" })];
      };
      const noPrGate = (): TaskCheckoutService =>
        serviceWith({ workLoop: { requireLinkedPr: false } });

      it("approve", async () => {
        exhaustedSubmitter();

        await noPrGate().approveTask("reviewer-1", "42", "LGTM");

        expect(mockAgentStore.agents.get("agent-1")?.status).toBe("budget_exhausted");
      });

      it("reject", async () => {
        exhaustedSubmitter();

        await noPrGate().rejectTask("reviewer-1", "42", "Add tests");

        expect(mockAgentStore.agents.get("agent-1")?.status).toBe("budget_exhausted");
      });

      it("reclaim", async () => {
        mockAgentStore.agents.set(
          "agent-1",
          makeAgent("agent-1", {
            currentTaskId: "42",
            status: "budget_exhausted",
            lastHeartbeat: minutesAgo(90),
          })
        );

        const result = await serviceWith({}).reclaimStaleTasks();

        expect(result.reclaimed).toBe(1);
        expect(mockAgentStore.agents.get("agent-1")).toMatchObject({ status: "budget_exhausted" });
        expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBeUndefined();
      });
    });

    describe("reclaim honours the per-role stale policy", () => {
      const silentFor60 = (): void => {
        mockAgentStore.agents.set(
          "orch",
          makeAgent("orch", {
            role: "pm",
            currentTaskId: "42",
            status: "working",
            lastHeartbeat: minutesAgo(60),
          })
        );
        mockAgentStore.agents.set(
          "eng",
          makeAgent("eng", {
            role: "engineer",
            currentTaskId: "43",
            status: "working",
            lastHeartbeat: minutesAgo(60),
          })
        );
        mockAgentStore.agents.delete("agent-1");
        issuesFixture = [
          makeIssue({ number: 42, claimedBy: "orch", status: "in_progress" }),
          makeIssue({ number: 43, claimedBy: "eng", status: "in_progress" }),
        ];
      };
      const policy = { stale: { defaultMinutes: 30, perRole: { pm: 120 } } };

      it("without a flat limit reclaims only the agents past their own role's limit", async () => {
        silentFor60();

        const result = await serviceWith(policy).reclaimStaleTasks();

        expect(result.details.map((d) => [d.agentId, d.staleAfterMinutes])).toEqual([["eng", 30]]);
        expect(mockAgentStore.agents.get("orch")?.currentTaskId).toBe("42");
      });

      it("an explicit staleAfterMinutes overrides the policy for everyone", async () => {
        silentFor60();

        const result = await serviceWith(policy).reclaimStaleTasks(45);

        expect(result.details.map((d) => d.agentId).sort()).toEqual(["eng", "orch"]);
      });

      it("agentIds reclaims only those agents, however stale the others are", async () => {
        silentFor60();

        const result = await serviceWith(policy).reclaimStaleTasks(45, {
          scope: { agentIds: ["orch"] },
        });

        expect(result.details.map((d) => d.agentId)).toEqual(["orch"]);
        expect(mockAgentStore.agents.get("eng")?.currentTaskId).toBe("43");
      });

      it("namePattern reclaims only agents whose name contains it; both members narrow together", async () => {
        silentFor60();
        mockAgentStore.agents.set("eng", {
          ...(mockAgentStore.agents.get("eng") as Agent),
          name: "seed-engineer",
        });
        mockAgentStore.agents.set("orch", {
          ...(mockAgentStore.agents.get("orch") as Agent),
          name: "prod-orchestrator",
        });

        const bySeed = await serviceWith(policy).reclaimStaleTasks(45, {
          dryRun: true,
          scope: { namePattern: "SEED-" },
        });
        const both = await serviceWith(policy).reclaimStaleTasks(45, {
          dryRun: true,
          scope: { namePattern: "seed-", agentIds: ["orch"] },
        });

        expect(bySeed.details.map((d) => d.agentId)).toEqual(["eng"]);
        expect(both.details).toEqual([]);
      });
    });

    describe("heartbeat", () => {
      const statusWrites = (): string[] =>
        graphqlMock.mock.calls.flatMap(([query, vars]) => {
          if (!String(query).includes("u0: updateProjectV2Item")) return [];
          const v = vars as Record<string, string>;
          return Object.keys(v)
            .filter((k) => /^f\d+$/.test(k) && v[k] === "f-status")
            .map((k) => v[`v${k.slice(1)}`]);
        });
      const beat = (status: "working" | "blocked") =>
        serviceWith({}).processHeartbeat({
          agentId: "agent-1",
          status,
          taskId: "42",
          timestamp: new Date().toISOString(),
        });

      it("refuses needs_review: handing work over is submit_for_review", async () => {
        const result = await serviceWith({}).processHeartbeat({
          agentId: "agent-1",
          status: "needs_review",
          timestamp: new Date().toISOString(),
        });

        expect(result).toMatchObject({ success: false, code: "INVALID_HEARTBEAT_STATUS" });
        expect(mockAgentStore.agents.get("agent-1")?.status).toBe("working");
      });

      it("a blocked beat shows blocked on the board and a working beat restores in_progress", async () => {
        expect((await beat("blocked")).success).toBe(true);
        expect(statusWrites()).toEqual(["opt-blocked"]);
        expect(mockAgentStore.agents.get("agent-1")?.status).toBe("blocked");

        expect((await beat("blocked")).success).toBe(true);
        expect(statusWrites()).toEqual(["opt-blocked"]); // already told: not rewritten

        expect((await beat("working")).success).toBe(true);
        expect(statusWrites()).toEqual(["opt-blocked", "opt-in-progress"]);
        expect(mockAgentStore.agents.get("agent-1")?.status).toBe("working");
      });

      it("a working beat of a working agent leaves the board status alone", async () => {
        expect((await beat("working")).success).toBe(true);

        expect(statusWrites()).toEqual([]);
      });
    });
  });

  describe("releaseTask", () => {
    it("returns project release failures without clearing the agent registry claim", async () => {
      seedAgent(makeAgent("agent-1", { currentTaskId: "42" }));
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];
      graphqlMock.mockImplementation(async (query: string, vars: GraphqlVars) => {
        if (query.includes("clearProjectV2ItemFieldValue"))
          throw new Error("project update failed");
        if (vars.projectId && vars.itemId === undefined && vars.number === undefined) {
          return LIST_FIELDS_RESPONSE;
        }
        if (vars.number != null) {
          return {
            repository: {
              issue: { projectItems: { nodes: [{ id: "item-42", project: { id: "project-1" } }] } },
            },
          };
        }
        return { node: { fields: { nodes: [] } } };
      });

      const result = await service.releaseTask("agent-1", "42");

      expect(result.success).toBe(false);
      expect(result.message).toContain("project update failed");
      expect(mockAgentStore.writes).toHaveLength(0);
    });
  });

  describe("review workflow", () => {
    it("submits a task for review and updates agent status", async () => {
      seedAgent(makeAgent("agent-1", { currentTaskId: "42" }));
      issuesFixture = [makeIssue({ number: 42, status: "in_progress" })];

      const result = await service.submitForReview("agent-1", "42", "Done");

      expect(result.success).toBe(true);
      expect(octokit.rest.issues.createComment).toHaveBeenCalled();
      expect(mockAgentStore.writes).toContainEqual(
        expect.objectContaining({ status: "needs_review" })
      );
    });

    it("a submission leaves a comment that names the agent in the form the scorecards read to credit it", async () => {
      seedAgent(makeAgent("agent-1", { currentTaskId: "42" }));
      issuesFixture = [makeIssue({ number: 42, status: "in_progress" })];

      await service.submitForReview("agent-1", "42", "Done");

      const comments = octokit.rest.issues.createComment.mock.calls.map(([params]) => params.body);
      expect(deliveringAgent(comments)).toBe("agent-1");
    });

    it("approves a task and closes the issue", async () => {
      seedAgent(makeAgent("agent-1", { currentTaskId: "42", status: "needs_review" }));
      seedAgent(makeAgent("reviewer-1"));
      issuesFixture = [makeIssue({ number: 42, status: "review" })];

      const result = await service.approveTask("reviewer-1", "42", "LGTM");

      expect(result.success).toBe(true);
      expect(octokit.rest.issues.update).toHaveBeenCalledWith(
        expect.objectContaining({ state: "closed" })
      );
      expect(mockAgentStore.writes).toContainEqual(
        expect.objectContaining({ id: "agent-1", status: "idle", currentTaskId: undefined })
      );
    });

    it("rejects a task and returns it to the pool", async () => {
      seedAgent(makeAgent("agent-1", { currentTaskId: "42", status: "needs_review" }));
      seedAgent(makeAgent("reviewer-1"));
      issuesFixture = [makeIssue({ number: 42, status: "review" })];

      const result = await service.rejectTask("reviewer-1", "42", "Add tests");

      expect(result.success).toBe(true);
      expect(result.message).toContain("returned to pool");
      expect(octokit.rest.issues.createComment).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.stringContaining("Add tests") })
      );
    });

    it("approve releases the original submitting agent (not just the reviewer)", async () => {
      mockAgentStore.agents.set(
        "agent-1",
        makeAgent("agent-1", { currentTaskId: "42", status: "needs_review" })
      );
      seedAgent(makeAgent("reviewer-1", { currentTaskId: "77" }));
      mockAgentStore.listAgents.mockResolvedValue([
        makeAgent("agent-1", { currentTaskId: "42", status: "needs_review" }),
        makeAgent("reviewer-1", { currentTaskId: "77" }),
      ]);
      issuesFixture = [makeIssue({ number: 42, status: "review" })];

      const result = await service.approveTask("reviewer-1", "42", "LGTM");

      expect(result.success).toBe(true);
      expect(mockAgentStore.writes).toContainEqual(
        expect.objectContaining({ id: "agent-1", status: "idle", currentTaskId: undefined })
      );
    });

    it("reject releases the original submitting agent", async () => {
      mockAgentStore.agents.set(
        "agent-1",
        makeAgent("agent-1", { currentTaskId: "42", status: "needs_review" })
      );
      seedAgent(makeAgent("reviewer-1", { currentTaskId: "77" }));
      mockAgentStore.listAgents.mockResolvedValue([
        makeAgent("agent-1", { currentTaskId: "42", status: "needs_review" }),
        makeAgent("reviewer-1", { currentTaskId: "77" }),
      ]);
      issuesFixture = [makeIssue({ number: 42, status: "review" })];

      const result = await service.rejectTask("reviewer-1", "42", "Fix tests");

      expect(result.success).toBe(true);
      expect(mockAgentStore.writes).toContainEqual(
        expect.objectContaining({ id: "agent-1", status: "idle", currentTaskId: undefined })
      );
    });

    it("review queue checkout returns a task in review state", async () => {
      issuesFixture = [makeIssue({ number: 1 }), makeIssue({ number: 2, status: "review" })];
      seedAgent(makeAgent("agent-r", { role: "reviewer" }));
      seedAgent(makeAgent("agent-s", { currentTaskId: "2", status: "needs_review" }));

      const result = await service.checkoutTask("agent-r", {
        projectId: "project-1",
        reviewQueue: true,
      });

      expect(result.success).toBe(true);
      expect(result.issueNumber).toBe(2);
    });

    it("review queue skips a board-review item nobody submitted", async () => {
      issuesFixture = [
        makeIssue({ number: 3, status: "review", createdAt: "2026-01-01T00:00:00Z" }),
        makeIssue({ number: 4, status: "review", createdAt: "2026-02-01T00:00:00Z" }),
      ];
      seedAgent(makeAgent("agent-r", { role: "reviewer" }));
      seedAgent(makeAgent("agent-s", { currentTaskId: "4", status: "needs_review" }));

      const picked = await service.checkoutTask("agent-r", {
        projectId: "project-1",
        reviewQueue: true,
      });
      expect(picked).toMatchObject({ success: true, issueNumber: 4 });

      mockAgentStore.agents.delete("agent-s");
      mockAgentStore.agents.set("agent-r", makeAgent("agent-r", { role: "reviewer" }));
      persistedClaims.clear();
      issuesFixture = [makeIssue({ number: 3, status: "review" })];
      const none = await service.checkoutTask("agent-r", {
        projectId: "project-1",
        reviewQueue: true,
      });
      expect(none).toMatchObject({ success: false, code: "NO_TASK_AVAILABLE" });
      const direct = await service.checkoutTask("agent-r", {
        projectId: "project-1",
        reviewQueue: true,
        issueNumber: 3,
      });
      expect(direct).toMatchObject({ success: false, code: "NOT_IN_REVIEW" });
    });

    it("reviewer checkout succeeds after submit_for_review clears submitter project claim", async () => {
      mockAgentStore.agents.set(
        "agent-1",
        makeAgent("agent-1", { currentTaskId: "42", status: "working" })
      );
      mockAgentStore.agents.set("reviewer-1", makeAgent("reviewer-1", { role: "reviewer" }));
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];

      const submitted = await service.submitForReview("agent-1", "42", "Ready");
      const checkedOut = await service.checkoutTask("reviewer-1", {
        projectId: "project-1",
        reviewQueue: true,
      });

      expect(submitted.success).toBe(true);
      expect(checkedOut.success).toBe(true);
      expect(checkedOut.issueNumber).toBe(42);
      expect(persistedClaims.get("item-42")).toBe("reviewer-1");

      const approved = await service.approveTask("reviewer-1", "42", "LGTM");
      expect(approved.success).toBe(true);
      expect(mockAgentStore.writes).toContainEqual(
        expect.objectContaining({ id: "agent-1", status: "idle", currentTaskId: undefined })
      );
      expect(mockAgentStore.writes).toContainEqual(
        expect.objectContaining({ id: "reviewer-1", status: "idle", currentTaskId: undefined })
      );
    });
  });

  describe("reclaimStaleTasks", () => {
    it("does nothing and never bootstraps the registry when none exists", async () => {
      mockAgentStore.registryExists.mockResolvedValue(false);

      const result = await service.reclaimStaleTasks(30);

      expect(result.reclaimed).toBe(0);
      expect(mockAgentStore.listAgents).not.toHaveBeenCalled();
    });

    const minutesAgo = (minutes: number): string =>
      new Date(Date.now() - minutes * 60_000).toISOString();
    const batchReads = (): unknown[][] =>
      graphqlMock.mock.calls.filter(([query]) => String(query).includes("i0: issue("));
    const clearMutations = (): unknown[][] =>
      graphqlMock.mock.calls.filter(([query]) => String(query).includes("clearProjectV2Item"));
    const holding = (id: string, task: string, heartbeat: string): Agent =>
      makeAgent(id, { currentTaskId: task, status: "working", lastHeartbeat: heartbeat });

    it("reclaims tasks from stale agents, posts an audit comment, marks offline", async () => {
      mockAgentStore.agents.set("agent-1", holding("agent-1", "42", minutesAgo(60)));
      mockAgentStore.agents.set("agent-2", holding("agent-2", "43", minutesAgo(0)));
      issuesFixture = [
        makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" }),
        makeIssue({ number: 43, claimedBy: "agent-2", status: "in_progress" }),
      ];

      const result = await service.reclaimStaleTasks(30);

      expect(result.reclaimed).toBe(1);
      expect(result.details).toEqual([
        expect.objectContaining({ agentId: "agent-1", taskId: "42" }),
      ]);
      expect(octokit.rest.issues.createComment).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.stringContaining("Agent Task Auto-Reclaimed") })
      );
      expect(mockAgentStore.writes).toContainEqual(
        expect.objectContaining({ id: "agent-1", status: "offline", currentTaskId: undefined })
      );
      expect(mockAgentStore.agents.get("agent-2")?.currentTaskId).toBe("43");
    });

    it("does NOT reclaim an agent whose item heartbeat is recent although its registry beat is old", async () => {
      mockAgentStore.agents.set("agent-1", holding("agent-1", "42", minutesAgo(120)));
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];
      persistedHeartbeats.set("item-42", { at: minutesAgo(2) });

      const result = await service.reclaimStaleTasks(30);

      expect(result.reclaimed).toBe(0);
      expect(mockAgentStore.writes).toHaveLength(0);
      expect(octokit.rest.issues.createComment).not.toHaveBeenCalled();
      expect(clearMutations()).toHaveLength(0);
      expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBe("42");
    });

    it("reclaims when the item heartbeat is stale too", async () => {
      mockAgentStore.agents.set("agent-1", holding("agent-1", "42", minutesAgo(120)));
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];
      persistedHeartbeats.set("item-42", { at: minutesAgo(90) });

      const result = await service.reclaimStaleTasks(30);

      expect(result.reclaimed).toBe(1);
      expect(clearMutations().length).toBeGreaterThan(0);
    });

    it("falls back to the registry beat when the item has no heartbeat value yet", async () => {
      mockAgentStore.agents.set("agent-1", holding("agent-1", "42", minutesAgo(120)));
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];

      const result = await service.reclaimStaleTasks(30);

      expect(result.reclaimed).toBe(1);
    });

    it("ignores a heartbeat on an item that another agent now claims", async () => {
      mockAgentStore.agents.set("agent-1", holding("agent-1", "42", minutesAgo(120)));
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-other", status: "in_progress" })];
      persistedHeartbeats.set("item-42", { at: minutesAgo(1) });

      const result = await service.reclaimStaleTasks(30);

      expect(result.reclaimed).toBe(1);
    });

    it("reads no board state at all while every registry beat is fresh", async () => {
      mockAgentStore.agents.set("agent-1", holding("agent-1", "42", minutesAgo(1)));

      const result = await service.reclaimStaleTasks(30);

      expect(result.reclaimed).toBe(0);
      expect(graphqlMock).not.toHaveBeenCalled();
    });

    it("looks up all stale candidates in ONE batched GraphQL request, then re-checks each one's item before reclaiming it", async () => {
      for (const [id, task] of [
        ["agent-1", "42"],
        ["agent-2", "43"],
        ["agent-3", "44"],
      ]) {
        mockAgentStore.agents.set(id, holding(id, task, minutesAgo(90)));
      }
      issuesFixture = [
        makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" }),
        makeIssue({ number: 43, claimedBy: "agent-2", status: "in_progress" }),
        makeIssue({ number: 44, claimedBy: "agent-3", status: "in_progress" }),
      ];

      const result = await service.reclaimStaleTasks(30);

      expect(result.reclaimed).toBe(3);
      // The lookup is one request for every candidate; each reclaim then re-reads only its own
      // item, so a beat that landed since the lookup keeps the claim.
      expect(batchReads()).toHaveLength(1 + 3);
      for (const number of [42, 43, 44]) {
        expect(String(batchReads()[0][0])).toContain(`issue(number: ${number})`);
      }
      for (const recheck of batchReads().slice(1)) {
        expect(String(recheck[0]).match(/issue\(number: /g)).toHaveLength(1);
      }
    });

    it("reclaims nothing when the board cannot be read: staleness is unproven", async () => {
      mockAgentStore.agents.set("agent-1", holding("agent-1", "42", minutesAgo(120)));
      graphqlMock.mockRejectedValue(new Error("graphql down"));

      await expect(service.reclaimStaleTasks(30)).rejects.toThrow();

      expect(mockAgentStore.writes).toHaveLength(0);
      expect(octokit.rest.issues.createComment).not.toHaveBeenCalled();
      expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBe("42");
    });

    it("does not release an agent that moved on after it was judged stale", async () => {
      const judged = holding("agent-1", "42", minutesAgo(120));
      mockAgentStore.listAgents.mockResolvedValue([judged]);
      mockAgentStore.agents.set("agent-1", holding("agent-1", "42", minutesAgo(1)));
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];

      const result = await service.reclaimStaleTasks(30);

      expect(result.reclaimed).toBe(0);
      expect(octokit.rest.issues.createComment).not.toHaveBeenCalled();
      expect(mockAgentStore.agents.get("agent-1")?.currentTaskId).toBe("42");
    });
  });

  describe("processHeartbeat — hot state on the claimed item", () => {
    const minutesAgo = (minutes: number): string =>
      new Date(Date.now() - minutes * 60_000).toISOString();
    const mutationCalls = (): unknown[][] =>
      graphqlMock.mock.calls.filter(([query]) => String(query).includes("u0: updateProjectV2Item"));
    const targetLookups = (): unknown[][] =>
      graphqlMock.mock.calls.filter(
        ([query, vars]) =>
          String(query).includes("issue(number: $number)") && (vars as GraphqlVars).number === 42
      );

    beforeEach(() => {
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-1", status: "in_progress" })];
      mockAgentStore.agents.set(
        "agent-1",
        makeAgent("agent-1", {
          currentTaskId: "42",
          currentTaskTitle: "Task 42",
          status: "working",
          lastHeartbeat: minutesAgo(1),
        })
      );
    });

    it("writes heartbeat, progress and branch onto the item and nothing to the registry", async () => {
      const result = await service.processHeartbeat({
        agentId: "agent-1",
        status: "working",
        progress: 50,
        progressSummary: "Halfway",
        currentBranch: "feat/x",
        timestamp: "2026-10-28T10:00:00.000Z",
      });

      expect(result.success).toBe(true);
      expect(persistedHeartbeats.get("item-42")).toEqual({
        at: "2026-10-28T10:00:00.000Z",
        progress: 50,
        branch: "feat/x",
      });
      expect(mockAgentStore.writes).toHaveLength(0);
    });

    it("writes only the timestamp when no progress or branch is supplied", async () => {
      await service.processHeartbeat({
        agentId: "agent-1",
        status: "working",
        timestamp: "2026-10-28T10:00:00.000Z",
      });

      expect(persistedHeartbeats.get("item-42")).toEqual({ at: "2026-10-28T10:00:00.000Z" });
    });

    it("twenty beats cost one GraphQL mutation each, resolve the item once and commit nothing to the registry", async () => {
      for (let beat = 0; beat < 20; beat++) {
        const result = await service.processHeartbeat({
          agentId: "agent-1",
          status: "working",
          progress: beat,
          timestamp: new Date(Date.now() + beat * 1000).toISOString(),
        });
        expect(result.success).toBe(true);
      }

      expect(mutationCalls()).toHaveLength(20);
      expect(targetLookups()).toHaveLength(1);
      expect(mockAgentStore.writes).toHaveLength(0);
    });

    it("writes the registry when a cold field (status) changes, and keeps no heartbeat history", async () => {
      await service.processHeartbeat({
        agentId: "agent-1",
        status: "blocked",
        progress: 10,
        timestamp: "2026-10-28T10:00:00.000Z",
      });

      expect(mockAgentStore.writes).toHaveLength(1);
      const saved = mockAgentStore.writes[0];
      expect(saved.status).toBe("blocked");
      expect(saved.lastHeartbeat).toBe("2026-10-28T10:00:00.000Z");
      expect(saved.metadata?.heartbeatHistory).toBeUndefined();
      expect(saved.metadata?.progress).toBeUndefined();
    });

    it("refreshes the registry beat of an idle agent only once it is older than the stale threshold", async () => {
      mockAgentStore.agents.set("idle-1", makeAgent("idle-1", { lastHeartbeat: minutesAgo(5) }));

      await service.processHeartbeat({
        agentId: "idle-1",
        status: "idle",
        timestamp: new Date().toISOString(),
      });
      expect(mockAgentStore.writes).toHaveLength(0);

      mockAgentStore.agents.set("idle-1", makeAgent("idle-1", { lastHeartbeat: minutesAgo(45) }));
      const fresh = new Date().toISOString();
      await service.processHeartbeat({ agentId: "idle-1", status: "idle", timestamp: fresh });

      expect(mockAgentStore.writes).toHaveLength(1);
      expect(mockAgentStore.writes[0].lastHeartbeat).toBe(fresh);
      expect(graphqlMock).not.toHaveBeenCalled();
    });

    it("a working beat from an agent holding no task keeps it idle", async () => {
      mockAgentStore.agents.set("idle-3", makeAgent("idle-3", { lastHeartbeat: minutesAgo(45) }));
      const fresh = new Date().toISOString();
      await service.processHeartbeat({ agentId: "idle-3", status: "working", timestamp: fresh });

      expect(mockAgentStore.writes).toHaveLength(1);
      expect(mockAgentStore.writes[0]).toMatchObject({ status: "idle", lastHeartbeat: fresh });

      mockAgentStore.writes.length = 0;
      mockAgentStore.agents.set("idle-3", makeAgent("idle-3", { lastHeartbeat: minutesAgo(5) }));
      await service.processHeartbeat({
        agentId: "idle-3",
        status: "working",
        timestamp: new Date().toISOString(),
      });
      expect(mockAgentStore.writes).toHaveLength(0);
    });

    it("stores the first beat of an idle agent that never had one", async () => {
      mockAgentStore.agents.set("idle-2", makeAgent("idle-2"));

      await service.processHeartbeat({
        agentId: "idle-2",
        status: "idle",
        timestamp: "2026-10-28T10:00:00.000Z",
      });

      expect(mockAgentStore.writes[0]?.lastHeartbeat).toBe("2026-10-28T10:00:00.000Z");
    });

    it("a subagent's beat lands on the item its parent claimed", async () => {
      mockAgentStore.agents.set(
        "child-1",
        makeAgent("child-1", { parentAgentId: "agent-1", currentTaskId: "42", status: "working" })
      );

      const result = await service.processHeartbeat({
        agentId: "child-1",
        status: "working",
        progress: 30,
        timestamp: "2026-10-28T10:00:00.000Z",
      });

      expect(result.success).toBe(true);
      expect(persistedHeartbeats.get("item-42")?.at).toBe("2026-10-28T10:00:00.000Z");
      expect(mockAgentStore.writes).toHaveLength(0);
    });

    it("creates a missing agent_heartbeat_at field on a legacy project and records the beat", async () => {
      removeFields("agent_heartbeat_at", "agent_progress");

      const result = await service.processHeartbeat({
        agentId: "agent-1",
        status: "working",
        progress: 25,
        timestamp: "2026-10-28T10:00:00.000Z",
      });

      expect(result.success).toBe(true);
      expect(createdFieldNames()).toEqual(["agent_heartbeat_at", "agent_progress"]);
      expect(persistedHeartbeats.get("item-42")).toMatchObject({
        at: "2026-10-28T10:00:00.000Z",
        progress: 25,
      });
      expect(mockAgentStore.writes).toHaveLength(0);
    });

    it("creates a missing agent_progress field and stores the progress", async () => {
      removeFields("agent_progress");

      const result = await service.processHeartbeat({
        agentId: "agent-1",
        status: "working",
        progress: 40,
        timestamp: "2026-10-28T10:00:00.000Z",
      });

      expect(result.success).toBe(true);
      expect(createdFieldNames()).toEqual(["agent_progress"]);
      expect(persistedHeartbeats.get("item-42")?.progress).toBe(40);
    });

    it("returns the actionable setup_fields / admin error when a heartbeat cannot create the field", async () => {
      removeFields("agent_heartbeat_at");
      createFieldMock.mockRejectedValue(
        new Error("Resource not accessible by personal access token")
      );

      const result = await service.processHeartbeat({
        agentId: "agent-1",
        status: "working",
        timestamp: "2026-10-28T10:00:00.000Z",
      });

      expect(result.success).toBe(false);
      expect(result.message).toMatch(/setup_fields/);
      expect(result.message).toMatch(/admin/i);
      expect(persistedHeartbeats.size).toBe(0);
      expect(mockAgentStore.writes).toHaveLength(0);
    });

    it("tells an agent whose claim was lost that its task is no longer claimed by it", async () => {
      issuesFixture = [makeIssue({ number: 42, claimedBy: "agent-other", status: "in_progress" })];

      const result = await service.processHeartbeat({
        agentId: "agent-1",
        status: "working",
        timestamp: "2026-10-28T10:00:00.000Z",
      });

      expect(result.success).toBe(false);
      expect(result.message).toMatch(/Task #42 is not claimed by agent-1/);
      expect(persistedHeartbeats.size).toBe(0);
    });

    it("reports an unknown agent", async () => {
      const result = await service.processHeartbeat({
        agentId: "ghost",
        status: "idle",
        timestamp: "2026-10-28T10:00:00.000Z",
      });

      expect(result).toEqual({
        success: false,
        code: "AGENT_NOT_FOUND",
        message: "Agent not found: ghost",
      });
    });
  });

  describe("checkoutTask — hot state", () => {
    it("stamps agent_heartbeat_at on the claimed item and the same time in the registry", async () => {
      issuesFixture = [makeIssue({ number: 1 })];
      mockAgentStore.agents.set("agent-1", makeAgent("agent-1"));

      const result = await service.checkoutTask("agent-1", { projectId: "project-1" });

      expect(result.success).toBe(true);
      const stored = mockAgentStore.agents.get("agent-1");
      expect(stored?.lastHeartbeat).toBeDefined();
      expect(persistedHeartbeats.get("item-1")?.at).toBe(stored?.lastHeartbeat);
    });

    describe("legacy project without the hot fields", () => {
      const reads = (): number =>
        (mockFactory.createProjectRepository as unknown as Mock).mock.calls.length;

      beforeEach(() => {
        removeFields("agent_heartbeat_at", "agent_progress");
        mockAgentStore.agents.set("agent-1", makeAgent("agent-1"));
        mockAgentStore.agents.set("agent-2", makeAgent("agent-2"));
      });

      it("provisions the missing fields on the first checkout and then succeeds", async () => {
        issuesFixture = [makeIssue({ number: 1 })];

        const result = await service.checkoutTask("agent-1", { projectId: "project-1" });

        expect(result.success).toBe(true);
        expect(createdFieldNames()).toEqual(["agent_heartbeat_at", "agent_progress"]);
        expect(persistedClaims.get("item-1")).toBe("agent-1");
        expect(persistedHeartbeats.get("item-1")?.at).toBe(
          mockAgentStore.agents.get("agent-1")?.lastHeartbeat
        );
      });

      it("does not provision again on later calls for the same project", async () => {
        issuesFixture = [makeIssue({ number: 1 }), makeIssue({ number: 2 })];

        expect((await service.checkoutTask("agent-1", { projectId: "project-1" })).success).toBe(
          true
        );
        const afterFirst = reads();
        expect((await service.checkoutTask("agent-2", { projectId: "project-1" })).success).toBe(
          true
        );

        expect(afterFirst).toBeGreaterThan(0);
        expect(reads()).toBe(afterFirst);
        expect(createdFieldNames()).toEqual(["agent_heartbeat_at", "agent_progress"]);
      });

      it("shares one in-flight provisioning between concurrent first calls", async () => {
        issuesFixture = [
          makeIssue({ number: 1, labels: ["lane-a"] }),
          makeIssue({ number: 2, labels: ["lane-b"] }),
        ];

        const [first, second] = await Promise.all([
          service.checkoutTask("agent-1", { projectId: "project-1", labels: ["lane-a"] }),
          service.checkoutTask("agent-2", { projectId: "project-1", labels: ["lane-b"] }),
        ]);

        expect(first.success).toBe(true);
        expect(second.success).toBe(true);
        expect(createdFieldNames()).toEqual(["agent_heartbeat_at", "agent_progress"]);
      });

      it("fails hard, claiming nothing, when an existing field has an incompatible type", async () => {
        issuesFixture = [makeIssue({ number: 1 })];
        fieldsResponse = {
          node: {
            fields: {
              nodes: fieldsResponse.node.fields.nodes.map((field) =>
                field.name === "agent_claimed_by" ? { ...field, dataType: "NUMBER" } : field
              ),
            },
          },
        };

        await expect(service.checkoutTask("agent-1", { projectId: "project-1" })).rejects.toThrow(
          /incompatible data type/i
        );
        expect(createdFieldNames()).toEqual([]);
        expect(persistedClaims.size).toBe(0);
        expect(mockAgentStore.writes).toHaveLength(0);
      });

      it("a board write that fails leaves the agent idle with no claim, though the record write ran alongside it", async () => {
        issuesFixture = [makeIssue({ number: 1 })];
        const base = graphqlMock.getMockImplementation();
        graphqlMock.mockImplementation(async (query: string, vars: GraphqlVars) => {
          if (typeof vars.itemId === "string" && /ProjectV2ItemFieldValue/.test(query)) {
            throw new Error("GitHub is down");
          }
          return base?.(query, vars);
        });

        await expect(service.checkoutTask("agent-1", { projectId: "project-1" })).rejects.toThrow();

        expect(persistedClaims.size).toBe(0);
        const agent = await mockAgentStore.getAgent("agent-1");
        expect(agent?.currentTaskId).toBeUndefined();
        expect(agent?.status).not.toBe("working");
      });

      it("returns the actionable setup_fields / admin error when the token may not create fields", async () => {
        issuesFixture = [makeIssue({ number: 1 })];
        createFieldMock.mockRejectedValue(
          new Error("Resource not accessible by personal access token")
        );

        const result = await service.checkoutTask("agent-1", { projectId: "project-1" });

        expect(result.success).toBe(false);
        expect(result.message).toMatch(/setup_fields/);
        expect(result.message).toMatch(/admin/i);
        expect(persistedClaims.size).toBe(0);
        expect(mockAgentStore.writes).toHaveLength(0);
      });

      it("retries provisioning on the next call after a permission failure", async () => {
        issuesFixture = [makeIssue({ number: 1 })];
        createFieldMock.mockRejectedValueOnce(
          new Error("Resource not accessible by personal access token")
        );

        expect((await service.checkoutTask("agent-1", { projectId: "project-1" })).success).toBe(
          false
        );
        expect((await service.checkoutTask("agent-1", { projectId: "project-1" })).success).toBe(
          true
        );
      });
    });
  });
});
