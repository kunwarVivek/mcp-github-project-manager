import { logTo, type SeedContext, type Tier } from "./context";

export interface SeedDomain {
  name: string;
  dependsOn: string[];
  tiers: Tier[];
  estimatePoints: { smoke: number; full: number };
  run(ctx: SeedContext): Promise<void>;
}

export function defineDomain(domain: SeedDomain): SeedDomain {
  return domain;
}

export type DomainStatus = "passed" | "failed" | "skipped";

export interface DomainResult {
  name: string;
  status: DomainStatus;
  ms: number;
  wave: number;
  /** GraphQL points consumed; approximate when domains overlap in a wave. */
  points?: number;
  /** The estimate the budget guard held the domain to, and whether it spent more (a stale estimate; flagged, not a failure). */
  estimate?: number;
  overEstimate?: boolean;
  error?: string;
  /** Why a domain was skipped. */
  reason?: string;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Run domains in parallel waves: every domain whose dependencies all passed
 * runs concurrently (fan-out); the wave is joined before the next starts
 * (fan-in). A failed or skipped dependency skips its dependents.
 */
export async function runDag(
  ctx: SeedContext,
  domains: readonly SeedDomain[],
  options: { onResult?: (result: DomainResult) => void } = {}
): Promise<DomainResult[]> {
  const byName = new Map(domains.map((d) => [d.name, d]));
  const results = new Map<string, DomainResult>();
  const order: string[] = [];
  const pending = new Set(byName.keys());
  let wave = 0;

  const record = (result: DomainResult): void => {
    results.set(result.name, result);
    order.push(result.name);
    pending.delete(result.name);
    options.onResult?.(result);
  };

  while (pending.size > 0) {
    // Resolve skips first: a dependency that is unselected or did not pass.
    for (const name of [...pending]) {
      const domain = byName.get(name);
      if (!domain) continue;
      const blocked = domain.dependsOn.find((dep) => {
        const done = results.get(dep);
        return !byName.has(dep) || (done !== undefined && done.status !== "passed");
      });
      if (blocked === undefined) continue;
      const reason = byName.has(blocked)
        ? `dependency "${blocked}" ${results.get(blocked)?.status}`
        : `dependency "${blocked}" is not selected`;
      logTo(name)(`skipped: ${reason}`);
      record({ name, status: "skipped", ms: 0, wave, reason });
    }

    const ready = [...pending].filter((name) =>
      (byName.get(name)?.dependsOn ?? []).every((dep) => results.get(dep)?.status === "passed")
    );
    if (ready.length === 0) {
      if (pending.size > 0) {
        throw new Error(`dependency cycle among domains: ${[...pending].join(", ")}`);
      }
      break;
    }

    wave += 1;
    await Promise.all(
      ready.map(async (name) => {
        const domain = byName.get(name);
        if (!domain) return;
        record(await runOne(ctx, domain, wave));
      })
    );
  }

  return order.flatMap((name) => {
    const result = results.get(name);
    return result ? [result] : [];
  });
}

async function runOne(ctx: SeedContext, domain: SeedDomain, wave: number): Promise<DomainResult> {
  const started = Date.now();
  const scoped: SeedContext = {
    ...ctx,
    client: ctx.client.scoped(domain.name),
    log: logTo(domain.name),
  };
  scoped.log("start");
  try {
    const before = await ctx.budget.guard(domain.name, domain.estimatePoints[ctx.tier]);
    await domain.run(scoped);
    const after = await ctx.budget.remaining();
    const points = ctx.budget.record(domain.name, before, after).used;
    const estimate = domain.estimatePoints[ctx.tier];
    const overEstimate = points > estimate;
    scoped.log(
      `passed (${points} points${overEstimate ? `, above its estimate of ${estimate}` : ""})`
    );
    return {
      name: domain.name,
      status: "passed",
      ms: Date.now() - started,
      wave,
      points,
      estimate,
      ...(overEstimate ? { overEstimate: true } : {}),
    };
  } catch (error) {
    scoped.log(`FAILED: ${message(error)}`);
    return {
      name: domain.name,
      status: "failed",
      ms: Date.now() - started,
      wave,
      error: message(error),
    };
  }
}
