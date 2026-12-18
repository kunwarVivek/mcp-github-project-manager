import { z } from "zod";
import { GitHubErrorHandler } from "./GitHubErrorHandler";
import { type RateLimitKind, RateLimitManager } from "./RateLimitManager";
import type { GitHubError, OctokitInstance } from "./types";

const MAX_ATTEMPTS = 3;
/** A network failure gets one quick retry (it may be a blip), never the full backoff. */
const UNREACHABLE_RETRY_DELAY_MS = 500;
/** After a failed retry, calls fail at once for this long instead of each retrying again. */
const UNREACHABLE_FAST_FAIL_MS = 30_000;

/** How `run` may replay a failed operation. */
export interface RunOptions {
  /** Replaying the operation after an ambiguous failure (5xx, reset) is harmless. */
  idempotent: boolean;
  /** Rate-limit points the call costs; default 1. */
  cost?: number;
}

/** The `rateLimit { remaining resetAt }` selection GraphQL queries may include. */
const GraphQLResultRateLimit = z.object({
  rateLimit: z.object({ remaining: z.number(), resetAt: z.string() }),
});

/**
 * The one throttle/retry path for every GitHub call (REST and GraphQL, from the
 * factory and from repositories): gate on the shared `RateLimitManager` budget,
 * run the operation, retry retryable failures with GitHub-aware backoff, and
 * convert terminal failures to structured errors.
 */
export class GitHubRequestExecutor {
  private static readonly byOctokit = new WeakMap<object, GitHubRequestExecutor>();

  private readonly errorHandler = new GitHubErrorHandler();
  private unreachableUntil = 0;

  constructor(readonly rateLimiter: RateLimitManager = new RateLimitManager()) {}

  /**
   * The executor shared by everything built on `octokit`, created on first use
   * and wired to observe that instance's response headers. Sharing it is what
   * makes the repositories of one factory draw on a single rate-limit budget.
   * A caller-supplied `rateLimiter` lets several Octokits of one credential share a budget.
   */
  static for(octokit: OctokitInstance, rateLimiter?: RateLimitManager): GitHubRequestExecutor {
    let executor = GitHubRequestExecutor.byOctokit.get(octokit);
    if (!executor) {
      executor = new GitHubRequestExecutor(rateLimiter);
      // Test doubles may not expose Octokit's hook collection; they have no headers to learn from.
      if (typeof octokit.hook?.after === "function") executor.rateLimiter.observe(octokit);
      GitHubRequestExecutor.byOctokit.set(octokit, executor);
    }
    return executor;
  }

  /**
   * Run `operation` against the `kind` budget, retrying retryable failures.
   * `idempotent` is the caller's promise that replaying the operation is harmless
   * (reads, PUT-style sets). A write that is not idempotent is retried only when
   * it provably never reached GitHub, so a 5xx or reset after a server-side commit
   * cannot create the same issue, comment or release twice.
   */
  async run<T>(
    kind: RateLimitKind,
    operation: () => Promise<T>,
    context: string,
    { idempotent, cost = 1 }: RunOptions
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      // Outside the try: a budget exhaustion is final, never retried.
      await this.rateLimiter.acquire(kind, cost);
      try {
        const result = await operation();
        this.unreachableUntil = 0;
        return result;
      } catch (error) {
        // GitHub was never reached: total time spent must stay far below a client's
        // request timeout, so retry once, and not at all while it is known down.
        const unreachable = this.errorHandler.unreachableCodeOf(error) !== undefined;
        const knownDown = unreachable && Date.now() < this.unreachableUntil;
        const isLastAttempt = unreachable ? attempt >= 1 || knownDown : attempt >= MAX_ATTEMPTS - 1;
        if (unreachable && isLastAttempt) {
          this.unreachableUntil = Date.now() + UNREACHABLE_FAST_FAIL_MS;
        }
        const headers = (error as GitHubError).response?.headers ?? {};
        // A rate-limit window longer than a retry is worth sleeping is reported, not retried.
        const rateLimited = this.errorHandler.isRateLimited(error);
        const rateLimitedTooLong =
          rateLimited &&
          this.errorHandler.uncappedRetryDelay(headers, true) > this.errorHandler.maxRetryDelayMs;
        if (
          !this.errorHandler.isRetryableError(error, idempotent) ||
          isLastAttempt ||
          rateLimitedTooLong
        ) {
          throw this.errorHandler.handleError(
            error,
            isLastAttempt && attempt > 0 ? `${context} (max retries exceeded)` : context,
            idempotent
          );
        }
        if (unreachable) {
          await new Promise((resolve) => setTimeout(resolve, UNREACHABLE_RETRY_DELAY_MS));
          continue;
        }
        await new Promise((resolve) =>
          setTimeout(resolve, this.errorHandler.calculateRetryDelay(headers, rateLimited))
        );
      }
    }
  }

  /**
   * Run a GraphQL document through `run`, folding any `rateLimit` field into the
   * budget. A `mutation` document is never replayed after an ambiguous failure.
   */
  graphql<T>(
    octokit: OctokitInstance,
    query: string,
    variables: Record<string, unknown>,
    context: string
  ): Promise<T> {
    return this.run(
      "graphql",
      async () => {
        const result = await octokit.graphql<T>(query, variables);
        const rateLimit = GraphQLResultRateLimit.safeParse(result);
        if (rateLimit.success) this.rateLimiter.recordGraphQLRateLimit(rateLimit.data.rateLimit);
        return result;
      },
      context,
      { idempotent: !/^\s*(?:#[^\n]*\n\s*)*mutation\b/.test(query) }
    );
  }
}
