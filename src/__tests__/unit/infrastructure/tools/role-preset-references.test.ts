import { describe, expect, it } from "vitest";
import type { NextAction } from "../../../../domain/contract";
import { insightForRole } from "../../../../domain/insights/digest";
import type { ProjectSnapshot } from "../../../../domain/insights/snapshot";
import type { Insight, InsightRole } from "../../../../domain/insights/types";
import { DEFAULT_STALE_POLICY } from "../../../../domain/policy";
import { ROLE_PROMPTS, WORKER_LOOP_PROMPT } from "../../../../infrastructure/mcp/prompts";
import { compoundToolDefinitions } from "../../../../infrastructure/tools/compound/compound-tool-definitions";
import { PRESET_TOOLS } from "../../../../infrastructure/tools/compound/tool-presets";
import {
  AGENT_WORK_REFUSAL_CODES,
  checkoutActions,
  nextActionsForState,
  recoveryActions,
  reworkCheckoutActions,
  startWorkActions,
} from "../../../../infrastructure/tools/compound/tools/agent_work/next-actions";
import type { AgentState } from "../../../../services/agent/AgentQueryService";
import { BriefService } from "../../../../services/briefs/BriefService";
import { DEFAULT_INSIGHT_POLICY, runDetectors } from "../../../../services/insights/detectors";
import { FIRING } from "../../services/insights/detectors/firingScenarios";
import { healthySnapshot, NOW } from "../../services/insights/snapshotFixture";

/**
 * A connection with a role preset lists only that role's tools (ADR-022): a next call or a
 * prompt step that names another tool is one the agent cannot send. These tests walk every
 * next-action builder the preset's agent tools use, and every role prompt, against the preset.
 */

const ALL_TOOLS = compoundToolDefinitions.map((t) => t.name);

const state = (over: Partial<AgentState>, status: AgentState["agent"]["status"]): AgentState => ({
  agent: {
    id: "a1",
    name: "a1",
    role: "engineer",
    runtime: "claude-code",
    status,
    capabilities: [],
  },
  task: { taskId: "42", issueNumber: 42, title: "t", url: "https://x/42" },
  budget: null,
  heartbeat: { staleAfterMinutes: 30, isStale: false, ageMinutes: 1 },
  caveats: [],
  ...over,
});

/** Every call `agent_work` can recommend, from its builders. Only agent_work's own tool is checked per role. */
function agentWorkRecommendations(): NextAction[] {
  const exhausted = { budgetId: "b", isExhausted: true } as unknown as AgentState["budget"];
  const states: AgentState[] = [
    state({ task: null }, "idle"),
    state({ task: null, budget: exhausted }, "budget_exhausted"),
    state({ budget: exhausted }, "budget_exhausted"),
    state({}, "working"),
    state({ heartbeat: { staleAfterMinutes: 30, isStale: true, ageMinutes: 90 } }, "working"),
    state({ reworkFeedback: { body: "red", rejectedAt: "2026-12-07T00:00:00Z" } }, "working"),
    state({ review: { slaMinutes: 240, overSla: false } }, "needs_review"),
    state({ review: { waitingMinutes: 500, slaMinutes: 240, overSla: true } }, "needs_review"),
  ];
  const projects = [undefined, "P1"];
  return [
    ...AGENT_WORK_REFUSAL_CODES.flatMap((code) =>
      projects.flatMap((project) => [
        ...recoveryActions(code, "a1", project, "42", false),
        ...recoveryActions(code, "a1", project, undefined, true),
      ])
    ),
    ...states.flatMap(nextActionsForState),
    ...projects.flatMap((project) => [
      ...checkoutActions("a1", "claim", project),
      ...checkoutActions("a1", "claim", project, true),
      ...reworkCheckoutActions("a1", 42, "rework", project),
    ]),
    ...startWorkActions("a1", "42"),
  ];
}

