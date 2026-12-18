/**
 * AIResiliencePolicy - Composed resilience policy for AI service calls.
 *
 * Combines multiple resilience patterns in the correct order:
 * 1. Fallback (outer) - Catches all failures and provides fallback response
 * 2. Retry - Retries failed operations with exponential backoff
 * 3. Circuit Breaker - Prevents cascading failures
 * 4. Timeout (inner) - Ensures operations complete within time limit
 *
 * The composition order matters: fallback catches retry failures,
 * retry wraps circuit breaker calls, circuit breaker wraps timeouts.
 */

import { APICallError } from "@ai-sdk/provider";
import {
  BrokenCircuitError,
  ExponentialBackoff,
  fallback,
  handleAll,
  handleWhen,
  retry,
  TaskCancelledError,
  TimeoutStrategy,
  timeout,
  wrap,
} from "cockatiel";
import { CliProviderError } from "../../services/ai/CliLanguageModel.js";
import { redactSecretPatterns } from "../logger/redaction.js";
import { CircuitBreakerService, type CircuitBreakerState } from "./CircuitBreakerService.js";

/**
 * Configuration options for AI resilience policy
 */
export interface AIResilienceConfig {
  /**
   * Maximum number of retry attempts.
   * Default: 3
   */
  maxRetries?: number;

  /**
   * Timeout in milliseconds for each operation.
   * Default: 30000 (30 seconds)
   */
  timeoutMs?: number;

  /**
   * Time in milliseconds before circuit transitions from open to half-open.
   * Default: 30000 (30 seconds)
   */
  halfOpenAfterMs?: number;

  /**
   * Number of consecutive failures before circuit opens.
   * Default: 5
   */
  consecutiveFailures?: number;
}

/**
 * Result returned when AI service is degraded/unavailable
 */
export interface DegradedResult {
  /**
   * Indicates this is a degraded fallback response
   */
  degraded: true;

  /**
   * Human-readable message about the degradation
   */
  message: string;
}

/** Breaker key used when the caller does not name a provider. */
const DEFAULT_BREAKER_KEY = "default";

/**
 * Whether a repeat can succeed. A provider 4xx (bad key, bad request, context
 * length), an open circuit and an error that declares `retryable: false` (a CLI
 * that is logged out, a sampling client that cannot sample) fail identically
 * on every attempt, so retrying only multiplies paid calls and latency.
 */
function isRetryable(error: unknown): boolean {
  if (error instanceof BrokenCircuitError) return false;
  if ((error as { retryable?: unknown } | null)?.retryable === false) return false;
  if (APICallError.isInstance(error)) return error.isRetryable;
  return true;
}

/**
 * Whether a failure says the provider is unhealthy. A request-specific failure (a
 * `retryable: false` error, a provider 4xx other than auth or rate limit) would fail
 * the same way for any caller, so it must not open the process-wide breaker. 401/403
 * stay counted: a bad key affects every caller and drives failover.
 */
function countsTowardBreaker(error: unknown): boolean {
  // A CLI that is missing, logged out, out of quota or timing out is down for every caller,
  // even though repeating the call is pointless (`retryable: false`).
  if (error instanceof CliProviderError) return true;
  if ((error as { retryable?: unknown } | null)?.retryable === false) return false;
  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      return status === 401 || status === 403 || status === 429;
    }
  }
  return true;
}

const STATE_SEVERITY: Record<CircuitBreakerState, number> = { closed: 0, "half-open": 1, open: 2 };

/**
 * Default configuration values
 */
const DEFAULT_CONFIG: Required<AIResilienceConfig> = {
  maxRetries: 3,
  timeoutMs: 30000,
  halfOpenAfterMs: 30000,
  consecutiveFailures: 5,
};

/**
 * AIResiliencePolicy provides fault-tolerant execution for AI service calls.
 *
 * Wraps operations with:
 * - Timeout: Ensures operations don't hang indefinitely
 * - Circuit Breaker: Prevents repeated calls to failing services
 * - Retry: Automatically retries transient failures
 * - Fallback: Provides graceful degradation when all else fails
 *
 * @example
 * ```typescript
 * const policy = new AIResiliencePolicy({ maxRetries: 2, timeoutMs: 5000 });
 *
 * const result = await policy.execute(
 *   () => aiService.generateText(prompt),
 *   () => ({ degraded: true, message: 'AI unavailable, using cached response' })
 * );
 *
 * if ('degraded' in result) {
 *   console.log('Fallback used:', result.message);
 * } else {
 *   console.log('AI response:', result);
 * }
 * ```
 */
export class AIResiliencePolicy {
  /** One breaker per provider: an outage of one must not block the others. */
  private readonly circuitBreakers = new Map<string, CircuitBreakerService>();
  private readonly config: Required<AIResilienceConfig>;
  private readonly timeoutPolicy: ReturnType<typeof timeout>;
  private readonly retryPolicy: ReturnType<typeof retry>;

