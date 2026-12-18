import { GitHubApiError, RateLimitError, ResourceNotFoundError } from "../../domain/errors";
import { MCPErrorCode } from "../../domain/mcp-types";
import { ResourceType } from "../../domain/resource-types";
import { isGitHubErrorWithCode } from "../../domain/type-guards";
import { REQUEST_TIMEOUT_CODE } from "./RequestResilience";
import type { GitHubError } from "./types";

interface RetryDelay {
  jitter: number;
  baseDelay: number;
}

export class GitHubErrorHandler {
  private retryableStatusCodes = new Set([
    408, // Request Timeout
    429, // Too Many Requests
    500, // Internal Server Error
    502, // Bad Gateway
    503, // Service Unavailable
    504, // Gateway Timeout
  ]);

  private retryableErrorCodes = new Set([
    "ETIMEDOUT",
    "ECONNRESET",
    "ECONNREFUSED",
    "SOCKET_TIMEOUT",
    "EAI_AGAIN",
  ]);

  /** Failures of the network path itself: GitHub was never reached. */
  private static readonly unreachableCodes = new Set([
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "EPIPE",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_SOCKET",
    "SOCKET_TIMEOUT",
    REQUEST_TIMEOUT_CODE,
  ]);

  private defaultRetryDelay = 1000; // 1 second
  private maxRetryDelay = 30000; // 30 seconds

