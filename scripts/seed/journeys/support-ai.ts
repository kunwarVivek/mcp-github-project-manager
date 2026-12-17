import type { FakeLlmStats, RecordedRequest } from "../fake-llm/server";
import { aiModeInUse, fakeLlmOrigin } from "../runtime/ai-mode";
import type { Json } from "../runtime/client";
import type { SeedContext } from "../runtime/context";
import type { JourneyRunner } from "../runtime/journey";
import { need } from "../state";
import { act, arr, dataOf, entity, int, listAll, type Outcome, outcome, rec, str } from "./support";

/**
 * Helpers of the AI journeys: the mode they run in, calls that wait for a
 * model, the checks every model-backed answer must pass, and a window onto the
 * fake LLM (what it was asked, what it billed).
 */

/** A model call can take a CLI minutes; the SDK default of 60 s would cut it off. */
export const AI_CALL_TIMEOUT_MS = 240_000;

/** Exact expectations (counts, the stub's invented labels, billed tokens) hold only against the fake LLM. */
export function isFakeMode(): boolean {
  return aiModeInUse() === "fake";
}

/**
 * Records the `ai-off` skip and returns true when the run has no model. The
 * journey returns right after: a journey whose every step is skipped is an
 * excluded skip, never a failure.
 */
export function skipWithoutAi(j: JourneyRunner, what: string): boolean {
  if (aiModeInUse() !== "off") return false;
  j.skip(what, "ai-off");
  return true;
}

/** A model-backed write or read that answers an ActionOutcome; waits for the model. */
export async function aiAct(
  ctx: SeedContext,
  tool: string,
  args: Record<string, unknown>
): Promise<Outcome> {
  const result = outcome(await ctx.client.invoke(tool, args, { timeoutMs: AI_CALL_TIMEOUT_MS }));
  if (!result.ok) {
    throw new Error(
      `${tool}/${String(args.action)} was refused [${result.code}]: ${result.message.slice(0, 400)}` +
        (result.failures.length > 0
          ? ` (failures: ${result.failures.map((f) => `${f.target}: ${f.reason}`).join("; ")})`
          : "")
    );
  }
  return result;
}

/** A model-backed read that answers the analysis itself (with `meta`), not an outcome. */
export async function aiRead(
  ctx: SeedContext,
  tool: string,
  args: Record<string, unknown>
): Promise<Json> {
  const { data } = await ctx.client.call(tool, args, { timeoutMs: AI_CALL_TIMEOUT_MS });
  return rec(data, `${tool}/${String(args.action)}`);
}

/**
 * What a model-backed call answers where no model is configured: a typed refusal (stable code), or a
 * report whose `meta` says it is degraded and why. Never a silent success without that flag.
 */
export interface NoModelAnswer {
  refusedWith?: string;
  degradedReason?: string;
}

export async function aiWithoutModel(
  ctx: SeedContext,
  tool: string,
  args: Record<string, unknown>
): Promise<NoModelAnswer> {
  const reply = await ctx.client.invoke(tool, args, { timeoutMs: AI_CALL_TIMEOUT_MS });
  if (reply.isError) {
    const refused = outcome(reply);
    if (refused.ok || !refused.code) {
      throw new Error(`${tool}/${String(args.action)}: an error result must carry a stable code`);
    }
    return { refusedWith: refused.code };
  }
  const meta = metaOf(reply.body, `${tool}/${String(args.action)}`);
  if (!meta.degraded) {
    throw new Error(
      `${tool}/${String(args.action)} without a model answered as if a model had: meta.degraded is not true`
    );
  }
  return { degradedReason: meta.degradedReason ?? "" };
}

export interface UsedMeta {
  inputTokens: number;
  outputTokens: number;
  model: string;
  provider: string;
  degraded: boolean;
  degradedReason?: string;
  groundedOn: Json[];
}

/** The grounded-AI `meta` every analysis carries, parsed; a missing or malformed one fails. */
export function metaOf(data: unknown, what: string): UsedMeta {
  const meta = rec(rec(data, what).meta, `${what}.meta`);
  const usage = rec(meta.usage, `${what}.meta.usage`);
  const reason = typeof meta.degradedReason === "string" ? meta.degradedReason : undefined;
  return {
    inputTokens: int(usage.inputTokens, `${what} usage.inputTokens`),
    outputTokens: int(usage.outputTokens, `${what} usage.outputTokens`),
    model: typeof meta.model === "string" ? meta.model : "",
    provider: typeof meta.provider === "string" ? meta.provider : "",
    degraded: meta.degraded === true,
    ...(reason ? { degradedReason: reason } : {}),
    groundedOn: arr(meta.groundedOn, `${what}.meta.groundedOn`).map((g, i) =>
      rec(g, `${what}.meta.groundedOn[${i}]`)
    ),
  };
}

/**
 * A model answered: not degraded, named, and its token usage metered. The
 * answer of a model is what the AI tier exists to prove, so a heuristic stand-in
 * (`degraded`) is a failure here.
 */
