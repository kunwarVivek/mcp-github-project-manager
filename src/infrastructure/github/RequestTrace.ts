import { getOptionalConfigValue } from "../../env";
import type { OctokitInstance } from "./types";

/** First words of a GraphQL document: `query(...) { node(...) ...` is enough to tell the calls apart. */
function summarize(query: unknown): string {
  return typeof query === "string" ? query.replace(/\s+/g, " ").trim().slice(0, 90) : "";
}

/**
 * Opt-in request trace (`GITHUB_REQUEST_TRACE=1`): one stderr line per GitHub request, started
 * and finished with timestamps and latency, so the sequential round trips of a tool call can be
 * read off. Off by default; stdout stays JSON-RPC only.
 */
export function installRequestTrace(octokit: OctokitInstance): void {
  if (getOptionalConfigValue("GITHUB_REQUEST_TRACE", "") === "") return;
  octokit.hook.wrap("request", async (request, options) => {
    const started = Date.now();
    const label = `${options.method} ${options.url}${summarize((options as { query?: unknown }).query)}`;
    let status: number | string = "ok";
    try {
      const response = await request(options);
      status = response.status;
      return response;
    } catch (error) {
      status = (error as { status?: number }).status ?? "error";
      throw error;
    } finally {
      const end = Date.now();
      process.stderr.write(
        `[gh-trace] ${new Date(started).toISOString()} +${end - started}ms ${status} ${label}\n`
      );
    }
  });
}
