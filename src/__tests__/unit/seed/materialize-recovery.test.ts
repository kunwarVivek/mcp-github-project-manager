import { describe, expect, it } from "vitest";
import {
  type Failure,
  type NextAction,
  type Outcome,
  StepRefused,
} from "../../../../scripts/seed/journeys/support";
import {
  completeAfterGitHubFault,
  type MaterializeRecovery,
  materializeRecorder,
  onlyGitHubFaults,
} from "../../../../scripts/seed/journeys/support-materialize";
import type { Json } from "../../../../scripts/seed/runtime/client";
import type { ManifestEntity } from "../../../../scripts/seed/runtime/context";

/** GitHub's own answer, as the product reports it for a GraphQL mutation that failed on GitHub's side. */
const GRAPHQL_FAULT =
  "-32603: GitHub API Error - GitHub API error (undefined) while executing GraphQL query: Request failed due to following response errors:\n - Something went wrong while executing your query on 2026-12-17T15:45:12Z. Please include `2363:1CBFCA:2046DA6:31877A8:6B240387` when reporting this issue.";
const BLOCKER_MISSING = "the blocking task's issue was not created";
const OWN_ISSUE_MISSING = "the task's issue was not created, so no edge could be written";

const fail = (reason: string): Failure => ({ target: "x", reason });

describe("onlyGitHubFaults", () => {
  it("accepts GitHub's own errors together with what they drag down", () => {
    expect(
      onlyGitHubFaults([fail(GRAPHQL_FAULT), fail(BLOCKER_MISSING), fail(OWN_ISSUE_MISSING)])
    ).toBe(true);
    expect(
      onlyGitHubFaults([
        fail("GitHub API error (502) while executing GraphQL operation: Bad Gateway"),
        fail(BLOCKER_MISSING),
      ])
    ).toBe(true);
    // A lookup label GitHub could not create: no issue is written, and every task says so.
    expect(
      onlyGitHubFaults([
        fail(GRAPHQL_FAULT),
        fail('Not created: the label "run-prd2t" is missing and could not be created'),
      ])
    ).toBe(true);
  });

  it("refuses anything else: a refusal, a 4xx, a cascade with no cause, no failure at all", () => {
    expect(
      onlyGitHubFaults([fail(GRAPHQL_FAULT), fail("VALIDATION_FAILED: Label name is invalid")])
    ).toBe(false);
    expect(onlyGitHubFaults([fail("GitHub API error (403) while creating an issue")])).toBe(false);
    expect(onlyGitHubFaults([fail(BLOCKER_MISSING)])).toBe(false);
    expect(onlyGitHubFaults([])).toBe(false);
  });
});

/** The plan: Build needs Design, Ship needs both. */
const tasks: Json[] = [
  { id: "t1", title: "Design", dependencies: [] },
  { id: "t2", title: "Build", dependencies: [{ id: "t1", type: "blocks" }] },
  {
    id: "t3",
    title: "Ship",
    dependencies: [
      { id: "t1", type: "blocks" },
      { id: "t2", type: "blocks" },
    ],
  },
];
const edge = (task: string, blockedBy: string): Json => ({
  task,
  blockedBy,
  issueNumber: 1,
  blockedByIssueNumber: 2,
});
const milestones = [
  { id: "M_1", number: 11, title: "Foundation", phase: 0 },
  { id: "M_2", number: 12, title: "Core", phase: 1 },
  { id: "M_3", number: 13, title: "Hardening", phase: 2 },
];
const sprints = [
  { id: "S_1", title: "Foundation Sprint", phase: 0 },
  { id: "S_2", title: "Core Sprint", phase: 1 },
  { id: "S_3", title: "Hardening Sprint", phase: 2 },
];
const sent = {
  action: "materialize_tasks",
  projectId: "PVT_1",
  prd: "42",
  labelPrefix: "run-prd2t",
  tasks,
  dryRun: false,
};
const offered: NextAction = {
  tool: "ai_generate",
  args: sent,
  effect: "write",
  reason: "Run the same call again",
};

