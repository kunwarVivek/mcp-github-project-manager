import {
  BudgetAbortError,
  DEFAULT_JOURNEY_ESTIMATE,
  type RateBudget,
  RESERVE_POINTS,
} from "./budget";
import { SeedToolError } from "./client";
import type { SeedContext, Tier } from "./context";

export type JourneyRole = "pm" | "em" | "orchestrator" | "worker" | "reviewer" | "admin";

export interface SeedJourney {
  name: string;
  role: JourneyRole;
  needsDomains: string[];
  /**
   * Journeys that must have passed before this one starts (a data dependency, e.g. one that
   * reads what another seeds). Independent journeys run concurrently; see runtime/lanes.ts.
   */
  dependsOn?: string[];
  /**
   * Runs alone: nothing else runs while it does. For a journey that changes global state other
   * lanes would observe (the team stale policy, a repo-wide sweep or an exact fleet-wide listing).
   */
  serial?: boolean;
  /** Needs a server process the seed spawned (it kills or restarts it); left out, not failed, over http. */
  stdioOnly?: boolean;
  tiers: Tier[];
  /** GraphQL points the journey is expected to spend (default 60); the budget guard refuses to start it below estimate + reserve. */
  estimatePoints?: number;
  run(ctx: SeedContext, j: JourneyRunner): Promise<void>;
}

export function defineJourney(journey: SeedJourney): SeedJourney {
  return journey;
}

export interface FailingCall {
  tool: string;
  action: string;
  code: string;
}

/** Why a step did not run on purpose; shown in report.md, counted neither green nor red. */
export type StepSkip = string;

export interface StepResult {
  title: string;
  /** `blocked`: not run because an earlier critical step failed. `skipped`: see `skipped`. */
  status: "passed" | "failed" | "blocked" | "skipped";
  ms: number;
  error?: string;
  failingCall?: FailingCall;
  skipped?: StepSkip;
}

/** A measurement a journey reports next to its verdict (latency, counts); shown in report.md. */
export interface JourneyMetric {
  name: string;
  value: number;
  unit?: string;
}

export interface JourneyResult {
  name: string;
  role: JourneyRole;
  status: "passed" | "failed" | "skipped";
  ms: number;
  steps: StepResult[];
  reason?: string;
  /** GraphQL points spent (approximate; a window reset makes it a lower bound). */
  points?: number;
  /** The estimate the budget guard held the journey to. */
  estimate?: number;
  /** The journey spent more than its estimate: the estimate is stale (flagged in report.md, not a failure). */
  overEstimate?: boolean;
  /** The journey ran alone (see SeedJourney.serial). */
  serial?: boolean;
  /** Measurements recorded with `j.metric`; reported, never a verdict by themselves. */
  metrics?: JourneyMetric[];
  /**
   * A skipped journey that was left out on purpose (tier, an unselected domain,
   * every step ai-off). Any other skip fails the run.
   */
  excluded?: boolean;
}

export interface StepOptions {
  /** On failure every later step of this journey is recorded `blocked` and not run. */
  critical?: boolean;
}

/** Thrown by j.expect/equal/atMost; the enclosing step records it and moves on. */
export class JourneyAssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JourneyAssertionError";
  }
}

export interface JourneyRunner {
  /**
   * Runs fn as a named step. A failure is recorded and the journey continues,
   * unless the step is `critical`: later steps are then `blocked`, not run.
   */
  step<T>(title: string, fn: () => Promise<T> | T, options?: StepOptions): Promise<T | undefined>;
  /** Records a step that does not apply in this mode (`ai-off`, or the concrete reason it cannot be produced); it counts neither green nor red. */
  skip(title: string, reason: StepSkip): void;
  expect(condition: unknown, message: string): asserts condition;
  equal<T>(actual: T, expected: T, message: string): void;
  atMost(n: number, max: number, message: string): void;
  /** Records a measurement for report.md; asserting a bound on it is the journey's own `j.atMost`. */
  metric(name: string, value: number, unit?: string): void;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Below this many remaining points a running journey stops: the token must never reach zero. */
export const FLOOR_POINTS = RESERVE_POINTS / 2;

class Runner implements JourneyRunner {
  readonly steps: StepResult[] = [];
  readonly metrics: JourneyMetric[] = [];
  private blockedBy: string | undefined;
  private exhausted: string | undefined;

  constructor(
    private readonly budget?: RateBudget,
    private readonly log: (message: string) => void = () => undefined
  ) {}

  /** The mid-run guard: stops the journey (later steps `blocked`) when the window is nearly spent. */
  private async floorBreached(): Promise<string | undefined> {
    if (this.exhausted !== undefined) return this.exhausted;
    if (!this.budget) return undefined;
    try {
      const remaining = await this.budget.remaining();
      if (remaining < FLOOR_POINTS) {
        this.exhausted = `rate-limit budget exhausted: ${remaining} points remaining (floor ${FLOOR_POINTS})`;
      }
    } catch {
      // No readable rate-limit signal: the journey runs unguarded, as before.
    }
    return this.exhausted;
  }

