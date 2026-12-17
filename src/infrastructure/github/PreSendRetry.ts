import type { GitHubErrorHandler } from "./GitHubErrorHandler";
import type { OctokitInstance } from "./types";

/** Waits between attempts: bounded so a connectivity blip never outlasts a client's request timeout. */
const DEFAULT_BACKOFF_MS: readonly number[] = [300, 900];

/**
 * Retry, for every HTTP method, a request whose failure provably happened before
 * it was sent (DNS, refused/unroutable connect, connect timeout, unfinished TLS
 * handshake). Replaying such a request cannot duplicate a write. Failures that may
 * have followed the send (reset or 5xx mid-flight) are not touched here: they
 * surface raw and `GitHubRequestExecutor` decides by idempotency.
 *
 * A pre-send failure that outlives the backoff becomes a typed
 * `GITHUB_UNREACHABLE` refusal, so callers that bypass the executor (the registry
 * stores call Octokit directly) never see it as a "GitHub 500".
 */
export function installPreSendRetry(
  octokit: OctokitInstance,
  errorHandler: GitHubErrorHandler,
  backoffMs: readonly number[] = DEFAULT_BACKOFF_MS
): void {
  octokit.hook.wrap("request", async (request, options) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await request(options);
      } catch (error) {
        if (!errorHandler.isPreSend(error)) throw error;
        const delay = backoffMs[attempt];
        if (delay === undefined) {
          throw errorHandler.handleError(error, `${options.method} ${options.url}`, true);
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  });
}