export function expectModelAnswered(j: JourneyRunner, data: unknown, what: string): UsedMeta {
  const meta = metaOf(data, what);
  j.expect(
    !meta.degraded,
    `${what}: a model should have answered, but the result is degraded (${meta.degradedReason ?? "no reason given"})`
  );
  j.expect(meta.model !== "", `${what}: meta.model names the model that answered`);
  j.expect(meta.provider !== "", `${what}: meta.provider names the provider`);
  j.expect(
    meta.inputTokens > 0 && meta.outputTokens > 0,
    `${what}: token usage is metered (input ${meta.inputTokens}, output ${meta.outputTokens})`
  );
  return meta;
}

// ---------------------------------------------------------------------------
// The fake LLM, as the journeys see it
// ---------------------------------------------------------------------------

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fake LLM ${url} answered ${res.status}`);
  return res.json();
}

function origin(): string {
  const url = fakeLlmOrigin();
  if (!url) throw new Error("SEED_AI=fake but no fake LLM address is known");
  return url;
}

export async function fakeStats(): Promise<FakeLlmStats> {
  return (await getJson(`${origin()}/__stats`)) as FakeLlmStats;
}

/** The prompts the fake LLM received after request number `since`; `next` is the cursor for the next call. */
export async function fakeRequestsSince(
  since: number
): Promise<{ next: number; requests: RecordedRequest[] }> {
  return (await getJson(`${origin()}/__requests?since=${since}`)) as {
    next: number;
    requests: RecordedRequest[];
  };
}

/** Cursor at "now": requests after it are the ones the next product call causes. */
export async function fakeCursor(): Promise<number> {
  return (await fakeRequestsSince(Number.MAX_SAFE_INTEGER)).next;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Names of the repository's labels, as the product lists them. */
export async function repoLabelNames(ctx: SeedContext): Promise<string[]> {
  const { items } = await listAll(ctx, "manage_labels", { action: "list", limit: 100 });
  return items.map((l, i) => str(l.name, `label ${i} name`));
}

/**
 * An issue with exactly the text given (no footer, no tag in the title), labelled with the run
 * tag so cleanup and sweep find it. Text matters here: models and embeddings read it.
 */
export async function createTextIssue(
  ctx: SeedContext,
  journey: string,
  step: string,
  title: string,
  body: string,
  labels: string[] = []
): Promise<{ number: number; nodeId: string; title: string }> {
  const created = dataOf(
    await act(ctx, "manage_issues", {
      action: "create",
      title,
      description: body,
      labels: [need(ctx.shared, "labels.runTag"), ...labels],
      idempotencyKey: `seed-${ctx.runId}-${journey}-${step}`,
    }),
    `create ${step}`
  );
  const issue = {
    number: int(created.number, `${step} number`),
    nodeId: str(created.id, `${step} node id`),
    title: str(created.title, `${step} title`),
  };
  ctx.manifest.record({
    domain: `journey:${journey}`,
    kind: "issue",
    id: issue.nodeId,
    number: issue.number,
    nodeId: issue.nodeId,
    cleanup: {
      tool: "manage_issues",
      args: { action: "update", issueId: String(issue.number), status: "closed" },
    },
  });
  return issue;
}

/** Labels of one issue, read through the product. */
export async function issueLabels(ctx: SeedContext, number: number): Promise<string[]> {
  // `get` is a read: it answers the published issue entity, not an ActionOutcome.
  const issue = await entity(ctx, "manage_issues", { action: "get", issueId: String(number) });
  return arr(issue.labels, `issue #${number} labels`).map(String);
}

/** A dependency plan as `generate_tasks` returns it: ids unique, every dependency a plan id, no cycle. */
export function expectValidPlan(j: JourneyRunner, tasks: Json[], what: string): void {
  const ids = tasks.map((t, i) => str(t.id, `${what} task ${i} id`));
  j.equal(new Set(ids).size, ids.length, `${what}: task ids are unique`);
  const known = new Set(ids);
  const deps = new Map<string, string[]>();
  for (const [i, task] of tasks.entries()) {
    const id = ids[i] as string;
    const list = Array.isArray(task.dependencies)
      ? task.dependencies.map((d, n) =>
          str(rec(d, `${id} dependency ${n}`).id, `${id} dependency id`)
        )
      : [];
    for (const dep of list) {
      j.expect(
        known.has(dep),
        `${what}: ${id} depends on "${dep}", which is not a task of the plan`
      );
      j.expect(dep !== id, `${what}: ${id} depends on itself`);
    }
    deps.set(id, list);
  }
  // Kahn: a plan with a cycle cannot be fully ordered.
  const remaining = new Map([...deps].map(([id, list]) => [id, new Set(list)]));
  let progressed = true;
  while (remaining.size > 0 && progressed) {
    progressed = false;
    for (const [id, list] of remaining) {
      if (list.size === 0) {
        remaining.delete(id);
        for (const other of remaining.values()) other.delete(id);
        progressed = true;
      }
    }
  }
  j.expect(
    remaining.size === 0,
    `${what}: the plan has a dependency cycle among ${[...remaining.keys()].join(", ")}`
  );
}
