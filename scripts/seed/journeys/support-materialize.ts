import { isRecord, type Json } from "../runtime/client";
import type { Manifest, ManifestEntity } from "../runtime/context";
import type { JourneyRunner } from "../runtime/journey";
import { arr, dataOf, type Failure, int, type Outcome, rec, StepRefused, str } from "./support";

/**
 * `materialize_tasks` against a GitHub that now and then fails on its own side: what a call wrote is
 * recorded for cleanup whatever its outcome, and a write GitHub failed internally is completed by the
 * call the outcome offers (the product's repair), then judged as one.
 */

/** GitHub failing on its own side: a GraphQL "Something went wrong" answer (it has no status) or a 5xx. */
const GITHUB_FAULT = /Something went wrong while executing your query|GitHub API error \(5\d\d\)/;
/** What a failed write drags down with it: the writes that needed its issue (or its label). */
const CASCADE = /task's issue was not created|Not created: the label /;

/**
 * A failed write whose every failure is GitHub's own fault or the fall-out of one: the call is worth
 * sending again. Anything else (a refusal, a 4xx, a plan the product could not follow) is the step's.
 */
export function onlyGitHubFaults(failures: readonly Failure[]): boolean {
  return (
    failures.some((f) => GITHUB_FAULT.test(f.reason)) &&
    failures.every((f) => GITHUB_FAULT.test(f.reason) || CASCADE.test(f.reason))
  );
}

/**
 * Registers what the `materialize_tasks` replies it is given wrote, oldest first (cleanup replays newest
 * first). Every reply is recorded, ok or not: a call that failed part of the plan still wrote the rest.
 * A rerun lists the milestones and sprints it reused, so each entity is recorded once. Everything readable
 * is on record before an entry that is not readable fails the call; a dry run writes nothing.
 */
export function materializeRecorder(
  manifest: Pick<Manifest, "record">,
  scope: { domain: string; projectId: string }
): (data: unknown) => void {
  const { domain, projectId } = scope;
  const recorded = new Set<string>();
  const record = (entity: ManifestEntity) => {
    const key = `${entity.kind}:${entity.id}`;
    if (recorded.has(key)) return;
    recorded.add(key);
    manifest.record(entity);
  };

  return (data) => {
    if (!isRecord(data) || data.dryRun === true) return;
    const problems: string[] = [];
    const each = (list: "milestones" | "sprints" | "issues", write: (item: Json) => void) => {
      const items = data[list];
      for (const [n, item] of (Array.isArray(items) ? items : []).entries()) {
        try {
          write(rec(item, `${list}[${n}]`));
        } catch (error) {
          problems.push(error instanceof Error ? error.message : String(error));
        }
      }
    };

    const labels = isRecord(data.labels) ? data.labels : {};
    for (const label of Array.isArray(labels.created) ? labels.created : []) {
      record({ domain, kind: "label", id: String(label) });
    }
    each("milestones", (m) => {
      const number = int(m.number, "milestone number");
      record({
        domain,
        kind: "milestone",
        id: String(number),
        number,
        cleanup: {
          tool: "manage_milestones",
          args: { action: "delete", milestoneId: String(number) },
        },
      });
    });
    each("sprints", (s) => {
      const sprintId = str(s.id, "sprint id");
      record({
        domain,
        kind: "sprint",
        id: sprintId,
        cleanup: {
          tool: "manage_sprints",
          args: { action: "delete", projectId, sprintId, confirm: true },
        },
      });
    });
    each("issues", (issue) => {
      const number = int(issue.number, "issue number");
      const nodeId = str(issue.id, "issue node id");
      record({
        domain,
        kind: "issue",
        id: nodeId,
        number,
        nodeId,
        cleanup: {
          tool: "manage_issues",
          args: { action: "update", issueId: String(number), status: "closed" },
        },
      });
    });
    if (problems.length > 0) {
      throw new Error(`the materialize result lists what it wrote wrongly: ${problems.join("; ")}`);
    }
  };
}

/** The two ends of a blocked-by edge as a map key. */
const edgeKey = (task: unknown, blockedBy: unknown) => `${String(task)}\u0000${String(blockedBy)}`;

/** What `completeAfterGitHubFault` needs of its journey. */
export interface MaterializeRecovery {
  j: Pick<JourneyRunner, "equal" | "expect">;
  projectId: string;
  prd: string;
  labelPrefix: string;
  /** The plan as it was sent. */
  tasks: readonly Json[];
  /** Sends a call and answers its outcome, whatever it is, with what it wrote on record. */
  call: (tool: string, args: Record<string, unknown>) => Promise<Outcome>;
  /** Resolves once GitHub lists these sprints: it lists a new iteration a moment late. */
  sprintsListed: (ids: readonly unknown[]) => Promise<unknown>;
  /** The issues carrying the plan's label, the PRD itself left out. */
  planIssues: () => Promise<Json[]>;
  log: (message: string) => void;
}