  /**
   * Creates a new AIResiliencePolicy.
   *
   * @param config - Optional configuration for resilience behavior
   */
  constructor(config?: AIResilienceConfig) {
    this.config = { ...DEFAULT_CONFIG, ...config };

    // Create timeout policy (Cooperative strategy to allow graceful cancellation)
    this.timeoutPolicy = timeout(this.config.timeoutMs, TimeoutStrategy.Cooperative);

    // Create retry policy with exponential backoff
    this.retryPolicy = retry(handleWhen(isRetryable), {
      maxAttempts: this.config.maxRetries,
      backoff: new ExponentialBackoff(),
    });

    process.stderr.write(
      `[AIResiliencePolicy] Initialized with: maxRetries=${this.config.maxRetries}, ` +
        `timeoutMs=${this.config.timeoutMs}, consecutiveFailures=${this.config.consecutiveFailures}\n`
    );
  }

  /**
   * Execute an operation with full resilience protection.
   *
   * The operation is wrapped with (from outer to inner):
   * 1. Fallback - catches all failures
   * 2. Retry - retries with exponential backoff
   * 3. Circuit Breaker - prevents cascading failures
   * 4. Timeout - ensures timely completion
   *
   * @param operation - The async operation to execute; receives the attempt's
   *   timeout signal, which it should honour so a timed-out attempt stops
   * @param fallbackFn - Optional function to provide fallback response
   * @param breakerKey - Circuit breaker to use (one per provider)
   * @returns The operation result, or a DegradedResult if fallback is used
   */
  async execute<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    fallbackFn?: () => T | DegradedResult,
    breakerKey: string = DEFAULT_BREAKER_KEY
  ): Promise<T | DegradedResult> {
    // Default fallback
    const defaultFallback = (): DegradedResult => ({
      degraded: true,
      message: "AI service unavailable",
    });

    // Create fallback policy
    const fallbackPolicy = fallback(handleAll, () => {
      const result = fallbackFn?.() ?? defaultFallback();
      const isDegraded = result !== null && typeof result === "object" && "degraded" in result;
      process.stderr.write(
        `[AIResiliencePolicy] Fallback triggered: ${redactSecretPatterns(
          isDegraded ? (result as DegradedResult).message : "custom fallback"
        )}\n`
      );
      return result;
    });

    // Compose policies: fallback(retry(circuitBreaker(timeout(operation))))
    // Using wrap() to compose in correct order
    const wrappedPolicy = wrap(fallbackPolicy, this.retryPolicy);

    // Execute with composed policy, circuit breaker, and timeout
    return wrappedPolicy.execute(() => this.attempt(operation, breakerKey));
  }

  /**
   * Execute an operation with retry + circuit breaker + timeout but NO fallback.
   *
   * Unlike {@link execute}, this throws on failure instead of returning a
   * DegradedResult. Designed for the metering middleware where the caller's
   * existing try/catch provides the fallback.
   */
  async executeRaw<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    breakerKey: string = DEFAULT_BREAKER_KEY
  ): Promise<T> {
    return this.retryPolicy.execute(() => this.attempt(operation, breakerKey));
  }

  /** One attempt: breaker(timeout(operation)), with the timeout signal handed to the operation. */
  private attempt<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    breakerKey: string
  ): Promise<T> {
    return this.breaker(breakerKey).execute(() =>
      this.timeoutPolicy.execute(async ({ signal }) => {
        if (signal.aborted) {
          throw new TaskCancelledError("Operation timed out");
        }
        return operation(signal);
      })
    );
  }

  private breaker(key: string): CircuitBreakerService {
    let breaker = this.circuitBreakers.get(key);
    if (!breaker) {
      breaker = new CircuitBreakerService(`AI:${key}`, {
        halfOpenAfter: this.config.halfOpenAfterMs,
        consecutiveFailures: this.config.consecutiveFailures,
        shouldCount: countsTowardBreaker,
      });
      this.circuitBreakers.set(key, breaker);
    }
    return breaker;
  }

  /**
   * Circuit state of one breaker, or the worst state across all of them when no
   * key is given (open > half-open > closed). A breaker nobody has used is closed.
   */
  getCircuitState(breakerKey?: string): CircuitBreakerState {
    if (breakerKey !== undefined) {
      return this.circuitBreakers.get(breakerKey)?.getState() ?? "closed";
    }
    let worst: CircuitBreakerState = "closed";
    for (const breaker of this.circuitBreakers.values()) {
      const state = breaker.getState();
      if (STATE_SEVERITY[state] > STATE_SEVERITY[worst]) worst = state;
    }
    return worst;
  }

  /**
   * Whether a breaker is currently open (blocking requests); with no key,
   * whether any is.
   */
  isCircuitOpen(breakerKey?: string): boolean {
    return this.getCircuitState(breakerKey) === "open";
  }

  /**
   * Get the current configuration.
   *
   * @returns The resolved configuration with defaults applied
   */
  getConfig(): Readonly<Required<AIResilienceConfig>> {
    return this.config;
  }
}

/**
 * Create an AIResiliencePolicy instance.
 *
 * Factory function for convenient instantiation.
 *
 * @param config - Optional configuration
 * @returns A new AIResiliencePolicy instance
 *
 * @example
 * ```typescript
 * const policy = createAIResiliencePolicy({ maxRetries: 2 });
 * const result = await policy.execute(() => aiService.call());
 * ```
 */
export function createAIResiliencePolicy(config?: AIResilienceConfig): AIResiliencePolicy {
  return new AIResiliencePolicy(config);
}
