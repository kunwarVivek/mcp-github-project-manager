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
  /** Identifies the hourly window (GitHub's reset timestamp); a change means the window rolled. */
  resetAt?: string;
}

export interface DomainPoints {
  before: number;
  after: number;
  /** Points spent, counting across a window reset (see RateBudget). */
  used: number;
  /** The hourly window reset while this unit ran: `used` is a lower bound. */
  windowRolled?: boolean;
}

/** Spent points and window resets seen since the budget was created. */
export interface BudgetUsage {
  used: number;
  windowsRolled: number;
}

/** What a journey is assumed to cost when it declares no estimate (journeys were never measured). */
export const DEFAULT_JOURNEY_ESTIMATE = 60;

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
 *
 * Usage is accumulated over successive readings. When the hourly window resets
 * (the reset timestamp changes, or `remaining` goes UP) the points spent so far
 * in the new window are added instead of a negative difference being clamped to
 * zero, and the unit that saw it is flagged `windowRolled`.
 */
export class RateBudget {
  private readonly client: SeedClient;
  private readonly points = new Map<string, DomainPoints>();
  private readonly marks = new Map<string, BudgetUsage>();
  private ghAvailable: boolean | undefined;
  private last: BudgetReading | undefined;
  private consumed = 0;
  private rolled = 0;

  constructor(client: SeedClient) {
    this.client = client.scoped("budget");
  }

  async read(): Promise<BudgetReading> {
    const reading = (await this.readViaGh()) ?? (await this.readViaProduct());
    this.observe(reading);
    return reading;
  }

  /** Points spent and windows rolled since this budget was created. */
  get usage(): BudgetUsage {
    return { used: this.consumed, windowsRolled: this.rolled };
  }

  private observe(reading: BudgetReading): void {
    const previous = this.last;
    this.last = reading;
    if (!previous) return;
    const resetChanged =
      previous.resetAt !== undefined &&
      reading.resetAt !== undefined &&
      previous.resetAt !== reading.resetAt;
    if (resetChanged || reading.remaining > previous.remaining) {
      this.rolled += 1;
      this.consumed += Math.max(0, reading.limit - reading.remaining);
    } else {
      this.consumed += previous.remaining - reading.remaining;
    }
  }

  async remaining(): Promise<number> {
    return (await this.read()).remaining;
  }

  /** Abort the domain (throws) when remaining < estimate + reserve. */
  async guard(domain: string, estimatePoints: number): Promise<number> {
    const remaining = await this.remaining();
    const needed = estimatePoints + RESERVE_POINTS;
    if (remaining < needed) throw new BudgetAbortError(domain, remaining, needed);
    this.marks.set(domain, this.usage);
    return remaining;
  }

  /**
   * Record the points a unit (domain or journey) used. `guard` marked its start;
   * the spend is measured from the accumulated readings, so a window reset in
   * between shows up as `windowRolled` instead of as zero.
   */
  record(domain: string, before: number, after: number): DomainPoints {
    const mark = this.marks.get(domain);
    const entry: DomainPoints = mark
      ? {
          before,
          after,
          used: this.consumed - mark.used,
          windowRolled: this.rolled > mark.windowsRolled,
        }
      : { before, after, used: Math.max(0, before - after) };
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
    const reset = rate.resetAt ?? rate.reset;
    return {
      remaining: rate.remaining,
      limit: rate.limit,
      source: "product-health",
      resetAt: typeof reset === "string" || typeof reset === "number" ? String(reset) : undefined,
    };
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
      return {
        remaining: graphql.remaining,
        limit: graphql.limit,
        source: "gh-graphql",
        resetAt: typeof graphql.reset === "number" ? String(graphql.reset) : undefined,
      };
    } catch {
      // gh missing, unauthenticated, or the token is invalid: use the product.
      this.ghAvailable = false;
      return undefined;
    }
  }
}
