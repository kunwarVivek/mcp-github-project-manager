import { PRESET_TOOLS } from "../../../src/infrastructure/tools/compound/tool-presets";
import type { Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import type { JourneyRunner } from "../runtime/journey";
import { pollUntil, stepKey, tagged } from "../runtime/util";
import { need } from "../state";
import {
  act,
  addToProject,
  arr,
  checkNextActions,
  createIssue,
  dataOf,
  entity,
  insightItems,
  int,
  parseNextActions,
  rec,
  str,
  teardown,
} from "./support";

/**
 * Shared pieces of the wave-3 role-brief journeys (`exec-brief`, `pm-brief`, `fleet-briefs`):
 * the envelope every brief carries, the "every nextAction is sendable and inside the role's
 * preset" check, snapshot-fresh polling, and the two fixtures that make the preventive,
 * decision-carrying insights fire (`release_unlikely`, `scope_creep`).
 *
 * A brief reads the project snapshot, memoised for 30 s. A fixture changes the board, so every
 * assertion that follows a write refreshes the snapshot first (`insights list` reads fresh) and
 * polls: GitHub's item listing lags a write by a few seconds.
 */

export const DAY_MS = 86_400_000;

/** Roles whose tool preset a brief's recommendations must stay inside (tool-presets.ts). */
export type PresetRole = "exec" | "pm" | "orchestrator";

export function presetTools(role: PresetRole): readonly string[] {
  return PRESET_TOOLS[role];
}

/** One analytics brief of the seed project. */
export function brief(
  ctx: SeedContext,
  action: string,
  args: Record<string, unknown> = {}
): Promise<Json> {
  return entity(ctx, "analytics", { action, projectId: need(ctx.shared, "project.id"), ...args });
}

/** Forces a fresh project snapshot (the briefs' 30 s memo is replaced by the insights read). */
export async function freshSnapshot(ctx: SeedContext): Promise<void> {
  await insightItems(ctx, need(ctx.shared, "project.id"), { role: "pm", limit: 1 });
}

/**
 * Reads a brief until `done` holds, refreshing the snapshot before every read. Throws with the last
 * value on timeout.
 */
export function pollBrief(
  ctx: SeedContext,
  label: string,
  action: string,
  args: Record<string, unknown>,
  done: (brief: Json) => boolean,
  timeoutMs = 90_000
): Promise<Json> {
  return pollUntil(
    label,
    async () => {
      await freshSnapshot(ctx);
      return brief(ctx, action, args);
    },
    done,
    { timeoutMs, everyMs: 4_000 }
  );
}

export function isoMs(value: unknown, what: string): number {
  const ms = Date.parse(str(value, what));
  if (Number.isNaN(ms)) throw new Error(`${what} is not an ISO-8601 instant: ${String(value)}`);
  return ms;
}

/** What every brief carries: when, for which project, how complete the read was, caveats, next calls. */
export function expectEnvelope(j: JourneyRunner, body: Json, what: string, projectId: string) {
  j.expect(
    isoMs(body.generatedAt, `${what}.generatedAt`) <= Date.now() + 60_000,
    `${what}: generatedAt is not in the future`
  );
  j.equal(body.projectId, projectId, `${what} names the project it judged`);
  const snapshot = rec(body.snapshot, `${what}.snapshot`);
  isoMs(snapshot.takenAt, `${what}.snapshot.takenAt`);
  j.expect(
    typeof snapshot.complete === "boolean",
    `${what}.snapshot.complete says whether the read was complete`
  );
  j.expect(Array.isArray(body.caveats), `${what}.caveats is a list`);
  for (const c of arr(body.caveats, `${what}.caveats`)) {
    j.expect(typeof c === "string" && c !== "", `${what}: a caveat is a sentence`);
  }
  j.expect(Array.isArray(body.nextActions), `${what}.nextActions is a list`);
}

export function caveatsOf(body: Json): string[] {
  return arr(body.caveats, "caveats").map(String);
}

/** Issue numbers of a list of issue refs (`{number, title, url}`). */
export function numbersOf(refs: unknown, what: string): number[] {
  return arr(refs, what).map((r, i) => int(rec(r, `${what}[${i}]`).number, `${what}[${i}].number`));
}

/** Whether `refs` lists issue `number`. */
export function lists(refs: unknown, number: number, what: string): boolean {
  return numbersOf(refs, what).includes(number);
}

/**
 * Every recommended call of a brief is (a) a published action with its declared effect and only its
 * parameters, (b) a read that answers when followed, and (c) inside the tool preset of the role
 * the brief is for: a role is never told to call a tool it does not list.
 */
export async function expectSendable(
  ctx: SeedContext,
  j: JourneyRunner,
  actions: unknown,
  role: PresetRole,
  what: string,
  options: { execute?: boolean } = {}
): Promise<void> {
  const parsed = parseNextActions(actions ?? [], `${what} nextActions`);
  const allowed = presetTools(role);
  for (const [i, na] of parsed.entries()) {
    j.expect(
      allowed.includes(na.tool),
      `${what} nextActions[${i}] ${na.tool}.${String(na.args.action)} is outside the ${role} preset (${allowed.join(", ")})`
    );
  }
  await checkNextActions(ctx, parsed, what, options);
}

/** A decision (`{question, options[{label, consequence, next?}], decideBy?, owner?}`) that a person can act on. */
export async function expectDecision(
  ctx: SeedContext,
  j: JourneyRunner,
  decision: Json,
  what: string,
  limit?: { decideByNotAfter?: number }
): Promise<void> {
  j.expect(
    str(decision.question, `${what}.question`).endsWith("?"),
    `${what}: the decision is a question`
  );
  const options = arr(decision.options, `${what}.options`);
  j.expect(
    options.length >= 2,
    `${what}: a decision offers at least two options, got ${options.length}`
  );
  const next = [];
  for (const [i, option] of options.entries()) {
    const o = rec(option, `${what}.options[${i}]`);
    str(o.label, `${what}.options[${i}].label`);
    str(o.consequence, `${what}.options[${i}].consequence`);
    if (o.next !== undefined) next.push(o.next);
  }
  j.expect(next.length >= 1, `${what}: at least one option carries the call that carries it out`);
  // The options' calls may be for whoever carries the decision out, so they are spec-checked, not
  // restricted to the deciding role's preset, and never executed (several write).
  await checkNextActions(ctx, parseNextActions(next, `${what} option calls`), `${what} option`, {
    execute: false,
  });
  if (decision.decideBy !== undefined) {
    const decideBy = isoMs(decision.decideBy, `${what}.decideBy`);
    if (limit?.decideByNotAfter !== undefined) {
      j.expect(
        decideBy <= limit.decideByNotAfter + 1_000,
        `${what}: decide-by ${String(decision.decideBy)} must not fall after the date it protects`
      );
    }
  }
  const owner = decision.owner === undefined ? undefined : rec(decision.owner, `${what}.owner`);
  if (owner !== undefined) {
    j.expect(
      ["exec", "pm", "em", "orchestrator"].includes(String(owner.role)),
      `${what}: the owner is a role`
    );
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

export interface ProbeFixture {
  /** Tears the fixture down; never throws. */
  cleanup(): Promise<void>;
}

export interface ReleaseUnlikelyProbe extends ProbeFixture {
  milestone: { number: number; nodeId: string; title: string; dueOn: string };
  /** The open root blocker, the two items it blocks and the one free open item. */
  root: number;
  blocked: number[];
  free: number;
  closed: number;
}

/**
 * A milestone two independent risks threaten at once, so `release_unlikely` must fire: its
 * forecast slips (one item closed, four open) and a blocked chain holds half of its open scope
 * (one root blocker holds two of the four). Due in 8 days: later than the seed's "tight" fixture
 * (5 days), so the nearest-due release stays the tight one.
 */
export async function buildReleaseUnlikelyProbe(
  ctx: SeedContext,
  journey: string
): Promise<ReleaseUnlikelyProbe> {
  const title = tagged(ctx, "Refund Compliance (release_unlikely probe)");
  const dueOn = new Date(Date.now() + 8 * DAY_MS).toISOString();
  const created = dataOf(
    await act(ctx, "manage_milestones", {
      action: "create",
      title,
      description: `Probe milestone of the ${journey} journey (seed ${ctx.runId}): a slipping forecast and a blocked chain.`,
      dueDate: dueOn,
      idempotencyKey: stepKey(ctx, `${journey}-release-unlikely`),
    }),
    "create release_unlikely milestone"
  );
  const milestone = {
    number: int(created.number, "probe milestone number"),
    nodeId: str(created.id, "probe milestone node id"),
    title,
    dueOn,
  };
  ctx.manifest.record({
    domain: `journey:${journey}`,
    kind: "milestone",
    id: String(milestone.number),
    number: milestone.number,
    nodeId: milestone.nodeId,
    cleanup: {
      tool: "manage_milestones",
      args: { action: "delete", milestoneId: String(milestone.number) },
    },
  });
  const issues: { number: number; nodeId: string; title: string }[] = [];
  for (const [step, name] of [
    ["done", "Compliance report shipped"],
    ["root", "Compliance data model (root blocker)"],
    ["blocked-a", "Compliance export (blocked)"],
    ["blocked-b", "Compliance audit trail (blocked)"],
    ["free", "Compliance copy review"],
  ] as const) {
    issues.push(
      await createIssue(
        ctx,
        journey,
        `ru-${step}`,
        name,
        `${name}: a fixture of the release_unlikely probe.`,
        ["task"],
        { milestoneId: milestone.nodeId }
      )
    );
  }
  const [done, root, blockedA, blockedB, free] = issues as [
    (typeof issues)[number],
    (typeof issues)[number],
    (typeof issues)[number],
    (typeof issues)[number],
    (typeof issues)[number],
  ];
  await addToProject(ctx, journey, issues);
  await act(ctx, "manage_issues", {
    action: "update",
    issueId: String(done.number),
    status: "closed",
  });
  for (const blocked of [blockedA, blockedB]) {
    await act(ctx, "manage_issues", {
      action: "add_blocker",
      issueId: String(blocked.number),
      blockingIssueId: String(root.number),
    });
  }
  const numbers = issues.map((i) => i.number);
  return {
    milestone,
    root: root.number,
    blocked: [blockedA.number, blockedB.number],
    free: free.number,
    closed: done.number,
    async cleanup() {
      await teardown(ctx, [], [], numbers);
      await act(ctx, "manage_milestones", {
        action: "delete",
        milestoneId: String(milestone.number),
      }).catch(() => undefined);
    },
  };
}

export interface ScopeCreepProbe extends ProbeFixture {
  sprintId: string;
  /** The open root blocker (unclaimed) and the two items it blocks, all added to the sprint. */
  root: number;
  blocked: number[];
}

/**
 * Three items created after the sprint started are added to it: more than the added-items minimum
 * and, since every item of the seed's running sprint was created after it started, far more than
 * the added-share threshold, so `scope_creep` must fire. One of them blocks the other two, which
 * gives sprint health a dependency root cause to name.
 */
export async function buildScopeCreepProbe(
  ctx: SeedContext,
  journey: string,
  sprintId: string
): Promise<ScopeCreepProbe> {
  const projectId = need(ctx.shared, "project.id");
  const issues: { number: number; nodeId: string; title: string }[] = [];
  for (const [step, name] of [
    ["root", "Late request: refund limits config (root blocker)"],
    ["blocked-a", "Late request: refund limit audit (blocked)"],
    ["blocked-b", "Late request: refund limit report (blocked)"],
  ] as const) {
    issues.push(
      await createIssue(
        ctx,
        journey,
        `sc-${step}`,
        name,
        `${name}: scope added after the sprint began.`,
        ["task"]
      )
    );
  }
  const [root, blockedA, blockedB] = issues as [
    (typeof issues)[number],
    (typeof issues)[number],
    (typeof issues)[number],
  ];
  await addToProject(ctx, journey, issues);
  for (const blocked of [blockedA, blockedB]) {
    await act(ctx, "manage_issues", {
      action: "add_blocker",
      issueId: String(blocked.number),
      blockingIssueId: String(root.number),
    });
  }
  const numbers = issues.map((i) => String(i.number));
  await act(ctx, "manage_sprints", {
    action: "add_issues",
    projectId,
    sprintId,
    issueIds: numbers,
  });
  return {
    sprintId,
    root: root.number,
    blocked: [blockedA.number, blockedB.number],
    async cleanup() {
      await act(ctx, "manage_sprints", {
        action: "remove_issues",
        projectId,
        sprintId,
        issueIds: numbers,
      }).catch(() => undefined);
      await teardown(
        ctx,
        [],
        [],
        issues.map((i) => i.number)
      );
    },
  };
}
