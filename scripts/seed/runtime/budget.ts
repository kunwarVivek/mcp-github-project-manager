import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isRecord, type SeedClient } from "./client";

const execFileAsync = promisify(execFile);

/** Points kept untouched so a failed run never leaves the token at zero. */
export const RESERVE_POINTS = 300;

export type BudgetSource = "gh-graphql" | "product-health";

export interface BudgetReading {
  remaining: number;
  limit: number;
  source: BudgetSource;
}

export interface DomainPoints {
  before: number;
  after: number;
  used: number;
}

/** Thrown by guard(); the DAG marks the domain failed without running it. */
export class BudgetAbortError extends Error {
  constructor(domain: string, remaining: number, needed: number) {
    super(
      `domain "${domain}" aborted: ${remaining} rate-limit points remaining, needs ${needed} (estimate + ${RESERVE_POINTS} reserve)`
    );
    this.name = "BudgetAbortError";
  }
}

/**
 * Rate-limit accounting. PRODUCT GAP: the product's only rate-limit signal is
 * `system/health_check` -> services.github.rateLimit, which is the REST core
 * bucket; the seed budget is in GraphQL points, which no product action
 * reports. The GraphQL bucket is therefore read with `gh api rate_limit`
 * when the gh CLI is present (authenticated as GITHUB_TOKEN when set), and
 * only otherwise falls back to the product's REST figure.
 */
export class RateBudget {
  private readonly client: SeedClient;
  private readonly points = new Map<string, DomainPoints>();
  private ghAvailable: boolean | undefined;

  constructor(client: SeedClient) {
    this.client = client.scoped("budget");
  }

  async read(): Promise<BudgetReading> {
    const viaGh = await this.readViaGh();
    if (viaGh) return viaGh;
    return this.readViaProduct();
  }

  async remaining(): Promise<number> {
    return (await this.read()).remaining;
  }

  /** Abort the domain (throws) when remaining < estimate + reserve. */
  async guard(domain: string, estimatePoints: number): Promise<number> {
    const remaining = await this.remaining();
    const needed = estimatePoints + RESERVE_POINTS;
    if (remaining < needed) throw new BudgetAbortError(domain, remaining, needed);
    return remaining;
  }

  /** Record points used by a domain from before/after readings. */
  record(domain: string, before: number, after: number): DomainPoints {
    const entry = { before, after, used: Math.max(0, before - after) };
    this.points.set(domain, entry);
    return entry;
  }

  pointsFor(domain: string): DomainPoints | undefined {
    return this.points.get(domain);
  }

  private async readViaProduct(): Promise<BudgetReading> {
    const { data } = await this.client.call("system", { action: "health_check" });
    const github = isRecord(data) && isRecord(data.services) ? data.services.github : undefined;
    const rate = isRecord(github) && isRecord(github.rateLimit) ? github.rateLimit : undefined;
    if (!rate || typeof rate.remaining !== "number" || typeof rate.limit !== "number") {
      throw new Error("system/health_check reported no GitHub rate limit (is auth configured?)");
    }
    return { remaining: rate.remaining, limit: rate.limit, source: "product-health" };
  }

  private async readViaGh(): Promise<BudgetReading | undefined> {
    if (this.ghAvailable === false) return undefined;
    try {
      const token = process.env.GITHUB_TOKEN;
      const { stdout } = await execFileAsync("gh", ["api", "rate_limit"], {
        env: token ? { ...process.env, GH_TOKEN: token } : process.env,
        timeout: 15_000,
      });
      const parsed: unknown = JSON.parse(stdout);
      const resources = isRecord(parsed) ? parsed.resources : undefined;
      const graphql = isRecord(resources) ? resources.graphql : undefined;
      if (
        !isRecord(graphql) ||
        typeof graphql.remaining !== "number" ||
        typeof graphql.limit !== "number"
      ) {
        this.ghAvailable = false;
        return undefined;
      }
      this.ghAvailable = true;
      return { remaining: graphql.remaining, limit: graphql.limit, source: "gh-graphql" };
    } catch {
      // gh missing, unauthenticated, or the token is invalid: use the product.
      this.ghAvailable = false;
      return undefined;
    }
  }
}
