import { logTo, type SeedContext } from "./context";
import { type JourneyResult, runJourney, type SeedJourney } from "./journey";

export const DEFAULT_CONCURRENCY = 3;

export interface LaneOptions {
  succeededDomains: ReadonlySet<string>;
  selectedDomains: ReadonlySet<string>;
  /** Journeys running at once (>= 1). */
  concurrency: number;
  /** Journeys that are already settled (e.g. `journey --journeys` keeps the recorded result of the rest). */
  settled?: ReadonlyMap<string, JourneyResult>;
  /** Called when a journey starts; the caller scopes the client and logs. */
  start?: (journey: SeedJourney) => SeedContext;
  /** Called with each journey's result as soon as it settles (a verdict line is logged first). */
  onResult?: (result: JourneyResult) => void;
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** `passed (N points)`, `FAILED: <first failure>` or `skipped: <why>`: the shape domains log. */
export function journeyVerdict(result: JourneyResult): string {
  if (result.status === "passed") return `passed (${result.points ?? 0} points)`;
  if (result.status === "skipped") return `skipped: ${result.reason ?? "no reason recorded"}`;
  const step = result.steps.find((s) => s.status === "failed");
  const why = step ? `${step.title}: ${step.error ?? "failed"}` : (result.reason ?? "failed");
  return `FAILED: ${oneLine(why)}`;
}

/** Parses `--concurrency` / SEED_CONCURRENCY; an absent value is the default. */
export function parseConcurrency(value: string | undefined): number {
  if (value === undefined || value === "") return DEFAULT_CONCURRENCY;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`invalid concurrency "${value}" (expected an integer >= 1)`);
  }
  return n;
}

/**
 * Runs journeys as lanes over a dependency DAG: a journey starts once every journey it
 * `dependsOn` has passed, up to `concurrency` at a time (fan-out); the report is returned in
 * registry order (fan-in). A `serial` journey starts only when nothing else is running and
 * nothing else runs beside it. Ready non-serial journeys are preferred, so serial ones run
 * when the lanes drain. A failed dependency skips its dependents (a failure); a dependency
 * left out on purpose excludes them.
 */
export async function runJourneyLanes(
  ctx: SeedContext,
  journeys: readonly SeedJourney[],
  options: LaneOptions
): Promise<JourneyResult[]> {
  const byName = new Map(journeys.map((j) => [j.name, j]));
  const results = new Map<string, JourneyResult>(options.settled ?? []);
  const pending = journeys.filter((j) => !results.has(j.name)).map((j) => j.name);
  const running = new Map<string, Promise<void>>();
  let serialRunning = false;

  for (const journey of journeys) {
    for (const dep of journey.dependsOn ?? []) {
      if (!byName.has(dep))
        throw new Error(`journey "${journey.name}" depends on unknown "${dep}"`);
    }
  }

  const settle = (result: JourneyResult): void => {
    results.set(result.name, result);
    logTo(result.name)(journeyVerdict(result));
    options.onResult?.(result);
  };

  const skipped = (journey: SeedJourney, reason: string, excluded: boolean): JourneyResult => ({
    name: journey.name,
    role: journey.role,
    status: "skipped",
    ms: 0,
    steps: [],
    reason,
    excluded,
    ...(journey.serial ? { serial: true } : {}),
  });

  /** Settles journeys whose dependency can never pass; returns true when any settled. */
  const settleBlocked = (): boolean => {
    let any = false;
    for (const name of [...pending]) {
      const journey = byName.get(name);
      if (!journey) continue;
      for (const dep of journey.dependsOn ?? []) {
        const done = results.get(dep);
        if (!done || done.status === "passed") continue;
        settle(
          skipped(
            journey,
            `dependency journey "${dep}" ${done.status}`,
            done.status === "skipped" && done.excluded === true
          )
        );
        pending.splice(pending.indexOf(name), 1);
        any = true;
        break;
      }
    }
    return any;
  };

  const launch = (journey: SeedJourney): void => {
    pending.splice(pending.indexOf(journey.name), 1);
    if (journey.serial) serialRunning = true;
    const lane = options.start?.(journey) ?? ctx;
    const task = runJourney(lane, journey, options)
      .then(settle)
      .finally(() => {
        running.delete(journey.name);
        if (journey.serial) serialRunning = false;
      });
    running.set(journey.name, task);
  };

  while (pending.length > 0 || running.size > 0) {
    while (settleBlocked()) {
      // settling can unblock further dependents
    }
    const ready = pending
      .map((name) => byName.get(name))
      .filter((j): j is SeedJourney => j !== undefined)
      .filter((j) => (j.dependsOn ?? []).every((dep) => results.get(dep)?.status === "passed"));

    let launched = false;
    if (!serialRunning) {
      for (const journey of ready) {
        if (journey.serial || running.size >= options.concurrency) continue;
        launch(journey);
        launched = true;
      }
      const serial = ready.find((j) => j.serial);
      if (serial && !launched && running.size === 0) {
        launch(serial);
        launched = true;
      }
    }

    if (running.size > 0) {
      await Promise.race(running.values());
    } else if (!launched && pending.length > 0) {
      throw new Error(`dependency cycle among journeys: ${pending.join(", ")}`);
    }
  }

  return journeys.flatMap((j) => {
    const result = results.get(j.name);
    return result ? [result] : [];
  });
}
