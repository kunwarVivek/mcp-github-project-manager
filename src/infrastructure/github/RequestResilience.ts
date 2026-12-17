import type { GitHubErrorHandler } from "./GitHubErrorHandler";
import type { OctokitInstance } from "./types";

/** Waits between pre-send replays: bounded so a connectivity blip never outlasts a client's request timeout. */
const DEFAULT_BACKOFF_MS: readonly number[] = [300, 900];

/** Default per-request deadline, well under the 60 s a typical MCP client waits. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

/** Network code of a request that hit its deadline (see `GitHubErrorHandler.unreachableCodes`). */
export const REQUEST_TIMEOUT_CODE = "GITHUB_REQUEST_TIMEOUT";

export interface RequestResilienceOptions {
  /** Deadline for one request including its pre-send replays; 0 disables it. */
  timeoutMs?: number;
  backoffMs?: readonly number[];
}

/**
 * Parse `GITHUB_REQUEST_TIMEOUT_MS`: a non-negative integer of milliseconds, 0
 * disabling the deadline; anything else falls back to the default.
 */
export function parseRequestTimeoutMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_REQUEST_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_REQUEST_TIMEOUT_MS;
}

/**
 * Two protections around every Octokit request (REST and GraphQL, including the
 * registry stores that call Octokit directly):
 *
 * - A deadline. Each attempt is aborted when the request's remaining budget runs
 *   out; the failure carries `REQUEST_TIMEOUT_CODE`, so it classifies like any
 *   network failure by idempotency (a read may be replayed and ends
 *   `GITHUB_UNREACHABLE`; a write ends `GITHUB_OUTCOME_UNKNOWN`) and is never
 *   "GitHub server error (500)". A hung connection can no longer hold a tool call
 *   until the client gives up.
 * - Replay of a failure that provably happened before the request was sent (DNS,
 *   refused/unroutable connect, connect timeout, unfinished TLS handshake), for
 *   every HTTP method, within that same budget. One that outlives the backoff or
 *   the budget becomes a typed `GITHUB_UNREACHABLE` refusal.
 *
 * Mid-flight failures and 5xx responses are not replayed here; the executor
 * decides those by idempotency.
 */
export function installRequestResilience(
  octokit: OctokitInstance,
  errorHandler: GitHubErrorHandler,
  {
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    backoffMs = DEFAULT_BACKOFF_MS,
  }: RequestResilienceOptions = {}
): void {
  octokit.hook.wrap("request", async (request, options) => {
    const started = Date.now();
    const callerSignal = options.request?.signal ?? undefined;
    for (let attempt = 0; ; attempt++) {
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs > 0) {
        const controller = new AbortController();
        timer = setTimeout(
          () => {
            timedOut = true;
            controller.abort();
          },
          Math.max(1, timeoutMs - (Date.now() - started))
        );
        // `request` is bound to this call's `options` object (arguments passed to it are
        // ignored), so replace `options.request` rather than mutate it: the inner object
        // is shared with every other call through Octokit's defaults.
        options.request = {
          ...options.request,
          signal: callerSignal
            ? AbortSignal.any([callerSignal, controller.signal])
            : controller.signal,
        };
      }
      try {
        return await request(options);
      } catch (error) {
        if (timedOut) {
          throw Object.assign(
            new Error(
              `GitHub request ${options.method} ${options.url} timed out after ${timeoutMs} ms`
            ),
            {
              code: REQUEST_TIMEOUT_CODE,
              request: { method: options.method, url: options.url },
              cause: error,
            }
          );
        }
        if (!errorHandler.isPreSend(error)) throw error;
        const delay = backoffMs[attempt];
        if (delay === undefined || (timeoutMs > 0 && Date.now() - started + delay >= timeoutMs)) {
          throw errorHandler.handleError(error, `${options.method} ${options.url}`, true);
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
      } finally {
        clearTimeout(timer);
      }
    }
  });
}