describe("role presets and the calls recommended to a role", () => {
  it.each(["worker", "reviewer", "orchestrator"] as const)(
    "agent_work never recommends a tool the %s preset does not list",
    (preset) => {
      const outside = agentWorkRecommendations()
        .filter((next) => !PRESET_TOOLS[preset].includes(next.tool))
        .map((next) => `${next.tool}.${String(next.args.action ?? "")}`);
      expect([...new Set(outside)]).toEqual([]);
    }
  );

  it.each([...ROLE_PROMPTS, WORKER_LOOP_PROMPT].map((p) => [p.name, p] as const))(
    "the %s prompt names only tools of its role preset",
    (_name, prompt) => {
      const text = prompt.steps(undefined, "a1").join("\n");
      // A step names a call as `tool.action`, or as `tool {json}`.
      const named = ALL_TOOLS.filter((tool) =>
        new RegExp(`\\b${tool}(?:\\.[a-z_]+|\\s+\\{)`).test(text)
      );
      expect(named.length).toBeGreaterThan(0);
      expect(named.filter((tool) => !PRESET_TOOLS[prompt.preset].includes(tool))).toEqual([]);
    }
  );
});

/** Every `{tool, args}` call nested anywhere in a value (nextActions, gate `next`, decision options). */
function collectCalls(
  value: unknown,
  path: string,
  out: Array<{ path: string; call: NextAction }>
) {
  if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) collectCalls(v, `${path}[${i}]`, out);
  } else if (value !== null && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.tool === "string" && typeof o.args === "object" && o.args !== null) {
      out.push({ path, call: o as unknown as NextAction });
    }
    for (const [k, v] of Object.entries(o)) collectCalls(v, `${path}.${k}`, out);
  }
  return out;
}

/** `tool.action` of every call that is outside `preset`, deduplicated. */
function outsidePreset(calls: Array<{ path: string; call: NextAction }>, preset: string) {
  const allowed = PRESET_TOOLS[preset as keyof typeof PRESET_TOOLS];
  return [
    ...new Set(
      calls
        .filter(({ call }) => !allowed.includes(call.tool))
        .map(({ call }) => `${call.tool}.${String(call.args.action ?? "")}`)
    ),
  ];
}

const SNAPSHOTS: Array<[string, ProjectSnapshot]> = [
  ["healthy", healthySnapshot()],
  ...Object.entries(FIRING).map(([type, make]) => [type, make()] as [string, ProjectSnapshot]),
];

/** Insights the detectors raise for one snapshot, as `InsightService.list` serves them per role. */
const insightsFor = (snap: ProjectSnapshot): Insight[] =>
  runDetectors(snap, DEFAULT_INSIGHT_POLICY, NOW).insights;

/**
 * The analytics briefs an exec reads. The exec preset is lean (no `manage_issues`, no
 * `agent_manage`), so these carry only calls in it; the other analytics briefs (capacity,
 * assignment, backlog, standup, ...) are pm/em operations whose calls name the issue and fleet tools.
 */
const EXEC_BRIEFS: readonly string[] = [
  "milestoneHealth",
  "sprintHealth",
  "releaseReadiness",
  "statusUpdateDraft",
  "execSummary",
  "trends",
  "criticalPath",
];

/** The analytics briefs an orchestrator reads to run the fleet; their calls must be in its preset. */
const ORCHESTRATOR_BRIEFS: readonly string[] = [
  "capacity",
  "assignmentPlan",
  "agentScorecards",
  "criticalPath",
  "bottlenecks",
  "inflightEtas",
  "policyVsActual",
  "backlogHealth",
];

/**
 * The tool that serves each brief: a role connection reaches a brief only through it.
 * `agent_manage` briefs (swarm attention, fleet budget) are fleet-operations reads: their
 * audience is the orchestrator. pm lists `agent_manage` for budget and capacity
 * decisions, but the fleet calls these two briefs recommend (checkout, validate, approve)
 * are the orchestrator's to send, so only the orchestrator preset is checked for them.
 */