/** GitHub failed the first task's issue; the two that depend on it were written without it. */
function failedFirst(over: Partial<Outcome> = {}): Outcome {
  return {
    tool: "ai_generate",
    action: "materialize_tasks",
    ok: false,
    code: "PARTIAL_FAILURE",
    data: {
      milestones,
      sprints,
      issues: [
        { id: "I_2", number: 102, title: "Build", phase: 1, milestone: "Core" },
        { id: "I_3", number: 103, title: "Ship", phase: 2, milestone: "Hardening" },
      ],
      dependencies: {
        created: [edge("Ship", "Build")],
        skipped: [],
        failed: [
          { task: "Build", blockedBy: "Design", error: BLOCKER_MISSING },
          { task: "Ship", blockedBy: "Design", error: BLOCKER_MISSING },
        ],
      },
      labels: { created: ["run-prd2t", "phase:1"], existing: [], failed: [] },
      errors: [{ title: "Design", error: GRAPHQL_FAULT }],
    },
    failures: [
      { target: "Design", reason: GRAPHQL_FAULT },
      { target: "Build blocked by Design", reason: BLOCKER_MISSING },
      { target: "Ship blocked by Design", reason: BLOCKER_MISSING },
    ],
    nextActions: [offered],
    message: "partial failure",
    ...over,
  };
}

/** The call sent again: it found Build and Ship, wrote Design and the two edges that needed it. */
function completed(over: Json = {}): Outcome {
  return {
    tool: "ai_generate",
    action: "materialize_tasks",
    ok: true,
    data: {
      plan: [
        { taskId: "t1", title: "Design", phase: 0, phaseName: "Foundation", action: "create" },
        { taskId: "t2", title: "Build", phase: 1, phaseName: "Core", action: "exists" },
        { taskId: "t3", title: "Ship", phase: 2, phaseName: "Hardening", action: "exists" },
      ],
      milestones,
      sprints,
      issues: [{ id: "I_1", number: 101, title: "Design", phase: 0, milestone: "Foundation" }],
      skipped: [
        { title: "Build", issueNumber: 102 },
        { title: "Ship", issueNumber: 103 },
      ],
      dependencies: {
        created: [edge("Build", "Design"), edge("Ship", "Design")],
        skipped: [{ ...edge("Ship", "Build"), reason: "edge already exists" }],
        failed: [],
      },
      ...over,
    },
    failures: [],
    nextActions: [],
    message: "",
  };
}

/** The three plan issues as `manage_issues list` shows them. */
const listing: Json[] = [
  { id: "I_1", number: 101, title: "Design" },
  { id: "I_2", number: 102, title: "Build" },
  { id: "I_3", number: 103, title: "Ship" },
];

