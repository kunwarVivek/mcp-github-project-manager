import { SeedToolError } from "./client";
import type { SeedContext, Tier } from "./context";

export type JourneyRole = "pm" | "em" | "orchestrator" | "worker" | "reviewer" | "admin";

export interface SeedJourney {
  name: string;
  role: JourneyRole;
  needsDomains: string[];
  tiers: Tier[];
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

export interface StepResult {
  title: string;
  status: "passed" | "failed";
  ms: number;
  error?: string;
  failingCall?: FailingCall;
}

export interface JourneyResult {
  name: string;
  role: JourneyRole;
  status: "passed" | "failed" | "skipped";
  ms: number;
  steps: StepResult[];
  reason?: string;
}

/** Thrown by j.expect/equal/atMost; the enclosing step records it and moves on. */
export class JourneyAssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JourneyAssertionError";
  }
}

export interface JourneyRunner {
  /** Runs fn as a named step. A failure is recorded and the journey continues. */
  step<T>(title: string, fn: () => Promise<T> | T): Promise<T | undefined>;
  expect(condition: unknown, message: string): asserts condition;
  equal<T>(actual: T, expected: T, message: string): void;
  atMost(n: number, max: number, message: string): void;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class Runner implements JourneyRunner {
  readonly steps: StepResult[] = [];

  async step<T>(title: string, fn: () => Promise<T> | T): Promise<T | undefined> {
    const started = Date.now();
    try {
      const value = await fn();
      this.steps.push({ title, status: "passed", ms: Date.now() - started });
      return value;
    } catch (error) {
      this.steps.push(failedStep(title, started, error));
      return undefined;
    }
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
}

export async function runJourney(
  ctx: SeedContext,
  journey: SeedJourney,
  options: JourneyRunOptions
): Promise<JourneyResult> {
  const base = { name: journey.name, role: journey.role };
  if (!journey.tiers.includes(ctx.tier)) {
    return {
      ...base,
      status: "skipped",
      ms: 0,
      steps: [],
      reason: `not part of tier "${ctx.tier}"`,
    };
  }
  const missing = journey.needsDomains.filter((d) => !options.succeededDomains.has(d));
  if (missing.length > 0) {
    return {
      ...base,
      status: "skipped",
      ms: 0,
      steps: [],
      reason: `domains not succeeded: ${missing.join(", ")}`,
    };
  }

  const started = Date.now();
  const runner = new Runner();
  try {
    await journey.run(ctx, runner);
  } catch (error) {
    runner.steps.push(failedStep("(journey body)", started, error));
  }
  const failed = runner.steps.some((s) => s.status === "failed");
  return {
    ...base,
    status: failed ? "failed" : "passed",
    ms: Date.now() - started,
    steps: runner.steps,
  };
}