  async step<T>(
    title: string,
    fn: () => Promise<T> | T,
    options: StepOptions = {}
  ): Promise<T | undefined> {
    if (this.blockedBy !== undefined) {
      this.steps.push({
        title,
        status: "blocked",
        ms: 0,
        error: `not run: critical step "${this.blockedBy}" failed`,
      });
      return undefined;
    }
    const breach = await this.floorBreached();
    if (breach !== undefined) {
      this.steps.push({ title, status: "failed", ms: 0, error: `not run: ${breach}` });
      return undefined;
    }
    const started = Date.now();
    try {
      const value = await fn();
      this.steps.push({ title, status: "passed", ms: Date.now() - started });
      return value;
    } catch (error) {
      const failed = failedStep(title, started, error);
      this.steps.push(failed);
      this.log(`RED: ${failed.title}: ${(failed.error ?? "failed").replace(/\s+/g, " ").trim()}`);
      if (options.critical) this.blockedBy = title;
      return undefined;
    }
  }

  skip(title: string, reason: StepSkip): void {
    this.steps.push({ title, status: "skipped", ms: 0, skipped: reason });
  }

  expect(condition: unknown, message: string): asserts condition {
    if (!condition) throw new JourneyAssertionError(message);
  }

  equal<T>(actual: T, expected: T, message: string): void {
    if (!Object.is(actual, expected) && JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new JourneyAssertionError(
        `${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`
      );
    }
  }

  atMost(n: number, max: number, message: string): void {
    if (!(n <= max)) throw new JourneyAssertionError(`${message} (${n} > ${max})`);
  }

  metric(name: string, value: number, unit?: string): void {
    this.metrics.push({ name, value, ...(unit ? { unit } : {}) });
  }
}

function failedStep(title: string, started: number, error: unknown): StepResult {
  const result: StepResult = {
    title,
    status: "failed",
    ms: Date.now() - started,
    error: describe(error),
  };
  if (error instanceof SeedToolError) {
    result.failingCall = { tool: error.tool, action: error.action, code: error.code };
  }
  return result;
}

export interface JourneyRunOptions {
  succeededDomains: ReadonlySet<string>;
  /** Domains this run selected; a journey needing one that was not selected is excluded, not failed. */
  selectedDomains: ReadonlySet<string>;
}

export async function runJourney(
  ctx: SeedContext,
  journey: SeedJourney,
  options: JourneyRunOptions
): Promise<JourneyResult> {
  const base = {
    name: journey.name,
    role: journey.role,
    ...(journey.serial ? { serial: true } : {}),
  };
  if (!journey.tiers.includes(ctx.tier)) {
    return {
      ...base,
      status: "skipped",
      ms: 0,
      steps: [],
      reason: `not part of tier "${ctx.tier}"`,
      excluded: true,
    };
  }
  if (journey.stdioOnly && ctx.client.transport === "http") {
    return {
      ...base,
      status: "skipped",
      ms: 0,
      steps: [],
      reason: "needs a spawned server (stdio transport); the server is remote",
      excluded: true,
    };
  }
  const missing = journey.needsDomains.filter((d) => !options.succeededDomains.has(d));
  if (missing.length > 0) {
    const unselected = missing.filter((d) => !options.selectedDomains.has(d));
    return {
      ...base,
      status: "skipped",
      ms: 0,
      steps: [],
      reason:
        unselected.length > 0
          ? `domains not selected: ${unselected.join(", ")}`
          : `domains not succeeded: ${missing.join(", ")}`,
      excluded: unselected.length > 0,
    };
  }

  const started = Date.now();
  // A budget that cannot be read (no rate-limit signal) leaves the journey unguarded, not blocked.
  let before: number | undefined;
  try {
    before = await ctx.budget.guard(
      `journey:${journey.name}`,
      journey.estimatePoints ?? DEFAULT_JOURNEY_ESTIMATE
    );
  } catch (error) {
    if (error instanceof BudgetAbortError) {
      return { ...base, status: "failed", ms: 0, steps: [], reason: error.message };
    }
  }
  const estimate = journey.estimatePoints ?? DEFAULT_JOURNEY_ESTIMATE;
  const runner = new Runner(before === undefined ? undefined : ctx.budget, ctx.log);
  try {
    await journey.run(ctx, runner);
  } catch (error) {
    runner.steps.push(failedStep("(journey body)", started, error));
  }
  const ms = Date.now() - started;
  const steps = runner.steps;
  let points: number | undefined;
  if (before !== undefined) {
    const after = await ctx.budget.remaining().catch(() => before);
    points = ctx.budget.record(`journey:${journey.name}`, before, after).used;
  }
  const spend = {
    points,
    estimate,
    ...(points !== undefined && points > estimate ? { overEstimate: true } : {}),
    ...(runner.metrics.length > 0 ? { metrics: runner.metrics } : {}),
  };
  if (spend.overEstimate) {
    ctx.log(`${journey.name} spent ${points} points, above its estimate of ${estimate}`);
  }
  if (steps.some((s) => s.status === "failed")) {
    return { ...base, status: "failed", ms, steps, ...spend };
  }
  if (steps.length === 0) {
    return {
      ...base,
      status: "failed",
      ms,
      steps,
      ...spend,
      reason: "the journey recorded no steps, so it proved nothing",
    };
  }
  if (steps.every((s) => s.status === "skipped")) {
    const reasons = [...new Set(steps.map((s) => s.skipped))].join(", ");
    return {
      ...base,
      status: "skipped",
      ms,
      steps,
      ...spend,
      reason: `every step skipped (${reasons})`,
      excluded: true,
    };
  }
  return { ...base, status: "passed", ms, steps, ...spend };
}