/** The assertions of a journey step, as the first one that fails throws. */
const strict: MaterializeRecovery["j"] = {
  expect(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
  },
  equal<T>(actual: T, expected: T, message: string): void {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`${message}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
    }
  },
};

function recovery(over: Partial<MaterializeRecovery> = {}) {
  const sentCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const logs: string[] = [];
  const run: MaterializeRecovery = {
    j: strict,
    projectId: "PVT_1",
    prd: "42",
    labelPrefix: "run-prd2t",
    tasks,
    call: async (tool, args) => {
      sentCalls.push({ tool, args });
      return completed();
    },
    sprintsListed: async () => undefined,
    planIssues: async () => listing,
    log: (message) => logs.push(message),
    ...over,
  };
  return { run, sentCalls, logs };
}

describe("completeAfterGitHubFault", () => {
  it("sends the call the failed write offered, once, and returns one result spanning both calls", async () => {
    const { run, sentCalls, logs } = recovery();

    const merged = await completeAfterGitHubFault(run, failedFirst());

    expect(sentCalls).toEqual([{ tool: "ai_generate", args: sent }]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Something went wrong");
    // What the later steps read: one issue per task, with its phase, and the edges of both calls.
    expect((merged.issues as Json[]).map((i) => [i.title, i.number, i.phase, i.milestone])).toEqual(
      [
        ["Design", 101, 0, "Foundation"],
        ["Build", 102, 1, "Core"],
        ["Ship", 103, 2, "Hardening"],
      ]
    );
    expect(merged.dependencies).toEqual({
      created: [edge("Ship", "Build"), edge("Build", "Design"), edge("Ship", "Design")],
      skipped: [],
      failed: [],
    });
    expect(merged.milestones).toEqual(milestones);
    expect(merged.sprints).toEqual(sprints);
    expect(merged.errors).toBeUndefined();
  });

  it("counts an edge GitHub wrote although its answer was an error: the re-run finds it standing", async () => {
    const first = failedFirst({
      data: {
        ...(failedFirst().data as Json),
        dependencies: {
          created: [edge("Ship", "Build")],
          skipped: [],
          failed: [{ task: "Build", blockedBy: "Design", error: GRAPHQL_FAULT }],
        },
      },
    });
    const { run } = recovery({
      call: async () =>
        completed({
          dependencies: {
            created: [edge("Ship", "Design")],
            skipped: [
              { ...edge("Ship", "Build"), reason: "edge already exists" },
              { ...edge("Build", "Design"), reason: "edge already exists" },
            ],
            failed: [],
          },
        }),
    });

    const merged = await completeAfterGitHubFault(run, first);

    expect((merged.dependencies as Json).created).toHaveLength(3);
  });

  it("sends nothing and fails the step when a failure is not GitHub's own", async () => {
    const { run, sentCalls } = recovery();
    const first = failedFirst({
      failures: [
        { target: "Design", reason: GRAPHQL_FAULT },
        { target: "label:phase:1", reason: "VALIDATION_FAILED: Label name is invalid" },
      ],
    });

    await expect(completeAfterGitHubFault(run, first)).rejects.toBeInstanceOf(StepRefused);
    expect(sentCalls).toEqual([]);
  });

  it("fails the step when the failed write offers no call to send again", async () => {
    const { run, sentCalls } = recovery();

    await expect(completeAfterGitHubFault(run, failedFirst({ nextActions: [] }))).rejects.toThrow(
      /offers the call to send again/
    );
    expect(sentCalls).toEqual([]);
  });

  it("fails the step when the call offered is not the plan that was sent", async () => {
    const { run } = recovery();
    const other = { ...offered, args: { ...sent, labelPrefix: "another-label" } };

    await expect(
      completeAfterGitHubFault(run, failedFirst({ nextActions: [other] }))
    ).rejects.toThrow(/same project, PRD and label/);
  });

  it("sends the call once: a re-run that fails too fails the step", async () => {
    const refused: Outcome = {
      ...failedFirst(),
      failures: [{ target: "Design", reason: GRAPHQL_FAULT }],
      nextActions: [offered],
    };
    let sends = 0;
    const { run } = recovery({
      call: async () => {
        sends++;
        return refused;
      },
    });

    await expect(completeAfterGitHubFault(run, failedFirst())).rejects.toBeInstanceOf(StepRefused);
    expect(sends).toBe(1);
  });

  it("fails when the two calls left a task twice, or not at all, on GitHub", async () => {
    const twice = recovery({
      planIssues: async () => [...listing, { id: "I_4", number: 104, title: "Build" }],
    });
    await expect(completeAfterGitHubFault(twice.run, failedFirst())).rejects.toThrow(
      /every task once and nothing twice/
    );

    const missing = recovery({ planIssues: async () => listing.slice(1) });
    await expect(completeAfterGitHubFault(missing.run, failedFirst())).rejects.toThrow(
      /every task once and nothing twice/
    );
  });

  it("fails when an edge of the plan was written by neither call, or by both", async () => {
    const unwritten = recovery({
      call: async () =>
        completed({
          dependencies: {
            created: [edge("Build", "Design")],
            skipped: [{ ...edge("Ship", "Build"), reason: "edge already exists" }],
            failed: [],
          },
        }),
    });
    await expect(completeAfterGitHubFault(unwritten.run, failedFirst())).rejects.toThrow(
      /every edge of the plan/
    );

    const twice = recovery({
      call: async () =>
        completed({
          dependencies: {
            created: [edge("Build", "Design"), edge("Ship", "Design"), edge("Ship", "Build")],
            skipped: [],
            failed: [],
          },
        }),
    });
    await expect(completeAfterGitHubFault(twice.run, failedFirst())).rejects.toThrow(
      /by both calls/
    );
  });

  it("fails when the re-run still has an edge it could not write", async () => {
    const { run } = recovery({
      call: async () =>
        completed({
          dependencies: {
            created: [edge("Build", "Design")],
            skipped: [{ ...edge("Ship", "Build"), reason: "edge already exists" }],
            failed: [{ task: "Ship", blockedBy: "Design", error: GRAPHQL_FAULT }],
          },
        }),
    });

    await expect(completeAfterGitHubFault(run, failedFirst())).rejects.toThrow(
      /left no edge unwritten/
    );
  });

  it("fails when the re-run made second milestones or sprints instead of reusing the first call's", async () => {
    const secondMilestones = recovery({
      call: async () =>
        completed({ milestones: milestones.map((m) => ({ ...m, number: m.number + 10 })) }),
    });
    await expect(completeAfterGitHubFault(secondMilestones.run, failedFirst())).rejects.toThrow(
      /reuses the milestones/
    );

    const secondSprints = recovery({
      call: async () => completed({ sprints: sprints.map((s) => ({ ...s, id: `${s.id}b` })) }),
    });
    await expect(completeAfterGitHubFault(secondSprints.run, failedFirst())).rejects.toThrow(
      /reuses the sprints/
    );
  });

  it("waits for GitHub to list the first call's sprints before it sends the call again", async () => {
    const order: string[] = [];
    const { run } = recovery({
      sprintsListed: async (ids) => {
        order.push(`listed ${ids.join(",")}`);
      },
      call: async () => {
        order.push("sent");
        return completed();
      },
    });

    await completeAfterGitHubFault(run, failedFirst());

    expect(order).toEqual(["listed S_1,S_2,S_3", "sent"]);
  });
});

describe("materializeRecorder", () => {
  function recorder() {
    const entities: ManifestEntity[] = [];
    const record = materializeRecorder(
      {
        record: (entity) => {
          entities.push(entity);
          return entity;
        },
      },
      { domain: "journey:test", projectId: "PVT_1" }
    );
    return { entities, record };
  }

  it("records everything a call that failed part of the plan wrote, each with its way out", () => {
    const { entities, record } = recorder();

    record(failedFirst().data);

    expect(entities.map((e) => `${e.kind}:${e.id}`)).toEqual([
      "label:run-prd2t",
      "label:phase:1",
      "milestone:11",
      "milestone:12",
      "milestone:13",
      "sprint:S_1",
      "sprint:S_2",
      "sprint:S_3",
      "issue:I_2",
      "issue:I_3",
    ]);
    expect(entities.find((e) => e.kind === "milestone")).toMatchObject({
      number: 11,
      cleanup: { tool: "manage_milestones", args: { action: "delete", milestoneId: "11" } },
    });
    expect(entities.find((e) => e.kind === "sprint")?.cleanup).toEqual({
      tool: "manage_sprints",
      args: { action: "delete", projectId: "PVT_1", sprintId: "S_1", confirm: true },
    });
    expect(entities.find((e) => e.id === "I_3")).toMatchObject({
      number: 103,
      nodeId: "I_3",
      cleanup: {
        tool: "manage_issues",
        args: { action: "update", issueId: "103", status: "closed" },
      },
    });
  });

  it("records the milestones and sprints a re-run lists again once, and its new issue", () => {
    const { entities, record } = recorder();

    record(failedFirst().data);
    record(completed().data);

    const kinds = entities.map((e) => e.kind);
    expect(kinds.filter((k) => k === "milestone")).toHaveLength(3);
    expect(kinds.filter((k) => k === "sprint")).toHaveLength(3);
    expect(entities.filter((e) => e.kind === "issue").map((e) => e.id)).toEqual([
      "I_2",
      "I_3",
      "I_1",
    ]);
  });

  it("records nothing for a dry run, and nothing for a reply without a result", () => {
    const { entities, record } = recorder();

    record({ ...(failedFirst().data as Json), dryRun: true });
    record(undefined);

    expect(entities).toEqual([]);
  });

  it("records what is readable before it fails on an entry that is not", () => {
    const { entities, record } = recorder();

    expect(() =>
      record({ issues: [{ id: "I_1", number: 101 }, { id: "I_2" }, { id: "I_3", number: 103 }] })
    ).toThrow(/issue number/);
    expect(entities.map((e) => e.id)).toEqual(["I_1", "I_3"]);
  });
});