  /**
   * The network error code (ENOTFOUND, ECONNRESET, …) behind a failure, found on
   * the error or its `cause` chain (undici nests it two levels deep), or
   * undefined when the failure is not a network failure.
   */
  unreachableCodeOf(error: unknown): string | undefined {
    let current: unknown = error;
    for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
      if (
        "code" in current &&
        typeof current.code === "string" &&
        GitHubErrorHandler.unreachableCodes.has(current.code)
      ) {
        return current.code;
      }
      current = "cause" in current ? current.cause : undefined;
    }
    return undefined;
  }

  /**
   * The failure provably happened before the request was sent (DNS, refused or
   * unroutable connect, connect timeout, or a TLS handshake that never finished),
   * so replaying it cannot duplicate a write. A bare ECONNRESET is ambiguous; only
   * the handshake message ("Client network socket disconnected before secure TLS
   * connection was established") proves no request bytes left.
   */
  isPreSend(error: unknown): boolean {
    let current: unknown = error;
    for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
      const code = "code" in current && typeof current.code === "string" ? current.code : undefined;
      if (code && GitHubErrorHandler.preSendCodes.has(code)) return true;
      if (
        code === "ECONNRESET" &&
        "message" in current &&
        typeof current.message === "string" &&
        /before secure TLS connection was established/i.test(current.message)
      ) {
        return true;
      }
      current = "cause" in current ? current.cause : undefined;
    }
    return false;
  }

  /**
   * Determine if an error should be retried
   */
  isRetryableError(error: unknown, idempotent: boolean): boolean {
    const networkCode = this.unreachableCodeOf(error);
    if (networkCode) {
      // A reset or timeout may strike after the server committed a write; only
      // failures that provably happened before the request was sent are replayable.
      return idempotent || this.isPreSend(error);
    }
    // GitHub refused the write itself and asks for a retry: replaying cannot apply it twice.
    if (this.isTemporaryConflict(error)) return true;
    // HTTP/2 REFUSED_STREAM: GitHub closed the stream before processing it (RFC 9113 §8.7).
    if (this.isRefusedStream(error)) return true;
    // GitHub failed a query on its side (often its own timeout). A read is replayable; a
    // mutation is not, since GitHub may have applied it before failing.
    if (idempotent && this.isGraphqlInternalError(error)) return true;
    if (!this.isGitHubError(error)) return false;

    // A rate-limited request was rejected before it ran, so it is safe to replay.
    if (this.isRateLimited(error)) return true;
    if (!idempotent) return false;

    // Check HTTP status codes
    const status = error.status || error.response?.status;
    if (status && this.retryableStatusCodes.has(status)) return true;

    // Check error codes
    const code = isGitHubErrorWithCode(error) ? error.code : undefined;
    if (code && this.retryableErrorCodes.has(code)) return true;

    return false;
  }

  /**
   * GitHub refused a Projects mutation because a concurrent change to the same project raced it
   * ("Your attempt to move this item created a temporary conflict. Please try again.").
   */
  isTemporaryConflict(error: unknown): boolean {
    return error instanceof Error && /temporary conflict/i.test(error.message);
  }

  /** The HTTP/2 stream was refused before GitHub processed it, so any request can be replayed. */
  isRefusedStream(error: unknown): boolean {
    let current: unknown = error;
    for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
      if (
        ("code" in current && current.code === "NGHTTP2_REFUSED_STREAM") ||
        ("message" in current &&
          typeof current.message === "string" &&
          current.message.includes("NGHTTP2_REFUSED_STREAM"))
      ) {
        return true;
      }
      current = "cause" in current ? current.cause : undefined;
    }
    return false;
  }

  /** GitHub's GraphQL answered that it failed executing the query itself. */
  isGraphqlInternalError(error: unknown): error is Error {
    return (
      error instanceof Error &&
      /Something went wrong while executing your query/i.test(error.message)
    );
  }

  /**
   * GitHub failed a GraphQL call on its side. A read is a transient server error; a mutation's
   * outcome is unknown, since GitHub may have applied it before failing.
   */
  private graphqlInternalError(error: Error, context: string | undefined, idempotent: boolean) {
    const where = context ? ` while ${context}` : "";
    const requestId = /Please include `([^`]+)`/.exec(error.message)?.[1];
    const details = requestId === undefined ? {} : { githubRequestId: requestId };
    if (idempotent) {
      return new GitHubApiError(
        `GitHub failed the query on its side${where} (often its own timeout). This is a read: retry shortly.`,
        undefined,
        "GITHUB_SERVER_ERROR",
        MCPErrorCode.GITHUB_SERVER_ERROR,
        details
      );
    }
    return new GitHubApiError(
      `GitHub failed the write on its side${where}: the outcome is unknown. Check whether it landed (read the resource back) before retrying; retrying blindly can duplicate it.`,
      undefined,
      "GITHUB_OUTCOME_UNKNOWN",
      MCPErrorCode.GITHUB_OUTCOME_UNKNOWN,
      { ...details, outcomeUnknown: true }
    );
  }

  /** The error is GitHub refusing the call because a rate limit was hit. */
  isRateLimited(error: unknown): boolean {
    if (!this.isGitHubError(error)) return false;
    const status = error.status || error.response?.status;
    return status === 429 || Boolean(this.isRateLimitError(error));
  }

  /** Failures that happen before a request leaves this machine: safe to replay for any call. */
  private static readonly preSendCodes = new Set([
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNREFUSED",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "UND_ERR_CONNECT_TIMEOUT",
  ]);

  /**
   * Classify a GraphQL response error (Octokit `GraphqlResponseError`): it has no
   * HTTP status, only an `errors` array whose entries carry a `type`.
   * Returns undefined when the error is not of that shape.
   */
  private handleGraphqlError(error: unknown, context?: string): GitHubApiError | undefined {
    if (!(error instanceof Error)) return undefined;
    if ("status" in error && typeof error.status === "number") return undefined;
    if (!("errors" in error) || !Array.isArray(error.errors) || error.errors.length === 0) {
      return undefined;
    }
    const raw: unknown[] = error.errors;
    // GraphQL errors carry their class in `type` (NOT_FOUND, FORBIDDEN, ...) or,
    // for schema validation failures, in `extensions.code` (undefinedField, ...).
    type Entry = {
      type?: string;
      message?: string;
      path?: unknown[];
      extensions?: { code?: unknown };
    };
    const entries = raw.filter((e): e is Entry => typeof e === "object" && e !== null);
    const codeOf = (e: Entry): string | undefined =>
      typeof e.type === "string"
        ? e.type
        : typeof e.extensions?.code === "string"
          ? e.extensions.code
          : undefined;
    if (entries.length === 0 || !entries.some((e) => codeOf(e) !== undefined)) {
      return undefined;
    }

    const contextMessage = context ? ` while ${context}` : "";
    const types = new Set(entries.map(codeOf).filter((t): t is string => !!t));
    const cap = 10;
    const details = {
      graphqlErrors: entries.slice(0, cap).map((e) => ({
        type: codeOf(e),
        message: e.message,
        path: e.path,
      })),
      totalErrors: entries.length,
    };

    if (types.has("INSUFFICIENT_SCOPES")) {
      const scopes = new Set<string>();
      for (const e of entries) {
        if (e.type !== "INSUFFICIENT_SCOPES" || !e.message) continue;
        for (const m of e.message.matchAll(/requires one of the following scopes: \[([^\]]*)\]/g)) {
          for (const s of (m[1] ?? "").split(",")) {
            const scope = s.trim().replace(/^'|'$/g, "");
            if (scope) scopes.add(scope);
          }
        }
      }
      const required = scopes.size > 0 ? [...scopes].join(", ") : "read:project";
      return new GitHubApiError(
        `Permission denied${contextMessage}: the token lacks a required scope (one of: ${required}). Grant it with a classic PAT scope, \`gh auth refresh -s project\`, or the fine-grained "Projects" permission.`,
        undefined,
        "INSUFFICIENT_SCOPES",
        MCPErrorCode.UNAUTHORIZED,
        { ...details, requiredScopes: [...scopes] }
      );
    }
    if (types.has("NOT_FOUND")) {
      return new GitHubApiError(
        `Resource not found${contextMessage}: ${entries.find((e) => e.type === "NOT_FOUND")?.message ?? error.message}`,
        undefined,
        "NOT_FOUND",
        MCPErrorCode.RESOURCE_NOT_FOUND,
        details
      );
    }
    if (types.has("UNPROCESSABLE") || types.has("VALIDATION")) {
      // GraphQL's 422 (`UNPROCESSABLE`; `VALIDATION` for a mutation's own validation, e.g. a
      // dependency cycle): GitHub understood the request and refuses it. Classified as the REST 422 is.
      return new GitHubApiError(
        `Validation error${contextMessage}: ${entries.find((e) => e.type === "UNPROCESSABLE" || e.type === "VALIDATION")?.message ?? error.message}`,
        422,
        "VALIDATION_FAILED",
        MCPErrorCode.VALIDATION_ERROR,
        details
      );
    }
    if (types.has("FORBIDDEN")) {
      return new GitHubApiError(
        `Permission denied${contextMessage}: ${entries.find((e) => e.type === "FORBIDDEN")?.message ?? error.message}`,
        undefined,
        "FORBIDDEN",
        MCPErrorCode.UNAUTHORIZED,
        details
      );
    }
    if (types.has("RATE_LIMITED") || types.has("RATE_LIMIT")) {
      return new RateLimitError(
        `GitHub API rate limit exceeded${contextMessage}.`,
        undefined,
        details
      );
    }
    const firstEntry = entries[0];
    const first = firstEntry?.message ?? error.message;
    const more = entries.length > 1 ? ` (+${entries.length - 1} more errors)` : "";
    const firstCode = codeOf(firstEntry as Entry);
    const firstPath =
      Array.isArray(firstEntry?.path) && firstEntry.path.length > 0
        ? ` at ${firstEntry.path.join(".")}`
        : "";
    return new GitHubApiError(
      `GitHub GraphQL error${contextMessage}${firstCode ? ` [${firstCode}]` : ""}${firstPath}: ${first}${more}`,
      undefined,
      firstCode ?? "API_ERROR",
      MCPErrorCode.INTERNAL_ERROR,
      details
    );
  }

  /**
   * Handle GitHub API errors by converting them to structured error types
   */
  handleError(error: unknown, context?: string, idempotent = false): Error {
    // Already structured (by the executor or a repository): its code must reach the caller.
    if (error instanceof GitHubApiError || error instanceof ResourceNotFoundError) return error;
    const unreachable = this.unreachableCodeOf(error);
    if (unreachable) {
      const where = context ? ` while ${context}` : "";
      if (!this.isPreSend(error)) {
        // The connection broke after the request may have left: it may have been executed.
        if (!idempotent) {
          return new GitHubApiError(
            `The connection to GitHub failed${where} (${unreachable}) after the request may have been sent: the outcome is unknown. Check whether the write landed (read the resource back) before retrying; retrying blindly can duplicate it.`,
            undefined,
            "GITHUB_OUTCOME_UNKNOWN",
            MCPErrorCode.GITHUB_OUTCOME_UNKNOWN,
            { networkCode: unreachable, outcomeUnknown: true }
          );
        }
        return new GitHubApiError(
          `The connection to GitHub failed${where} (${unreachable}). This is a read: it is safe to retry once connectivity to api.github.com is back.`,
          undefined,
          "GITHUB_UNREACHABLE",
          MCPErrorCode.GITHUB_UNREACHABLE,
          { networkCode: unreachable }
        );
      }
      return new GitHubApiError(
        `GitHub is unreachable${where} (${unreachable}). The request never reached GitHub: check network and DNS access to api.github.com, then retry.`,
        undefined,
        "GITHUB_UNREACHABLE",
        MCPErrorCode.GITHUB_UNREACHABLE,
        { networkCode: unreachable }
      );
    }
    if (this.isGraphqlInternalError(error))
      return this.graphqlInternalError(error, context, idempotent);
    const graphql = this.handleGraphqlError(error, context);
    if (graphql) return graphql;
    if (this.isGitHubError(error)) {
      const status = error.status || error.response?.status;
      const message =
        error.message ||
        this.responseDataField(error, "message", "string") ||
        "Unknown GitHub error";
      const contextMessage = context ? ` while ${context}` : "";

      // Handle rate limit errors
      if (status === 429 || this.isRateLimitError(error)) {
        const headers = error.response?.headers;
        // `retry-after` is the explicit instruction and wins over the (possibly far) reset time.
        const retryAfter = Number.parseInt(headers?.["retry-after"] ?? "", 10);
        if (Number.isFinite(retryAfter)) {
          const resetDate = new Date(Date.now() + retryAfter * 1000);
          return new RateLimitError(
            `GitHub API rate limit exceeded${contextMessage}. Retry after ${retryAfter}s.`,
            resetDate,
            { retryAfter }
          );
        }
        const resetTimestamp = headers?.["x-ratelimit-reset"];
        const resetDate = resetTimestamp
          ? new Date(parseInt(resetTimestamp, 10) * 1000)
          : new Date(Date.now() + 60000); // Default to 1 minute from now

        return new RateLimitError(
          `GitHub API rate limit exceeded${contextMessage}. Reset at ${resetDate.toLocaleTimeString()}`,
          resetDate
        );
      }

      // Handle not found errors
      if (status === 404) {
        const resourceType = this.extractResourceType(error);
        const resourceId = this.extractResourceId(error);

        if (resourceType && resourceId) {
          return new ResourceNotFoundError(resourceType, resourceId);
        }

        return new GitHubApiError(
          `Resource not found${contextMessage}: ${message}`,
          status,
          "NOT_FOUND",
          MCPErrorCode.RESOURCE_NOT_FOUND
        );
      }

      // Handle authentication errors
      if (status === 401) {
        return new GitHubApiError(
          `Authentication failed${contextMessage}: ${message}`,
          status,
          "UNAUTHORIZED",
          MCPErrorCode.UNAUTHORIZED
        );
      }

      // Handle permission errors
      if (status === 403 && !this.isRateLimitError(error)) {
        return new GitHubApiError(
          `Permission denied${contextMessage}: ${message}`,
          status,
          "FORBIDDEN",
          MCPErrorCode.UNAUTHORIZED
        );
      }

      // Handle validation errors
      if (status === 422) {
        const errors = this.responseDataField(error, "errors", "array") ?? [];
        const details = errors.length > 0 ? { validationErrors: errors } : undefined;
        const exists = errors.find(
          (e) => typeof e === "object" && e !== null && "code" in e && e.code === "already_exists"
        );
        if (typeof exists === "object" && exists !== null) {
          const what = Object.entries(exists)
            .filter(([k, v]) => (k === "resource" || k === "field") && typeof v === "string")
            .map(([, v]) => v);
          return new GitHubApiError(
            `Already exists${contextMessage}: GitHub reports ${what.join(" ")} already exists`,
            status,
            "ALREADY_EXISTS",
            MCPErrorCode.ALREADY_EXISTS,
            details
          );
        }

        return new GitHubApiError(
          `Validation error${contextMessage}: ${message}`,
          status,
          "VALIDATION_FAILED",
          MCPErrorCode.VALIDATION_ERROR,
          details
        );
      }

      // A write that got a 5xx is never replayed, and the server may have committed it.
      if (status !== undefined && status >= 500 && !idempotent && !this.isRefusedStream(error)) {
        // `status` stays undefined: with one set, ToolValidator re-maps it to GITHUB_SERVER_ERROR.
        return new GitHubApiError(
          `GitHub answered ${status}${contextMessage}: the outcome is unknown. Check whether the write landed (read the resource back) before retrying; retrying blindly can duplicate it.`,
          undefined,
          "GITHUB_OUTCOME_UNKNOWN",
          MCPErrorCode.GITHUB_OUTCOME_UNKNOWN,
          { httpStatus: status, outcomeUnknown: true }
        );
      }

      // Handle other API errors
      return new GitHubApiError(
        `GitHub API error (${status})${contextMessage}: ${message}`,
        status,
        this.responseDataField(error, "error", "string") || "API_ERROR",
        this.mapStatusToMCPErrorCode(status)
      );
    }

    if (error instanceof Error) {
      return error;
    }

    return new Error(`Unknown error occurred${context ? ` while ${context}` : ""}`);
  }

  /**
   * Calculate delay for retry based on headers and error type
   */
  calculateRetryDelay(headers: Record<string, string>, rateLimited = false): number {
    return Math.min(this.uncappedRetryDelay(headers, rateLimited), this.maxRetryDelay);
  }

  /** The longest wait a retry is worth; a longer rate-limit window is reported, not slept through. */
  get maxRetryDelayMs(): number {
    return this.maxRetryDelay;
  }

  /** The wait GitHub asked for, before the retry cap is applied. */
  uncappedRetryDelay(headers: Record<string, string>, rateLimited = false): number {
    const { jitter, baseDelay } = this.getRetryDelayParams(headers, rateLimited);
    return baseDelay + jitter;
  }

  /**
   * Extract parameters for calculating retry delay
   */
  private getRetryDelayParams(headers: Record<string, string>, rateLimited: boolean): RetryDelay {
    // `retry-after` is the explicit instruction (secondary limits send it alongside a
    // reset that may be an hour away); the reset time is the fallback.
    const retryAfterHeader = headers["retry-after"];
    if (retryAfterHeader && Number.isFinite(parseInt(retryAfterHeader, 10))) {
      const baseDelay = parseInt(retryAfterHeader, 10) * 1000;
      return { baseDelay, jitter: Math.random() * (baseDelay * 0.1) };
    }
    // The reset time is the end of the primary window, meaningful only for a rate limit;
    // a 5xx that happens to carry the header must not sleep until it.
    const resetTimestamp = headers["x-ratelimit-reset"];
    if (rateLimited && resetTimestamp) {
      const resetTime = parseInt(resetTimestamp, 10) * 1000;
      const now = Date.now();
      if (resetTime > now) {
        return {
          baseDelay: resetTime - now,
          jitter: Math.random() * 1000,
        };
      }
    }

    const baseDelay = this.defaultRetryDelay;
    return { baseDelay, jitter: Math.random() * (baseDelay * 0.1) };
  }

  /**
   * Check if error is a GitHub API error
   */
  private isGitHubError(error: unknown): error is GitHubError {
    if (!(error instanceof Error)) return false;
    return "status" in error || "response" in error;
  }

  /**
   * Read a typed field from the untrusted `response.data` payload of a GitHub error.
   * Returns undefined when the payload is absent or the field has a different type.
   */
  private responseDataField(
    error: GitHubError,
    field: "message" | "error",
    kind: "string"
  ): string | undefined;
  private responseDataField(
    error: GitHubError,
    field: "errors",
    kind: "array"
  ): unknown[] | undefined;
  private responseDataField(
    error: GitHubError,
    field: string,
    kind: "string" | "array"
  ): string | unknown[] | undefined {
    const data = error.response?.data;
    if (typeof data !== "object" || data === null) return undefined;
    const value = (data as Record<string, unknown>)[field];
    if (kind === "string") return typeof value === "string" ? value : undefined;
    return Array.isArray(value) ? value : undefined;
  }

  /**
   * Check if error is due to rate limiting
   */
  private isRateLimitError(error: GitHubError): boolean {
    return (
      error.response?.headers?.["x-ratelimit-remaining"] === "0" ||
      this.responseDataField(error, "message", "string")?.includes("rate limit") ||
      error.message?.includes("rate limit")
    );
  }

  /**
   * Extract resource type from error
   */
  private extractResourceType(error: GitHubError): ResourceType | null {
    // Try to determine the resource type from the URL
    const url = error.response?.url || "";

    if (url.includes("/issues/")) return ResourceType.ISSUE;
    if (url.includes("/milestones/")) return ResourceType.MILESTONE;
    if (url.includes("/projects/")) return ResourceType.PROJECT;
    if (url.includes("/pulls/")) return ResourceType.PULL_REQUEST;
    if (url.includes("/comments/")) return ResourceType.COMMENT;
    if (url.includes("/labels/")) return ResourceType.LABEL;

    // Use NotFoundError for unrecognized resource types
    return null;
  }

  /**
   * Extract resource ID from error
   */
  private extractResourceId(error: GitHubError): string | null {
    // Try to determine the resource ID from the URL
    const url = error.response?.url || "";
    const urlParts = url.split("/");

    // The ID is usually the last part of the URL
    if (urlParts.length > 0) {
      const lastPart = urlParts[urlParts.length - 1];
      if (/^\d+$/.test(lastPart)) {
        return lastPart;
      }
    }

    return null;
  }

  /**
   * Map HTTP status code to MCP error code
   */
  private mapStatusToMCPErrorCode(status?: number): MCPErrorCode {
    if (!status) return MCPErrorCode.INTERNAL_ERROR;

    switch (true) {
      case status === 400:
        return MCPErrorCode.VALIDATION_ERROR;
      case status === 401 || status === 403:
        return MCPErrorCode.UNAUTHORIZED;
      case status === 404:
        return MCPErrorCode.RESOURCE_NOT_FOUND;
      case status === 429:
        return MCPErrorCode.RATE_LIMITED;
      case status >= 500:
        return MCPErrorCode.INTERNAL_ERROR;
      default:
        return MCPErrorCode.INTERNAL_ERROR;
    }
  }
}