/**
 * The plan after a `materialize_tasks` write GitHub failed on its own side. The product's answer is the
 * call to send again (it keeps the tasks that exist and writes the missing ones): this sends it once,
 * then judges what both calls wrote together - every task an issue exactly once, every edge written by
 * one call, no second milestone or sprint - and returns the result as a single call would have: `issues`
 * and `dependencies` span both calls. A failure that is anything but GitHub's own fault is the step's.
 */
export async function completeAfterGitHubFault(
  run: MaterializeRecovery,
  first: Outcome
): Promise<Json> {
  const j: MaterializeRecovery["j"] = run.j;
  const { tasks } = run;
  if (!onlyGitHubFaults(first.failures)) throw new StepRefused(first);
  const offered = first.nextActions.filter(
    (n) =>
      n.tool === "ai_generate" && n.args.action === "materialize_tasks" && n.args.dryRun === false
  );
  j.equal(offered.length, 1, "a write that failed part of the plan offers the call to send again");
  const rerun = offered[0];
  j.expect(
    rerun.args.projectId === run.projectId &&
      rerun.args.prd === run.prd &&
      rerun.args.labelPrefix === run.labelPrefix,
    "the call offered is for the same project, PRD and label"
  );
  j.equal(
    arr(rerun.args.tasks, "tasks of the call offered").map((t) => rec(t, "task").id),
    tasks.map((t) => t.id),
    "the call offered carries every task of the plan"
  );
  const firstData = dataOf(first, "materialize");
  run.log(
    `GitHub failed part of the plan on its own side (${first.failures
      .map((f) => `${f.target}: ${f.reason.replace(/\s+/g, " ").slice(0, 160)}`)
      .join(" | ")}); sending the call the outcome offers: ${rerun.reason}`
  );

  await run.sprintsListed(arr(firstData.sprints, "sprints").map((s) => rec(s, "sprint").id));
  const again = await run.call(rerun.tool, rerun.args);
  if (!again.ok) throw new StepRefused(again);
  const second = dataOf(again, "materialize re-run");

  // Every task is an issue exactly once.
  const onGitHub = await run.planIssues();
  j.equal(
    onGitHub.map((i) => String(i.title)).sort(),
    tasks.map((t) => String(t.title)).sort(),
    "the two calls wrote every task once and nothing twice"
  );

  // Every edge is written, and by one call only.
  const edgesOf = (data: Json, list: string) =>
    arr(rec(data.dependencies, "dependencies")[list], `${list} edges`).map((e) => rec(e, "edge"));
  const wroteFirst = edgesOf(firstData, "created");
  const wroteAgain = edgesOf(second, "created");
  j.equal(edgesOf(second, "failed").length, 0, "the re-run left no edge unwritten");
  j.expect(
    !wroteAgain.some((e) =>
      wroteFirst.some((f) => edgeKey(f.task, f.blockedBy) === edgeKey(e.task, e.blockedBy))
    ),
    "no edge was written by both calls"
  );
  const standing = edgesOf(second, "skipped").filter((e) => e.reason === "edge already exists");
  const written = new Map<string, Json>();
  for (const e of [...wroteFirst, ...wroteAgain, ...standing]) {
    const key = edgeKey(e.task, e.blockedBy);
    if (!written.has(key)) written.set(key, e);
  }
  const titleOfTask = new Map(tasks.map((t) => [String(t.id), String(t.title)]));
  j.equal(
    [...written.keys()].sort(),
    tasks
      .flatMap((t) =>
        arr(t.dependencies, "dependencies").map((d) =>
          edgeKey(t.title, titleOfTask.get(String(rec(d, "dependency").id)))
        )
      )
      .sort(),
    "the two calls wrote every edge of the plan"
  );

  // The re-run found the milestones and sprints of the first call instead of making second ones.
  for (const [list, field] of [
    ["milestones", "number"],
    ["sprints", "id"],
  ] as const) {
    const reused = arr(second[list], list).map((x) => rec(x, list)[field]);
    j.expect(
      arr(firstData[list], list).every((x) => reused.includes(rec(x, list)[field])),
      `the re-run reuses the ${list} of the first call`
    );
  }

  const planned = new Map(
    arr(second.plan, "plan").map((p) => [String(rec(p, "plan entry").title), rec(p, "plan entry")])
  );
  return {
    ...second,
    issues: onGitHub.map((i) => ({
      id: i.id,
      number: i.number,
      title: i.title,
      phase: planned.get(String(i.title))?.phase,
      milestone: planned.get(String(i.title))?.phaseName,
    })),
    dependencies: { created: [...written.values()], skipped: [], failed: [] },
  };
}