const BRIEF_TOOL = {
  milestoneHealth: "analytics",
  sprintHealth: "analytics",
  releaseReadiness: "analytics",
  statusUpdateDraft: "analytics",
  sprintPlanPreview: "analytics",
  execSummary: "analytics",
  standup: "analytics",
  capacity: "analytics",
  assignmentPlan: "analytics",
  agentScorecards: "analytics",
  trends: "analytics",
  backlogHealth: "analytics",
  prdFunnel: "analytics",
  criticalPath: "analytics",
  bottlenecks: "analytics",
  inflightEtas: "analytics",
  policyVsActual: "analytics",
  swarmAttention: "agent_manage",
  fleetBudget: "agent_manage",
  sprintLoad: "manage_sprints",
} as const;

async function runBrief(name: keyof typeof BRIEF_TOOL, snap: ProjectSnapshot) {
  const service = new BriefService({
    snapshots: { take: async () => snap },
    now: () => NOW,
    stalePolicy: () => DEFAULT_STALE_POLICY,
    insights: {
      list: async ({ role }) => ({
        items: insightsFor(snap).filter((i) => i.roles.includes(role)),
      }),
    },
    assignment: {
      preview: async () => ({
        proposals: snap.items
          .filter((i) => i.state === "open")
          .slice(0, 2)
          .map((i) => ({ agentId: "a1", issueNumber: i.number, score: 1, reason: "fits" })),
        rebalance: [],
      }),
    },
  });
  const pid = snap.meta.projectId;
  if (name === "sprintLoad") return service.sprintLoad(pid, "it1");
  if (name === "sprintPlanPreview") return service.sprintPlanPreview(pid, {});
  return service[name](pid);
}

describe("every call a brief recommends is in the preset of each role that can read it", () => {
  const presetsServing = (tool: string, brief: string) =>
    (Object.keys(PRESET_TOOLS) as Array<keyof typeof PRESET_TOOLS>).filter((p) => {
      if (tool === "agent_manage") return p === "orchestrator";
      if (p === "exec" && tool === "analytics") return EXEC_BRIEFS.includes(brief);
      if (p === "orchestrator" && tool === "analytics") return ORCHESTRATOR_BRIEFS.includes(brief);
      return PRESET_TOOLS[p].includes(tool);
    });

  it.each(Object.keys(BRIEF_TOOL) as Array<keyof typeof BRIEF_TOOL>)("%s", async (name) => {
    const calls: Array<{ path: string; call: NextAction }> = [];
    for (const [label, snap] of SNAPSHOTS) {
      collectCalls(await runBrief(name, snap), label, calls);
    }
    for (const preset of presetsServing(BRIEF_TOOL[name], name)) {
      expect(outsidePreset(calls, preset), `${name} read by ${preset}`).toEqual([]);
    }
  });
});

describe("every call an insight recommends is in the preset of each role it is addressed to", () => {
  const all = SNAPSHOTS.flatMap(([, snap]) => insightsFor(snap));
  const presetRoles = Object.keys(PRESET_TOOLS) as string[] as InsightRole[];

  it("raises at least one insight per insight type", () => {
    expect(all.length).toBeGreaterThan(Object.keys(FIRING).length);
  });

  it.each(presetRoles)("%s", (role) => {
    const calls: Array<{ path: string; call: NextAction }> = [];
    for (const raw of all.filter((i) => i.roles.includes(role))) {
      const insight = insightForRole(raw, role);
      collectCalls({ next: insight.next, decision: insight.decision }, insight.type, calls);
    }
    expect(calls.length).toBeGreaterThan(0);
    expect(
      [
        ...new Set(
          calls
            .filter(
              ({ call }) => !PRESET_TOOLS[role as keyof typeof PRESET_TOOLS].includes(call.tool)
            )
            .map(({ path, call }) => `${path}: ${call.tool}.${String(call.args.action ?? "")}`)
        ),
      ],
      role
    ).toEqual([]);
  });
});
